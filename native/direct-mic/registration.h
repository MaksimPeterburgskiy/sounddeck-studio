#pragma once
#include <windows.h>
#include <objbase.h>
#include <cwchar>

namespace sounddeck::direct {
inline constexpr CLSID effectId = {0x3b940949,0x1d9a,0x42d6,{0xbe,0x82,0x4d,0x68,0xce,0x32,0xe6,0x71}};
inline constexpr wchar_t configKey[] = L"SOFTWARE\\SoundDeckStudio\\DirectMic";
inline constexpr wchar_t stateKey[] = L"SOFTWARE\\SoundDeckStudio\\DirectMic\\State";

// Return the validated GUID suffix for the microphone's registry key.
// Reject noncanonical GUID syntax before using any part of a device path.
inline const wchar_t* endpointGuid(const wchar_t* id, bool capture = true) {
  const auto prefix = capture ? L"{0.0.1.00000000}." : L"{0.0.0.00000000}.";
  if (std::wcslen(id) != 55 || std::wcsncmp(id, prefix, 17) || id[17] != L'{') return nullptr;
  const auto text = id + 17;
  GUID guid{};
  wchar_t canonical[39]{};
  if (FAILED(CLSIDFromString(text, &guid)) ||
      !StringFromGUID2(guid, canonical, ARRAYSIZE(canonical)) || _wcsicmp(canonical, text)) return nullptr;
  return text;
}

// Setup writes a different nonce *before* each audio restart. An older graph
// must never acknowledge a later candidate. There is no user-supplied path
// or handle and the event carries no samples, even when the mic is live.
struct Verification {
  wchar_t name[96]{};
  bool load(const wchar_t* endpoint) {
    wchar_t selected[96]{}, nonce[39]{};
    DWORD bytes = sizeof(nonce);
    GUID id{};
    if (RegGetValueW(HKEY_LOCAL_MACHINE, configKey, L"Verification", RRF_RT_REG_SZ,
                     nullptr, nonce, &bytes) || bytes != sizeof(nonce) || *nonce != L'{' ||
        FAILED(CLSIDFromString(nonce, &id))) return false;
    bytes = sizeof(selected);
    if (RegGetValueW(HKEY_LOCAL_MACHINE, configKey, L"EndpointId", RRF_RT_REG_SZ,
                     nullptr, selected, &bytes) || _wcsicmp(endpoint, selected)) return false;
    constexpr wchar_t prefix[] = L"Global\\SoundDeck-Mic-Check-";
    std::wmemcpy(name, prefix, ARRAYSIZE(prefix));
    return StringFromGUID2(id, name + ARRAYSIZE(prefix) - 1, 39) == 39;
  }
};
}  // namespace sounddeck::direct
