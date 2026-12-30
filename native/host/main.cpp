// Non-elevated host. Discovery and setup are separate invocations. Streaming
// uses the protected copy next to the installed effect, never an app path
// or an executable name provided by the renderer.
#include "devices.h"
#include "ipc.h"
#include "../aec/echo.h"
#include <audioclient.h>
#include <initguid.h>
#include <functiondiscoverykeys_devpkey.h>
#include <shlobj.h>
#include <knownfolders.h>
#include <sddl.h>
#include <shellapi.h>
#include <winsvc.h>

#include <algorithm>
#include <cstdio>
#include <string>
#include <vector>

namespace sounddeck {
namespace {
constexpr wchar_t audioKey[] = L"SOFTWARE\\SoundDeckStudio\\Audio";

// Direct's silent Web Audio sink runs on the renderer's timers. Windows 11
// can ignore its resolution requests when the window is minimized. Hold only
// that policy bit while the desktop keeps this pipe open.
int rendererTimers(const wchar_t* id) {
  const auto input = GetStdHandle(STD_INPUT_HANDLE);
  const DWORD pid = std::wcstoul(id, nullptr, 10);
  if (!pid || std::to_wstring(pid) != id || GetFileType(input) != FILE_TYPE_PIPE) return 1;
  direct::Handle renderer(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION, FALSE, pid));
  constexpr DWORD timers = PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION;
  PROCESS_POWER_THROTTLING_STATE policy{PROCESS_POWER_THROTTLING_CURRENT_VERSION, 0, 0};
  if (!renderer || !GetProcessInformation(renderer, ProcessPowerThrottling, &policy, sizeof(policy))) return 1;
  const auto original = policy;
  policy.ControlMask |= timers;
  policy.StateMask &= ~timers;
  if (!SetProcessInformation(renderer, ProcessPowerThrottling, &policy, sizeof(policy))) return 1;

  char end;
  DWORD count;
  ReadFile(input, &end, 1, &count, nullptr);
  // Chromium may have changed the renderer's CPU policy in the meantime.
  if (!GetProcessInformation(renderer, ProcessPowerThrottling, &policy, sizeof(policy))) return 1;
  policy.ControlMask = (policy.ControlMask & ~timers) | (original.ControlMask & timers);
  policy.StateMask = (policy.StateMask & ~timers) | (original.StateMask & timers);
  return SetProcessInformation(renderer, ProcessPowerThrottling, &policy, sizeof(policy)) ? 0 : 1;
}

std::wstring regText(const wchar_t* key, const wchar_t* name) {
  wchar_t value[256]{};
  DWORD size = sizeof(value);
  return RegGetValueW(HKEY_LOCAL_MACHINE, key, name, RRF_RT_REG_SZ, nullptr, value, &size) == ERROR_SUCCESS
    ? value : L"";
}

bool regNumber(const wchar_t* key, const wchar_t* name, DWORD& result) {
  DWORD size = sizeof(result);
  return RegGetValueW(HKEY_LOCAL_MACHINE, key, name, RRF_RT_REG_DWORD, nullptr, &result, &size) == ERROR_SUCCESS;
}

// An empty MMDevice collection during an AudioSrv restart does not mean the
// user removed all of their devices. Query only; discovery never starts it.
bool audioUnavailable() {
  const auto manager = OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT);
  if (!manager) return false;
  const auto service = OpenServiceW(manager, L"Audiosrv", SERVICE_QUERY_STATUS);
  CloseServiceHandle(manager);
  if (!service) return false;
  SERVICE_STATUS status{};
  const bool unavailable = QueryServiceStatus(service, &status) && status.dwCurrentState != SERVICE_RUNNING;
  CloseServiceHandle(service);
  return unavailable;
}

std::wstring currentSid() {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return {};
  alignas(TOKEN_USER) BYTE data[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  DWORD length = 0;
  const bool ok = GetTokenInformation(token, TokenUser, data, sizeof(data), &length) != FALSE;
  CloseHandle(token);
  LPWSTR sid = nullptr;
  if (!ok || !ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(data)->User.Sid, &sid)) return {};
  std::wstring result(sid);
  LocalFree(sid);
  return result;
}

std::wstring installPath() {
  PWSTR root = nullptr;
  if (FAILED(SHGetKnownFolderPath(FOLDERID_ProgramFilesX64, KF_FLAG_DEFAULT, nullptr, &root))) return {};
  const std::wstring path = std::wstring(root) + L"\\SoundDeck Studio Audio";
  CoTaskMemFree(root);
  return path;
}

bool normalPath(const std::wstring& path, bool directory) {
  const auto attributes = GetFileAttributesW(path.c_str());
  return attributes != INVALID_FILE_ATTRIBUTES && !(attributes & FILE_ATTRIBUTE_REPARSE_POINT) &&
    bool(attributes & FILE_ATTRIBUTE_DIRECTORY) == directory;
}

bool installed(const std::wstring& root) {
  return !root.empty() && normalPath(root, true) && normalPath(root + L"\\setup.ps1", false) &&
    normalPath(root + L"\\SoundDeckHost.exe", false);
}

std::wstring property(IPropertyStore* store, const PROPERTYKEY& key) {
  PROPVARIANT prop{};
  std::wstring text;
  if (SUCCEEDED(store->GetValue(key, &prop)) && prop.vt == VT_LPWSTR && prop.pwszVal) text = prop.pwszVal;
  PropVariantClear(&prop);
  return text;
}

// Escape Windows UTF-16 labels directly. Device names can contain quotes,
// escapes, control characters and non-Latin text regardless of console locale.
std::string json(const std::wstring& value) {
  std::string result = "\"";
  for (const wchar_t c : value) {
    if (c >= 32 && c < 127 && c != L'"' && c != L'\\') result += static_cast<char>(c);
    else {
      char escaped[7]{};
      std::snprintf(escaped, sizeof(escaped), "\\u%04x", static_cast<unsigned>(c));
      result += escaped;
    }
  }
  return result + "\"";
}

std::wstring deviceId(IMMDevice* device) {
  LPWSTR id = nullptr;
  if (!device || FAILED(device->GetId(&id))) return {};
  std::wstring result(id);
  CoTaskMemFree(id);
  return result;
}

struct Device {
  std::wstring id, label;
  bool communications;
};

std::vector<Device> enumerate(EDataFlow flow, CablePins& cable) {
  std::vector<Device> result;
  auto devices = enumerator();
  ComPtr<IMMDeviceCollection> collection;
  ComPtr<IMMDevice> communications;
  UINT count = 0;
  if (!devices || FAILED(devices->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE | DEVICE_STATE_DISABLED, &collection)) ||
      FAILED(collection->GetCount(&count))) return result;
  devices->GetDefaultAudioEndpoint(flow, eCommunications, &communications);
  const auto comms = deviceId(communications.Get());
  for (UINT i = 0; i < count; ++i) {
    ComPtr<IMMDevice> device;
    ComPtr<IPropertyStore> store;
    DWORD state = 0;
    if (FAILED(collection->Item(i, &device)) || FAILED(device->GetState(&state)) ||
        FAILED(device->OpenPropertyStore(STGM_READ, &store))) continue;
    const auto adapter = property(store.Get(), PKEY_DeviceInterface_FriendlyName);
    if (!_wcsicmp(adapter.c_str(), L"VB-Audio Virtual Cable")) {
      cable.present = true;
      if (state == DEVICE_STATE_ACTIVE) {
        PROPVARIANT form{};
        const bool speaker = flow == eRender && SUCCEEDED(store->GetValue(PKEY_AudioEndpoint_FormFactor, &form)) &&
          form.vt == VT_UI4 && form.ulVal == Speakers;
        PropVariantClear(&form);
        cable.active.push_back({deviceId(device.Get()), property(store.Get(), PKEY_Device_FriendlyName), speaker});
      }
      continue;
    }
    if (state != DEVICE_STATE_ACTIVE || !_wcsnicmp(adapter.c_str(), L"VB-Audio Cable ", 15)) continue;
    if (flow == eRender && !Echo::supportsReference(device.Get())) continue;
    auto id = deviceId(device.Get());
    const auto name = property(store.Get(), PKEY_Device_FriendlyName);
    if (endpointId(id, flow) && !name.empty()) result.push_back({id, name, id == comms});
  }
  return result;
}

std::string serialize(const std::vector<Device>& list) {
  std::string result = "[";
  for (const auto& item : list) {
    if (result.size() > 1) result += ',';
    result += "{\"id\":" + json(item.id) + ",\"label\":" + json(item.label) +
      ",\"communications\":" + (item.communications ? "true}" : "false}");
  }
  return result + "]";
}

// Chromium can silently fall back to a different output when another app
// owns the cable exclusively. Check this exact playback device in shared
// mode without starting it, opening a microphone or saving a mixer session.
bool canOpenCable(const std::wstring& id) {
  auto devices = enumerator();
  ComPtr<IMMDevice> device;
  ComPtr<IAudioClient> client;
  WAVEFORMATEX* format = nullptr;
  if (!devices || FAILED(devices->GetDevice(id.c_str(), &device)) ||
      FAILED(device->Activate(__uuidof(IAudioClient), CLSCTX_INPROC_SERVER, nullptr,
                              reinterpret_cast<void**>(client.GetAddressOf()))) ||
      FAILED(client->GetMixFormat(&format)) || !format) return false;
  const auto result = client->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_NOPERSIST,
                                         0, 0, format, nullptr);
  CoTaskMemFree(format);
  return SUCCEEDED(result);
}

int list() {
  const auto root = installPath();
  const auto mic = regText(direct::configKey, L"EndpointId");
  const auto owner = regText(direct::configKey, L"UserSid");
  const bool other = !mic.empty() && (owner.empty() || owner != currentSid());
  CablePins inputs, renders;
  const auto captures = serialize(enumerate(eCapture, inputs));
  const auto outputs = serialize(enumerate(eRender, renders));
  const auto* cableInput = renders.playbackPin();
  const bool paired = inputs.active.size() == 1 && cableInput;
  const bool openFailed = paired && !canOpenCable(cableInput->id);
  DWORD armed = 0, boot = 0;
  const bool knownBoot = regNumber(L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters", L"BootId", boot);
  const auto pending = [=](const wchar_t* name) {
    DWORD value = 0;
    return knownBoot && regNumber(audioKey, name, value) && boot == value;
  };
  const bool cableRestart = pending(L"CableRestartBootId");
  const bool packageRestart = pending(L"PackageRestartBootId");
  const bool refresh = pending(L"RefreshRestartBootId") || pending(L"RestartBootId");
  const auto boolean = [](bool value) { return value ? "true" : "false"; };
  const auto worker = installed(root) ? root + L"\\SoundDeckHost.exe" : L"";
  std::printf("{\"backend\":\"%s\",\"endpointId\":%s,\"placement\":%s,\"microphones\":%s,\"references\":%s,"
              "\"worker\":%s,\"cableInstalled\":%s,\"cableReady\":%s,\"cableInputId\":%s,\"cableInputLabel\":%s,\"cableAmbiguous\":%s,"
              "\"cableOpenFailed\":%s,\"otherUser\":%s,\"armed\":%s,\"otherEffects\":%s,"
              "\"restart\":%s,\"cableRestart\":%s,\"packageRestart\":%s,\"refreshRestart\":%s,\"audioUnavailable\":%s}\n",
              regText(audioKey, L"Backend") == L"windows-vbcable" ? "windows-vbcable" : "windows-apo",
              json(other ? L"" : mic).c_str(),
              json(other || mic.empty() ? L"" : regText(direct::configKey, L"Placement")).c_str(),
              captures.c_str(), outputs.c_str(),
              json(worker).c_str(), boolean(inputs.present || renders.present),
              boolean(paired && !openFailed), json(cableInput ? cableInput->id : L"").c_str(),
              json(cableInput ? cableInput->label : L"").c_str(), boolean(renders.active.size() > 1 && !cableInput),
              boolean(openFailed), boolean(other),
              boolean(regNumber(direct::stateKey, L"Armed", armed) && armed == 1),
              json(other || mic.empty() ? L"" : regText(direct::configKey, L"OtherEffects")).c_str(),
              boolean(refresh || packageRestart || cableRestart), boolean(cableRestart), boolean(packageRestart),
              boolean(refresh), boolean(audioUnavailable()));
  return 0;
}

// The elevated helper owns the setup transaction. The desktop account can
// only ask it to abandon the current choice and perform its usual rollback.
int cancelEffects(const std::wstring& id) {
  if (!endpointId(id, eCapture) || regText(direct::configKey, L"AwaitingEffects") != id ||
      regText(direct::configKey, L"UserSid") != currentSid()) return 1;
  HKEY state = nullptr;
  if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, direct::stateKey, 0, KEY_SET_VALUE | KEY_WOW64_64KEY, &state)) return 1;
  const DWORD cancel = 1;
  const auto error = RegSetValueExW(state, L"CancelEffects", 0, REG_DWORD,
                                   reinterpret_cast<const BYTE*>(&cancel), sizeof(cancel));
  RegCloseKey(state);
  return error ? 1 : 0;
}

int setup(const std::wstring& action, const std::wstring& id) {
  static constexpr const wchar_t* actions[] = {
    L"Attach", L"Detach", L"Repair", L"Recover", L"InstallCable", L"RemoveCable", L"UseDirect"
  };
  if (std::find(std::begin(actions), std::end(actions), action) == std::end(actions)) return 1;
  if (action == L"Attach") {
    CablePins ignored;
    const auto mics = enumerate(eCapture, ignored);
    if (!endpointId(id, eCapture) || std::none_of(mics.begin(), mics.end(),
        [&](const Device& device) { return device.id == id; })) return 2;
  } else if (!id.empty()) return 1;
  const auto sid = currentSid();
  const auto target = action == L"Repair" ? regText(direct::configKey, L"EndpointId") : id;
  const auto root = installPath();
  wchar_t system[MAX_PATH]{};
  const unsigned length = GetSystemDirectoryW(system, MAX_PATH);
  if (!length || length >= MAX_PATH || !installed(root) || sid.empty()) return 1;
  const auto exe = std::wstring(system) + L"\\WindowsPowerShell\\v1.0\\powershell.exe";
  std::wstring args = L"-NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File \"" +
    root + L"\\setup.ps1\" -Action " + action;
  if (action == L"Attach") args += L" -EndpointId \"" + id + L"\"";
  if (action == L"Attach" || action == L"Repair") args += L" -ReportTrials";
  if (action == L"Attach" || action == L"InstallCable" || action == L"RemoveCable" || action == L"UseDirect")
    args += L" -UserSid " + sid;
  SHELLEXECUTEINFOW operation{};
  operation.cbSize = sizeof(operation);
  operation.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
  operation.lpVerb = L"runas";
  operation.lpFile = exe.c_str();
  operation.lpDirectory = root.c_str();
  operation.lpParameters = args.c_str();
  operation.nShow = SW_HIDE;
  if (!ShellExecuteExW(&operation)) return GetLastError() == ERROR_CANCELLED ? ERROR_CANCELLED : 1;
  if (!operation.hProcess) return 1;
  DWORD exitCode = 1;
  // Signal the original desktop only after Windows has built the new graph.
  // No endpoint name or shell command travels over this progress channel.
  const bool interactive = endpointId(target, eCapture);
  bool waiting = false;
  for (;;) {
    const auto result = WaitForSingleObject(operation.hProcess, interactive ? 250 : INFINITE);
    if (result != WAIT_TIMEOUT) {
      if (result == WAIT_OBJECT_0) GetExitCodeProcess(operation.hProcess, &exitCode);
      break;
    }
    const bool ready = regText(direct::configKey, L"AwaitingEffects") == target && regText(direct::configKey, L"UserSid") == sid;
    if (waiting != ready) {
      std::putchar(ready ? '+' : '-');
      std::fflush(stdout);
      waiting = ready;
    }
  }
  CloseHandle(operation.hProcess);
  // setup.ps1 returns only failed probe digits above the normal exit code.
  // Keep +/- reserved for live Settings progress and preserve the CLI status.
  if (interactive && (exitCode >> 24) == 0x53) {
    std::printf("#%lu\n", (exitCode >> 8) & 0xffff);
    exitCode &= 0xff;
  }
  return static_cast<int>(exitCode);
}
} // namespace
} // namespace sounddeck

int wmain(int argc, wchar_t** argv) {
  using namespace sounddeck;
  if (argc < 2) return 1;
  const std::wstring op(argv[1]);
  if (op == L"--renderer-timers" && argc == 3) return rendererTimers(argv[2]);
  if (FAILED(CoInitializeEx(nullptr, op == L"--setup" ? COINIT_APARTMENTTHREADED : COINIT_MULTITHREADED))) return 1;
  int code = 1;
  if (op == L"--list" && argc == 2) code = list();
  if (op == L"--describe-input" && argc == 3 && endpointId(argv[2], eCapture)) code = describeInput(argv[2]);
  if (op == L"--cancel-effects" && argc == 3) code = cancelEffects(argv[2]);
  if (op == L"--setup" && (argc == 3 || argc == 4)) code = setup(argv[2], argc == 4 ? argv[3] : L"");
  if (op == L"--stream" && argc == 3) {
    const std::wstring mic(argv[2]);
    if (endpointId(mic, eCapture) && regText(audioKey, L"Backend") == L"windows-apo" &&
        regText(direct::configKey, L"EndpointId") == mic && regText(direct::configKey, L"UserSid") == currentSid()) code = stream(mic);
  }
  CoUninitialize();
  return code;
}
