// The PowerShell helper owns registration and rollback. Keep the operations that
// need Win32 handles here, with no arbitrary paths, registry keys or programs.
#include <windows.h>
#include <aclapi.h>
#include <audioclient.h>
#include <audiopolicy.h>
#include <mmdeviceapi.h>
#include <initguid.h>
#include <functiondiscoverykeys_devpkey.h>
#include <sddl.h>
#include "devices.h"

#include <cstdio>
#include <memory>
#include <string>
#include <vector>

// MinGW predates this Windows 11 SDK interface. Keep COM declarations at
// external linkage so optimized builds use the system object's vtable.
#ifndef __IAudioEffectsManager_INTERFACE_DEFINED__
enum AUDIO_EFFECT_STATE { AUDIO_EFFECT_STATE_OFF, AUDIO_EFFECT_STATE_ON };
struct AUDIO_EFFECT { GUID id; BOOL canSetState; AUDIO_EFFECT_STATE state; };
struct IAudioEffectsChangedNotificationClient;
struct IAudioEffectsManager : IUnknown {
  virtual HRESULT STDMETHODCALLTYPE RegisterAudioEffectsChangedNotificationCallback(IAudioEffectsChangedNotificationClient*) = 0;
  virtual HRESULT STDMETHODCALLTYPE UnregisterAudioEffectsChangedNotificationCallback(IAudioEffectsChangedNotificationClient*) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetAudioEffects(AUDIO_EFFECT**, UINT32*) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetAudioEffectState(GUID, AUDIO_EFFECT_STATE) = 0;
};
#endif

namespace {
using sounddeck::ComPtr;
using sounddeck::direct::endpointGuid;
using Handle = std::unique_ptr<void, decltype(&CloseHandle)>;
using Local = std::unique_ptr<void, decltype(&LocalFree)>;
using Key = std::unique_ptr<HKEY__, decltype(&RegCloseKey)>;

bool matchesUser(HANDLE process, PSID sid) {
  HANDLE token = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return false;
  Handle close(token, CloseHandle);
  DWORD bytes = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &bytes);
  std::vector<BYTE> storage(bytes);
  return bytes && GetTokenInformation(token, TokenUser, storage.data(), bytes, &bytes) &&
         EqualSid(reinterpret_cast<TOKEN_USER*>(storage.data())->User.Sid, sid);
}

bool isInteractiveUser(const wchar_t* text) {
  PSID sid = nullptr;
  if (!ConvertStringSidToSidW(text, &sid)) return false;
  Local freeSid(sid, LocalFree);
  // UAC can use a different administrator account. Only allow the current
  // desktop's signed-in user or the account that actually approved elevation.
  if (matchesUser(GetCurrentProcess(), sid)) return true;
  HWND shell = GetShellWindow();
  DWORD pid = 0;
  if (!shell || !GetWindowThreadProcessId(shell, &pid)) return false;
  Handle desktop(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid), CloseHandle);
  return desktop && matchesUser(desktop.get(), sid);
}


enum ProbeResult { ready = 0, unavailable = 2, setupFailed = 3, bypass = 6, busy = 9 };

// Without per-stream effect discovery another client's callbacks could
// conceal an unprocessed communications stream. A busy mic is inconclusive.
ProbeResult checkSessions(IMMDevice* device) {
  ComPtr<IAudioSessionManager2> sessions;
  ComPtr<IAudioSessionEnumerator> list;
  int count = 0;
  if (FAILED(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_INPROC_SERVER, nullptr,
                              reinterpret_cast<void**>(sessions.GetAddressOf()))) ||
      FAILED(sessions->GetSessionEnumerator(&list)) || FAILED(list->GetCount(&count))) return unavailable;
  bool found = false;
  for (int i = 0; i < count; ++i) {
    ComPtr<IAudioSessionControl> session;
    AudioSessionState status{};
    if (FAILED(list->GetSession(i, &session)) || FAILED(session->GetState(&status))) return unavailable;
    if (status != AudioSessionStateActive) continue;
    ComPtr<IAudioSessionControl2> details;
    DWORD pid = 0;
    if (FAILED(session.As(&details)) || details->GetProcessId(&pid) != S_OK || pid != GetCurrentProcessId()) return busy;
    found = true;
  }
  return found ? ready : unavailable;
}

ProbeResult checkEffect(IMMDevice* device, IAudioClient* client) {
  constexpr IID managerId = {0x4460b3ae,0x4b44,0x4527,{0x86,0x76,0x75,0x48,0xa8,0xac,0xd2,0x60}};
  ComPtr<IAudioEffectsManager> manager;
  // Windows 10 has no manager. Live callback proof is mandatory on both OSes.
  if (FAILED(client->GetService(managerId, reinterpret_cast<void**>(manager.GetAddressOf())))) return checkSessions(device);
  AUDIO_EFFECT* entries = nullptr;
  UINT32 count = 0;
  if (FAILED(manager->GetAudioEffects(&entries, &count))) return unavailable;
  std::unique_ptr<AUDIO_EFFECT, decltype(&CoTaskMemFree)> release(entries, CoTaskMemFree);
  for (UINT32 i = 0; entries && i < count; ++i) {
    if (entries[i].id == sounddeck::direct::effectId && entries[i].state == AUDIO_EFFECT_STATE_ON) return ready;
  }
  return bypass;
}

// Start a real stream without reading, retaining or transmitting any PCM.
// A live WASAPI client alone says nothing about the effect being in its path.
ProbeResult checkStream(IMMDevice* device, HANDLE callback, AUDIO_STREAM_CATEGORY category) {
  ComPtr<IAudioClient2> client;
  WAVEFORMATEX* format = nullptr;
  AudioClientProperties properties{};
  properties.cbSize = sizeof(properties);
  properties.eCategory = category;
  if (FAILED(device->Activate(__uuidof(IAudioClient2), CLSCTX_INPROC_SERVER, nullptr,
                              reinterpret_cast<void**>(client.GetAddressOf()))) ||
      (category == AudioCategory_Communications && FAILED(client->SetClientProperties(&properties))) ||
      FAILED(client->GetMixFormat(&format))) return unavailable;
  std::unique_ptr<WAVEFORMATEX, decltype(&CoTaskMemFree)> release(format, CoTaskMemFree);
  if (!format || format->nChannels < 1 || format->nChannels > 2 ||
      FAILED(client->Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 1000000, 0, format, nullptr))) return unavailable;
  ComPtr<IAudioCaptureClient> capture;
  if (FAILED(client->GetService(IID_PPV_ARGS(&capture))) || FAILED(client->Start())) return unavailable;
  UINT32 frames = 0;
  const auto start = GetTickCount64();
  while (!frames && GetTickCount64() - start < 2500) {
    if (FAILED(capture->GetNextPacketSize(&frames))) break;
    if (!frames) Sleep(5);
  }
  ProbeResult result = frames ? ready : unavailable;
  if (frames && callback) {
    if (!ResetEvent(callback)) result = setupFailed;
    // Require multiple distinct advances after this stream started.
    for (int i = 0; result == ready && i < 3; ++i) {
      if (WaitForSingleObject(callback, 1000) != WAIT_OBJECT_0) result = bypass;
    }
    if (result == ready) result = checkEffect(device, client.Get());
  }
  return SUCCEEDED(client->Stop()) ? result : unavailable;
}

ProbeResult probe(const wchar_t* id, bool verify) {
  if (!endpointGuid(id)) return unavailable;
  auto devices = sounddeck::enumerator();
  ComPtr<IMMDevice> device;
  ComPtr<IMMEndpoint> endpoint;
  EDataFlow flow{};
  DWORD state = 0;
  if (!devices || FAILED(devices->GetDevice(id, &device)) || FAILED(device.As(&endpoint)) ||
      FAILED(endpoint->GetDataFlow(&flow)) || flow != eCapture ||
      FAILED(device->GetState(&state)) || state != DEVICE_STATE_ACTIVE) return unavailable;

  // Validate again on the privileged side. A Settings list can go stale.
  ComPtr<IPropertyStore> properties;
  if (FAILED(device->OpenPropertyStore(STGM_READ, &properties))) return unavailable;
  PROPVARIANT adapter{};
  if (FAILED(properties->GetValue(PKEY_DeviceInterface_FriendlyName, &adapter))) return unavailable;
  const bool cable = adapter.vt == VT_LPWSTR && adapter.pwszVal &&
      (!_wcsicmp(adapter.pwszVal, L"VB-Audio Virtual Cable") ||
       !_wcsnicmp(adapter.pwszVal, L"VB-Audio Cable ", 15));
  PropVariantClear(&adapter);
  if (cable) return unavailable;
  if (!verify) return checkStream(device.Get(), nullptr, AudioCategory_Other);
  sounddeck::direct::Verification request;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (!request.load(id) || !ConvertStringSecurityDescriptorToSecurityDescriptorW(
      L"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x2;;;LS)S:(ML;;NW;;;ME)",
      SDDL_REVISION_1, &descriptor, nullptr)) return setupFailed;
  Local freeDescriptor(descriptor, LocalFree);
  SECURITY_ATTRIBUTES attributes{sizeof(attributes), descriptor, FALSE};
  Handle callback(CreateEventW(&attributes, FALSE, FALSE, request.name), CloseHandle);
  if (!callback || GetLastError() == ERROR_ALREADY_EXISTS) return setupFailed;
  const auto regular = checkStream(device.Get(), callback.get(), AudioCategory_Other);
  if (regular != ready) return regular;
  return checkStream(device.Get(), callback.get(), AudioCategory_Communications);
}

// The default Windows 10 HDA driver may have no FxProperties child. Copy the sibling's DACL plus administrator DELETE for this new key only.
// Never take ownership of, or change permissions on, an existing device key.
bool createEffects() {
  wchar_t id[64]{};
  DWORD bytes = sizeof(id);
  if (RegGetValueW(HKEY_LOCAL_MACHINE, sounddeck::direct::configKey, L"EndpointId",
                   RRF_RT_REG_SZ, nullptr, id, &bytes) != ERROR_SUCCESS) return false;
  const auto guid = endpointGuid(id);
  if (!guid || bytes != (std::wcslen(id) + 1) * sizeof(wchar_t)) return false;
  const auto path = L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\MMDevices\\Audio\\Capture\\" + std::wstring(guid);
  HKEY mic = nullptr, properties = nullptr;
  if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, path.c_str(), 0, KEY_READ, &mic) != ERROR_SUCCESS) return false;
  Key closeMic(mic, RegCloseKey);
  if (RegOpenKeyExW(mic, L"Properties", 0, READ_CONTROL, &properties) != ERROR_SUCCESS) return false;
  Key closeProperties(properties, RegCloseKey);
  PACL source = nullptr, acl = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  if (GetSecurityInfo(properties, SE_REGISTRY_KEY, DACL_SECURITY_INFORMATION, nullptr, nullptr,
                      &source, nullptr, &descriptor) != ERROR_SUCCESS) return false;
  Local freeDescriptor(descriptor, LocalFree);
  BYTE admin[SECURITY_MAX_SID_SIZE]{};
  bytes = sizeof(admin);
  if (!source || !CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, admin, &bytes)) return false;
  EXPLICIT_ACCESSW rule{};
  rule.grfAccessPermissions = DELETE;
  rule.grfAccessMode = GRANT_ACCESS;
  BuildTrusteeWithSidW(&rule.Trustee, admin);
  if (SetEntriesInAclW(1, &rule, source, &acl) != ERROR_SUCCESS) return false;
  Local freeAcl(acl, LocalFree);
  SECURITY_DESCRIPTOR security{};
  if (!InitializeSecurityDescriptor(&security, SECURITY_DESCRIPTOR_REVISION) ||
      !SetSecurityDescriptorDacl(&security, TRUE, acl, FALSE)) return false;
  SECURITY_ATTRIBUTES attributes{sizeof(attributes), &security, FALSE};

  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES, &token)) return false;
  Handle closeToken(token, CloseHandle);
  TOKEN_PRIVILEGES requested{}, previous{};
  requested.PrivilegeCount = 1;
  requested.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
  if (!LookupPrivilegeValueW(nullptr, SE_RESTORE_NAME, &requested.Privileges[0].Luid) ||
      !AdjustTokenPrivileges(token, FALSE, &requested, sizeof(previous), &previous, &bytes) ||
      GetLastError() != ERROR_SUCCESS) return false;
  HKEY fx = nullptr;
  DWORD disposition = 0;
  const auto result = RegCreateKeyExW(mic, L"FxProperties", 0, nullptr, REG_OPTION_BACKUP_RESTORE,
                                      0, &attributes, &fx, &disposition);
  AdjustTokenPrivileges(token, FALSE, &previous, 0, nullptr, nullptr);
  if (fx) RegCloseKey(fx);
  return result == ERROR_SUCCESS && disposition == REG_CREATED_NEW_KEY;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 3 && !wcscmp(argv[1], L"--user")) return isInteractiveUser(argv[2]) ? 0 : 1;
  if (argc == 2 && !wcscmp(argv[1], L"--create-effects")) return createEffects() ? 0 : 1;
  if (argc == 3 && (!wcscmp(argv[1], L"--probe") || !wcscmp(argv[1], L"--verify"))) {
    if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) return 1;
    const auto result = probe(argv[2], !wcscmp(argv[1], L"--verify"));
    CoUninitialize();
    return result;
  }
  std::fputs("Expected --user <SID>, --probe or --verify <capture ID>, or --create-effects.\n", stderr);
  return 1;
}
