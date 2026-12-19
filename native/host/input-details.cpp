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
  std::puts("}");
  return 0;
}
} // namespace sounddeck
