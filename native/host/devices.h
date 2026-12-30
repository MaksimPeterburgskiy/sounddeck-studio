#pragma once

#include "registration.h"
#include <mmdeviceapi.h>
#include <wrl/client.h>

#include <string>
#include <vector>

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

struct CablePins {
  bool present = false;
  struct Pin {
    std::wstring id, label;
    bool speaker;
  };
  std::vector<Pin> active;

  // Pack46 exposes Speakers and Line Out (16 channels). Both can be
  // configured for stereo and both can be renamed in Windows Sound.
  const Pin* playbackPin() const {
    const Pin* preferred = nullptr;
    for (const auto& pin : active) {
      if (active.size() > 1 && !pin.speaker) continue;
      if (preferred) return nullptr;
      preferred = &pin;
    }
    if (!preferred || preferred->label.empty()) return nullptr;
    // Chromium exposes the friendly name, but not the Windows endpoint ID.
    for (const auto& pin : active) {
      if (&pin != preferred && pin.label == preferred->label) return nullptr;
    }
    return preferred;
  }
};

int stream(const std::wstring& mic);
int describeInput(const std::wstring& mic);
} // namespace sounddeck
