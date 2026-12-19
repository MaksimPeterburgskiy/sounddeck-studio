#pragma once

#include "reference.h"

#include <algorithm>
#include <cmath>
#include <cstring>

#include "rtc_base/zero_memory.h"

namespace sounddeck::aec {

// Loopback includes local monitoring and call apps playing a mic test.
// That audio follows our voice. An acoustic echo travels the other way.
// Compare both directions before excluding a monitor block from analysis.
class MonitorDetector {
  static constexpr int stride = 8;
  static constexpr int width = frames / stride;  // 10 ms at 6 kHz

  template<int blocks>
  struct History {
    static constexpr int size = blocks * width;
    float data[size]{}, last{}, previous{};

    template<class Sample>
    void append(Sample sample, bool digital) {
      if constexpr (blocks > 1) std::memmove(data, data + width, (size - width) * sizeof(float));
      for (int i = 0; i < width; ++i) {
        float sum = 0;
        for (int j = 0; j < stride; ++j) sum += sample(i * stride + j);
        const float value = sum / stride;
        // A two-sample difference removes DC from the digital comparison.
        // For room reflections use a second difference to reduce spurious
        // matches on the pitch of a sustained vowel.
        data[size - width + i] = digital ? value - previous : value - 2 * last + previous;
        previous = last;
        last = value;
      }
    }
  };

  // Four independent sums allow compilers to vectorize these small,
  // overlapping dot products without relaxing floating-point checks.
  struct Match { float cross, energy; };
  template<int n>
  static Match compare(const float (&x)[n], const float* y) {
    static_assert(n % 4 == 0);
    float dot[4]{}, power[4]{};
    for (int i = 0; i < n; i += 4)
      for (int j = 0; j < 4; ++j) {
        dot[j] += x[i+j] * y[i+j];
        power[j] += y[i+j] * y[i+j];
      }
    return {dot[0] + dot[1] + dot[2] + dot[3], power[0] + power[1] + power[2] + power[3]};
  }

  History<64> voice;
  History<2> playback;
  History<25> speakers;
  History<1> microphone;
  int monitorDelay = 0;
  int matches = 0;

  // Match a 20 ms waveform against previously processed voice. Search
  // around the last delay first. Never use monitor samples as mic output.
  bool matchesVoice() {
    constexpr int limit = History<64>::size - History<2>::size;
    float power = 0;
    for (float x : playback.data) power += x * x;
    if (power < playback.size * 1e-9f) {
      matches = 0;
      return false;
    }

    float score = 0;
    int best = 0;
    auto search = [&](int first, int last) {
      for (int delay = first; delay <= last; ++delay) {
        const auto* ref = voice.data + limit - delay;
        const auto [cross, energy] = compare(playback.data, ref);
        if (cross <= 0 || energy < power * .001f || energy > power * 10000) continue;
        const float squared = cross * cross / (power * energy);
        if (squared > score) {
          score = squared;
          best = delay;
        }
      }
    };
    // A single very strong match or two at a stable delay can establish
    // a monitor. Once locked, tolerate codec distortion within 0.5 ms of
    // the predicted delay. A new delay still needs independent evidence.
    constexpr float acquire = .68f * .68f;
    const float follow = matches >= 3 ? .46f * .46f : acquire;
    if (matches) search(std::max(0, monitorDelay - 3), std::min(limit, monitorDelay + 3));
    if (score < follow) search(0, limit);
    const bool stable = matches && std::abs(best - monitorDelay) <= 4;
    monitorDelay = best;
    if (score < (stable ? follow : acquire)) matches = 0;
    else matches = stable ? std::min(3, matches + 1) : 1;
    return matches >= 2 || score >= .88f * .88f;
  }

  // Reflections can spread the energy over several delays. Look for
  // consistent signed correlation at each lag over time instead of asking
  // for the strongest reflection to win on every packet.
  static constexpr int lags = History<25>::size - width + 1;
  float correlation[lags]{};
  int rendered = 0;
  unsigned roomHold = 0;

  void updateRoom() {
    // Account for zero or multiple render blocks per capture callback.
    const int shift = std::min((rendered - 1) * width, lags);
    rendered = 0;
    if (shift > 0) {
      std::memmove(correlation + shift, correlation, (lags - shift) * sizeof(float));
      std::fill_n(correlation, shift, 0.f);
    } else if (shift < 0) {
      std::memmove(correlation, correlation - shift, (lags + shift) * sizeof(float));
      std::fill_n(correlation + lags + shift, -shift, 0.f);
    }
    if (roomHold) --roomHold;
    float power = 0;
    for (float x : microphone.data) power += x * x;
    const bool audible = power > width * 1e-9f;
    for (int lag = 0; lag < lags; ++lag) {
      auto& value = correlation[lag];
      value *= .94f;
      if (!audible) continue;
      const auto* ref = speakers.data + lags - 1 - lag;
      const auto [cross, energy] = compare(microphone.data, ref);
      if (energy < width * 1e-10f) continue;
      // Weight a weak reference less, but keep checking when the mic
      // gets louder than the speakers. A feedback loop can do just that.
      value += .06f * cross / std::sqrt(power * std::max(energy, power));
      // A likely acoustic return gets the full reference for at least 2 s.
      if (std::abs(value) > .26f) roomHold = 200;
    }
  }

 public:
  ~MonitorDetector() { rtc::ExplicitZeroMemory(this, sizeof(*this)); }

  bool isMonitor(const Block& block) {
    const auto& left = block.samples[0];
    const auto& right = block.samples[1];
    const auto mono = [&](int i) { return .5f * (left[i] + right[i]); };
    speakers.append(mono, false);
    playback.append(mono, true);
    ++rendered;
    if (matches) monitorDelay -= width;
    float l = 0, r = 0, side = 0;
    for (unsigned i = 0; i < frames; ++i) {
      l += left[i] * left[i];
      r += right[i] * right[i];
      side += (left[i] - right[i]) * (left[i] - right[i]);
    }
    // A mono monitor may play on just one side. Keep both channels for
    // distinct stereo content, even if its downmix resembles our voice.
    const bool stereo = side > .02f * (l + r) && std::min(l, r) > .01f * (l + r);
    if (roomHold || stereo) {
      matches = 0;
      return false;
    }
    return matchesVoice();
  }

  void observeMic(const Channel* data, unsigned channels) {
    microphone.append([&](int i) {
      return channels == 1 ? data[0][i] : .5f * (data[0][i] + data[1][i]);
    }, false);
    updateRoom();
  }

  void observeOutput(const float* pcm, unsigned channels) {
    voice.append([&](int i) {
      return channels == 1 ? pcm[i] : .5f * (pcm[2*i] + pcm[2*i+1]);
    }, true);
    if (matches) monitorDelay += width;
  }
};

}  // namespace sounddeck::aec
