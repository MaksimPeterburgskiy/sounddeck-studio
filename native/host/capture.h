#pragma once

#include "devices.h"
#include "protocol.h"

#include <audioclient.h>
#include <audiopolicy.h>
#include <endpointvolume.h>

#include <atomic>
#include <thread>

namespace sounddeck {
namespace {
// The capture lease keeps the APO clock running for recording, meters and
// monitoring even without callers. Its post-effect samples are never used
// as the source. Windows must authorize this app before it can receive PCM.
class Listener {
  ComPtr<IMMDevice> endpoint;
  ComPtr<IAudioEndpointVolume> volume;
  ComPtr<IAudioSessionManager2> sessions;
  ComPtr<IAudioClient> lease;
  ComPtr<IAudioCaptureClient> discard;
 public:
  ~Listener() { release(); }
  bool init(const std::wstring& id) {
    auto devices = enumerator();
    DWORD state = 0;
    return devices && SUCCEEDED(devices->GetDevice(id.c_str(), &endpoint)) &&
      SUCCEEDED(endpoint->GetState(&state)) && state == DEVICE_STATE_ACTIVE &&
      SUCCEEDED(endpoint->Activate(__uuidof(IAudioEndpointVolume), CLSCTX_ALL, nullptr,
        reinterpret_cast<void**>(volume.GetAddressOf()))) &&
      SUCCEEDED(endpoint->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr,
        reinterpret_cast<void**>(sessions.GetAddressOf())));
  }
  bool external(bool& found) {
    ComPtr<IAudioSessionEnumerator> list;
    int count = 0;
    found = false;
    if (FAILED(sessions->GetSessionEnumerator(&list)) || FAILED(list->GetCount(&count))) return false;
    for (int i = 0; i < count; ++i) {
      ComPtr<IAudioSessionControl> session;
      ComPtr<IAudioSessionControl2> details;
      AudioSessionState status;
      DWORD pid = 0;
      if (FAILED(list->GetSession(i, &session)) || FAILED(session->GetState(&status))) continue;
      if (status == AudioSessionStateActive && SUCCEEDED(session.As(&details)) &&
          SUCCEEDED(details->GetProcessId(&pid)) && pid != GetCurrentProcessId()) {
        found = true;
        break;
      }
    }
    return true;
  }
  bool muted(bool& result) {
    BOOL value = TRUE;
    if (FAILED(volume->GetMute(&value))) return false;
    result = value != FALSE;
    return true;
  }
  bool start() {
    if (discard) return true;
    WAVEFORMATEX* mix = nullptr;
    if (FAILED(endpoint->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
            reinterpret_cast<void**>(lease.GetAddressOf()))) || FAILED(lease->GetMixFormat(&mix))) return false;
    const HRESULT initialized = lease->Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_NOPERSIST,
                                                  1000000, 0, mix, nullptr);
    CoTaskMemFree(mix);
    if (FAILED(initialized) || FAILED(lease->GetService(IID_PPV_ARGS(&discard))) || FAILED(lease->Start())) return false;
    return true;
  }
  void release() {
    if (lease) lease->Stop();
    discard.Reset();
    lease.Reset();
  }
  bool drain() {
    for (unsigned n = 0; n < 32; ++n) {
      BYTE* ignored = nullptr;
      UINT32 frames = 0;
      DWORD flags = 0;
      const auto hr = discard->GetBuffer(&ignored, &frames, &flags, nullptr, nullptr);
      if (hr == AUDCLNT_S_BUFFER_EMPTY) return true;
      if (FAILED(hr) || FAILED(discard->ReleaseBuffer(frames))) return false;
    }
    return true;
  }
};
} // namespace

class CaptureWatch {
  std::atomic<bool> running{true};
  std::atomic<unsigned> request{0};
  std::atomic<unsigned> state{0};
  std::atomic<ULONGLONG> stamp{0};
  std::thread thread;
  void observe(const std::wstring& mic) {
    Listener listener;
    if (!listener.init(mic)) return;
    bool external = false, muted = true;
    ULONGLONG nextPoll = 0;
    while (running.load()) {
      const auto now = GetTickCount64();
      if (now >= nextPoll) {
        // The IPC authorization already blocks raw data on lock. Release
        // the WASAPI lease as well, even when always-on is requested.
        if (!Transport::activeSession()) {
          state.store(denied);
          stamp.store(now);
          return;
        }
        if (!listener.external(external)) return;
        nextPoll = now + 100;
      }
      if (!listener.muted(muted)) return;
      const auto wanted = request.load();
      const bool keep = (wanted & wire::lease) || (external && (wanted & wire::capture));
      unsigned next = available | (external ? outside : 0u) | (muted ? silent : 0u);
      if (keep) {
        if (!listener.start() || !listener.drain()) {
          state.store(next | denied);
          stamp.store(now);
          return;
        }
        next |= opened;
      } else {
        listener.release();
      }
      state.store(next);
      stamp.store(now);
      Sleep(keep || external ? 10 : 50);
    }
  }
 public:
  enum State : unsigned { available = 1, outside = 2, silent = 4, opened = 8, denied = 16 };
  explicit CaptureWatch(const std::wstring& mic) : thread([this, mic] {
    if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return;
    while (running.load()) {
      state.store(0);
      observe(mic);
      if (!(state.load() & denied)) state.store(0);
      for (int i = 0; i < 10 && running.load(); ++i) Sleep(50);
    }
    CoUninitialize();
  }) {}
  ~CaptureWatch() { running.store(false); thread.join(); }
  void set(unsigned flags) { request.store(flags); }
  unsigned get() const { return GetTickCount64() - stamp.load() < 1000 ? state.load() : 0; }
};
} // namespace sounddeck
