// Best-effort, read-only metadata for one failed setup. Never start a stream
// or print friendly names, endpoint/instance IDs, hardware paths or serials.
#include <windows.h>
#include <initguid.h>
#include "devices.h"
#include <cfgmgr32.h>
#include <devpkey.h>
#include <mmreg.h>
#include <cstdio>
#include <cstring>
#include <cwchar>

namespace sounddeck {
namespace {
// Mirror the endpoint properties checked by build/direct-mic.ps1. This is
// a snapshot after setup, taken without elevation, including when SysFx is off.
const char* enhancements(HKEY key) {
  if (!key) return "unavailable";
  DWORD value = 0, size = sizeof(value);
  const auto status = RegGetValueW(key, nullptr, L"{1da5d803-d492-4edd-8c23-e0c0ffee7f0e},5",
                                   RRF_RT_REG_DWORD, nullptr, &value, &size);
  if (status == ERROR_FILE_NOT_FOUND) return "unset";
  if (status != ERROR_SUCCESS || value > 1) return "unknown";
  return value ? "off" : "on";
}

const char* provider(HKEY key) {
  if (!key) return "unavailable";
  wchar_t value[40]{};
  DWORD bytes = sizeof(value);
  const auto status = RegGetValueW(key, nullptr, L"{c876062a-a276-4ed6-b15b-3962e69007f8},2",
                                   RRF_RT_REG_SZ, nullptr, value, &bytes);
  if (status == ERROR_FILE_NOT_FOUND) return "unset";
  if (status != ERROR_SUCCESS) return "other";
  if (!_wcsicmp(value, L"{00D5B26C-4D0F-4A83-BB69-C2F12DC5FB10}")) return "device";
  if (!_wcsicmp(value, L"{348C62B2-0B77-466D-A7DB-E2AB84498212}")) return "voiceClarity";
  return "other";
}

// Never print registry text. Keep only canonical effect class and mode GUIDs
// from known properties, and distinguish an empty registration from a free slot.
void describeSlot(HKEY key, const wchar_t* name, const char* label) {
  wchar_t data[1026]{};
  DWORD type = 0, bytes = sizeof(data) - 2 * sizeof(wchar_t);
  const auto status = RegQueryValueExW(key, name, nullptr, &type, reinterpret_cast<BYTE*>(data), &bytes);
  std::printf(",\"%s\":[", label);
  if (status != ERROR_SUCCESS || bytes % sizeof(wchar_t) || (type != REG_SZ && type != REG_MULTI_SZ)) {
    std::printf("\"%s\"]", status == ERROR_MORE_DATA ? "truncated" : "unknown");
    return;
  }
  std::printf("\"%s\"", type == REG_SZ ? "String" : "MultiString");
  // RegQueryValueEx does not guarantee termination. Two extra zeros above
  // bound even a malformed MULTI_SZ.
  unsigned count = 0;
  for (auto item = data; *item; item += std::wcslen(item) + 1) {
    if (++count > 8) { std::printf(",\"truncated\""); break; }
    GUID guid{};
    wchar_t canonical[39]{};
    if (*item == L'{' && std::wcslen(item) == 38 && SUCCEEDED(CLSIDFromString(item, &guid)) &&
        StringFromGUID2(guid, canonical, ARRAYSIZE(canonical)) == 39 && !_wcsicmp(item, canonical)) {
      std::printf(",\"%ls\"", canonical);
    } else {
      std::printf(",\"invalid\"");
    }
    if (type == REG_SZ) break;
  }
  std::printf("]");
}

void effectDetails(HKEY root, const std::wstring& path) {
  HKEY properties = nullptr, fx = nullptr;
  RegOpenKeyExW(root, (path + L"\\Properties").c_str(), 0, KEY_QUERY_VALUE, &properties);
  const auto status = RegOpenKeyExW(root, (path + L"\\FxProperties").c_str(), 0, KEY_QUERY_VALUE, &fx);
  std::printf(",\"effects\":{\"endpoint\":\"%s\",\"provider\":\"%s\",\"store\":\"%s\"",
              enhancements(properties), provider(properties), status == ERROR_FILE_NOT_FOUND ? "missing" : enhancements(fx));
  if (properties) RegCloseKey(properties);
  if (fx) {
    constexpr wchar_t effect[] = L"{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},";
    constexpr wchar_t mode[] = L"{d3993a3f-99c2-4402-b5ec-a92a0367664b},";
    struct Slot { const wchar_t* id; const char* label; };
    constexpr Slot effects[] = {
      {L"1", "LFX"}, {L"2", "GFX"}, {L"5", "SFX"}, {L"6", "MFX"}, {L"7", "EFX"},
      {L"13", "compositeSFX"}, {L"14", "compositeMFX"}, {L"15", "compositeEFX"}
    };
    constexpr Slot modes[] = {
      {L"5", "SFXModes"}, {L"6", "MFXModes"}, {L"7", "EFXModes"},
      {L"8", "keywordSFXModes"}, {L"9", "keywordMFXModes"}, {L"10", "keywordEFXModes"},
      {L"11", "offloadSFXModes"}, {L"12", "offloadMFXModes"}, {L"13", "fallbackModes"}
    };
    const auto labelFor = [](const auto& slots, const wchar_t* id) -> const char* {
      for (const auto& slot : slots) if (!std::wcscmp(id, slot.id)) return slot.label;
      return nullptr;
    };
    bool otherModes = false;
    for (DWORD i = 0; ; ++i) {
      wchar_t name[256]{};
      DWORD length = ARRAYSIZE(name);
      const auto result = RegEnumValueW(fx, i, name, &length, nullptr, nullptr, nullptr, nullptr);
      if (result == ERROR_NO_MORE_ITEMS) break;
      if (result == ERROR_MORE_DATA) continue;
      if (result != ERROR_SUCCESS) { std::printf(",\"incomplete\":true"); break; }
      if (!_wcsnicmp(name, effect, ARRAYSIZE(effect) - 1)) {
        if (auto label = labelFor(effects, name + ARRAYSIZE(effect) - 1)) describeSlot(fx, name, label);
      } else if (!_wcsnicmp(name, mode, ARRAYSIZE(mode) - 1)) {
        if (auto label = labelFor(modes, name + ARRAYSIZE(mode) - 1)) describeSlot(fx, name, label);
        else otherModes = true;
      }
    }
    if (otherModes) std::printf(",\"otherModes\":true");
    RegCloseKey(fx);
  }
  std::printf("}");
}

void adapterDetails(const std::wstring& mic) {
  // Look up only this endpoint's parent. Some drivers omit InstanceId
  // from the MMDevice property store even when the PnP node is present.
  auto instance = L"SWD\\MMDEVAPI\\" + mic;
  DEVINST endpoint = 0, node = 0;
  wchar_t id[MAX_DEVICE_ID_LEN]{};
  if (CM_Locate_DevNodeW(&endpoint, instance.data(), CM_LOCATE_DEVNODE_NORMAL) != CR_SUCCESS ||
      CM_Get_Parent(&node, endpoint, 0) != CR_SUCCESS ||
      CM_Get_Device_IDW(node, id, MAX_DEVICE_ID_LEN, 0) != CR_SUCCESS) return;

  wchar_t version[32]{};
  DEVPROPTYPE type{};
  ULONG size = sizeof(version);
  if (CM_Get_DevNode_PropertyW(node, &DEVPKEY_Device_DriverVersion, &type,
      reinterpret_cast<PBYTE>(version), &size, 0) == CR_SUCCESS && type == DEVPROP_TYPE_STRING &&
      size > sizeof(wchar_t) && size <= sizeof(version) && version[size / sizeof(wchar_t) - 1] == 0 &&
      std::wcsspn(version, L"0123456789.") == std::wcslen(version)) {
    std::printf(",\"driver\":\"%ls\"", version);
  }

  // USB\VID_XXXX&PID_YYYY may be followed by a revision, interface and
  // device-specific serial. Only the two four-digit product codes are safe.
  if (!_wcsnicmp(id, L"USB\\VID_", 8) && !_wcsnicmp(id + 12, L"&PID_", 5) &&
      std::wcsspn(id + 8, L"0123456789abcdefABCDEF") == 4 &&
      std::wcsspn(id + 17, L"0123456789abcdefABCDEF") == 4 &&
      (id[21] == L'&' || id[21] == L'\\')) {
    std::printf(",\"usb\":\"%.4ls:%.4ls\"", id + 8, id + 17);
  }
}
} // namespace

int describeInput(const std::wstring& mic) {
  auto devices = enumerator();
  ComPtr<IMMDevice> device;
  ComPtr<IPropertyStore> store;
  if (!devices || FAILED(devices->GetDevice(mic.c_str(), &device)) ||
      FAILED(device->OpenPropertyStore(STGM_READ, &store))) return 1;

  PROPVARIANT value{};
  const auto form = SUCCEEDED(store->GetValue(PKEY_AudioEndpoint_FormFactor, &value)) &&
    value.vt == VT_UI4 ? value.ulVal : 0xffffffffUL;
  PropVariantClear(&value);
  if (form <= 10) std::printf("{\"form\":%lu", form);
  else std::printf("{\"form\":null");
  if (SUCCEEDED(store->GetValue(PKEY_AudioEngine_DeviceFormat, &value)) &&
      value.vt == VT_BLOB && value.blob.pBlobData && value.blob.cbSize >= sizeof(WAVEFORMATEX)) {
    WAVEFORMATEX format{};
    std::memcpy(&format, value.blob.pBlobData, sizeof(format));
    std::printf(",\"channels\":%u,\"rate\":%lu,\"bits\":%u",
      unsigned(format.nChannels), format.nSamplesPerSec, unsigned(format.wBitsPerSample));
  }
  PropVariantClear(&value);
  adapterDetails(mic);
  if (const auto guid = direct::endpointGuid(mic.c_str())) {
    effectDetails(HKEY_LOCAL_MACHINE, std::wstring(L"SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\MMDevices\\Audio\\Capture\\") + guid);
  }
  std::puts("}");
  return 0;
}
} // namespace sounddeck
