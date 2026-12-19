#pragma once

#include "registration.h"
#include <mmdeviceapi.h>
#include <wrl/client.h>

#include <string>

namespace sounddeck {
using Microsoft::WRL::ComPtr;

inline ComPtr<IMMDeviceEnumerator> enumerator() {
  ComPtr<IMMDeviceEnumerator> devices;
  CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&devices));
  return devices;
}

inline bool endpointId(const std::wstring& id, EDataFlow flow) {
  return id.size() == 55 && direct::endpointGuid(id.c_str(), flow == eCapture);
}

int stream(const std::wstring& mic);
int describeInput(const std::wstring& mic);
} // namespace sounddeck
