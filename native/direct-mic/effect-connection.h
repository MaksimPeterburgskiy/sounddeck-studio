#pragma once
#include "engine.h"
#include "ipc.h"

namespace sounddeck::direct {

class EffectConnection {
  Settings settings_;
  Verification verification_;
  Clock clock_;
  Format format_;
  Handle stop_, thread_;
  std::atomic<bool> armed_{false}, reset_{false};
  Word lastCallback_{0};
  Publication<Stream> active_;
  Engine engine_;

  static DWORD WINAPI control(void* self);
  void attach(HANDLE changed, HKEY state);
  bool running() const;
 public:
  ~EffectConnection() { stop(); }
  void start(const Settings& settings, const Format& format);
  void stop();
  void reset() { reset_.store(true); }
  U64 latency() const {
    return armed_.load() ? duration(format_.delayFrames(), format_.rate) : 0;
  }

  SD_MIC_RT(connection) bool process(const float* src, float* dst, unsigned frames, unsigned channels) {
    const U64 now = clock_.now();
    if (frames) lastCallback_.store(now);
    if (!armed_.load() && src) {
      if (src != dst) {
        for (unsigned i = 0; i < frames * channels; ++i) dst[i] = src[i];
      }
      // The latch may have changed while copying the input.
      if (!armed_.load()) return frames != 0;
    } else if (armed_.load()) {
      Publication<Stream>::Pin pin(active_);
      if (pin.view) {
        return engine_.process(*pin.view, format_, src, dst, frames, now, reset_.exchange(false));
      }
    }
    zero(dst, frames * channels);
    return false;
  }
};
}  // namespace sounddeck::direct
