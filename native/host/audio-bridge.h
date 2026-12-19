#pragma once

#include "../direct-mic/stream.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <numeric>
#include <vector>

namespace sounddeck {

using direct::maxFrames;
using direct::workerRate;
constexpr unsigned packetFrames = workerRate / 100;
using AudioLane = std::array<float, packetFrames * 2>;

// Continuous rational conversion. A windowed sinc low-pass is shared by
// both channels of each lane. Keep phase across callbacks, including at
// 44.1 kHz, where 448-frame requests straddle our 10 ms boundaries.
template <unsigned N> class Resampler {
  using Frame = std::array<float, N>;
  static constexpr unsigned history = 384;
  std::array<Frame, history> samples{};
  std::vector<float> coefficients;
  unsigned from = 0, to = 0, phase = 0, index = 0, width = 0;
 public:
  void configure(unsigned inputRate, unsigned outputRate) {
    phase = index = 0;
    samples.fill({});
    const unsigned common = std::gcd(inputRate, outputRate);
    if (from == inputRate / common && to == outputRate / common) return;
    from = inputRate / common;
    to = outputRate / common;
    if (from == to) return;
    const double ratio = std::min(1., double(to) / from);
    width = std::min(history, 2 * static_cast<unsigned>(std::ceil(24 / ratio)));
    coefficients.resize(std::size_t(to) * width);
    constexpr double pi = 3.14159265358979323846;
    const double cutoff = .94 * ratio;
    for (unsigned p = 0; p < to; ++p) {
      auto* row = coefficients.data() + p * width;
      double sum = 0;
      for (unsigned j = 0; j < width; ++j) {
        const double x = j - (width / 2. - 1 + double(p) / to);
        const double sinc = x == 0 ? cutoff : std::sin(pi * x * cutoff) / (pi * x);
        row[j] = static_cast<float>(sinc * (.5 + .5 * std::cos(2 * pi * x / width)));
        sum += row[j];
      }
      for (unsigned j = 0; j < width; ++j) row[j] = static_cast<float>(row[j] / sum);
    }
  }

  // push() emits with phase/to input frames of fractional delay in
  // addition to the filter's fixed center. The unity path has no filter.
  std::uint64_t lag100ns(unsigned inputRate) const {
    if (from == to) return 0;
    const std::uint64_t delay = (width / 2 - 1) * to + phase;
    return delay * 10000000ULL / (std::uint64_t(to) * inputRate);
  }

  void clear(unsigned first, unsigned count) {
    for (auto& frame : samples) std::fill_n(frame.begin() + first, count, 0.f);
  }

  template <class Emit> void push(const Frame& input, Emit&& emit) {
    if (from == to) { emit(input); return; }
    index = index ? index - 1 : width - 1;
    samples[index] = input;
    phase += to;
    while (phase >= from) {
      phase -= from;
      const auto* row = coefficients.data() + phase * width;
      Frame output{};
      for (unsigned j = 0, pos = index; j < width; ++j) {
        for (unsigned c = 0; c < N; ++c) output[c] += samples[pos][c] * row[j];
        if (++pos == width) pos = 0;
      }
      emit(output);
    }
  }
};

// Frame-clocked adapter between two independent block sizes. The audio
// engine expects a reply for the exact original request. Neither the renderer
// nor its responses can determine the number of frames copied to a slot.
class AudioBridge {
  static constexpr unsigned maxPending = 256;
  static constexpr unsigned maxPackets = 16;
  std::array<CaptureBlock, maxPending> requests{};
  std::array<float, maxFrames * 2> voice{}, clips{};
  Resampler<2> input;
  Resampler<4> output;
  AudioLane packet{};
  CaptureBlock previous{};
  std::uint64_t firstTime = 0;
  std::uint32_t generation = 0, sent = 0, returned = 0;
  std::uint32_t voiceFrom = 0, clipsFrom = 0;
  unsigned first = 0, pending = 0, filled = 0, assembled = 0;

  template <class Write>
  void consume(const float* v, const float* c, Write& write) {
    static constexpr AudioLane silence{};
    if (returned < voiceFrom) v = silence.data();
    if (returned < clipsFrom) c = silence.data();
    ++returned;
    for (unsigned i = 0; i < packet.size(); i += 2) {
      output.push({direct::finite(v[i]), direct::finite(v[i+1]), direct::finite(c[i]), direct::finite(c[i+1])},
        [&](const std::array<float, 4>& samples) {
          if (!pending) return;
          const auto& req = requests[first];
          if (req.channels == 1) {
            voice[filled] = .5f * (samples[0] + samples[1]);
            clips[filled] = .5f * (samples[2] + samples[3]);
          } else {
            voice[filled*2] = samples[0];
            voice[filled*2+1] = samples[1];
            clips[filled*2] = samples[2];
            clips[filled*2+1] = samples[3];
          }
          if (++filled == req.frames) {
            write(req, voice.data(), clips.data());
            filled = 0;
            first = (first + 1) % maxPending;
            --pending;
          }
        });
    }
  }

 public:
  // Keep request positions and clock phase intact. A muted lane cannot
  // come back through a late reply, FIR history or a partial native block.
  void retireVoice(bool clearCapture) {
    voiceFrom = sent;
    output.clear(0, 2);
    voice.fill(0);
    if (clearCapture) {
      input.clear(0, 2);
      packet.fill(0);
    }
  }
  void retireClips() {
    clipsFrom = sent;
    output.clear(2, 2);
    clips.fill(0);
  }

  void reset(unsigned rate = workerRate) {
    previous = {};
    voiceFrom = clipsFrom = 0;
    first = pending = assembled = filled = sent = returned = 0;
    packet.fill(0);
    voice.fill(0);
    clips.fill(0);
    // Forget both histories on a new stream or a privacy boundary.
    input.configure(rate, workerRate);
    output.configure(workerRate, rate);
  }

  // Timestamp the first frame of each 480-frame input packet, even when it
  // spans several engine requests. The worker can reset AEC at the same edge.
  template <class Restart, class Send>
  bool submit(const CaptureBlock& block, const float* data, Restart&& restart, Send&& send) {
    if (!block.frames || block.frames > maxFrames || (block.channels != 1 && block.channels != 2) ||
        !direct::supportedRate(block.rate)) return false;
    if (previous.rate != block.rate || previous.channels != block.channels ||
        previous.generation != block.generation || previous.sequence + 1 != block.sequence ||
        previous.startFrame + previous.frames != block.startFrame || pending == maxPending ||
        sent - returned >= maxPackets || sent > UINT32_MAX - 64) {
      reset(block.rate);
      ++generation;
      restart();
    }
    previous = block;
    requests[(first + pending++) % maxPending] = block;
    for (unsigned i = 0; i < block.frames; ++i) {
      const float left = direct::finite(data[i * block.channels]);
      const float right = block.channels == 1 ? left : direct::finite(data[2*i + 1]);
      input.push({left, right}, [&](const std::array<float, 2>& frame) {
        if (!assembled) {
          const auto timestamp = block.qpc100ns + i * 10000000ULL / block.rate;
          const auto lag = input.lag100ns(block.rate);
          firstTime = timestamp > lag ? timestamp - lag : 1;
        }
        packet[2 * assembled] = frame[0];
        packet[2 * assembled + 1] = frame[1];
        if (++assembled == packetFrames) {
          assembled = 0;
          const auto seq = sent++;
          send(generation, seq, firstTime, packet);
        }
      });
    }
    return true;
  }

  template <class Write>
  bool reply(std::uint32_t epoch, std::uint32_t sequence, const float* v, const float* c, Write&& write) {
    if (generation != epoch || sequence < returned || sequence >= sent || !pending) return false;
    // Advance through dropped packets. Never slip the next voice/clip forward
    // into a missing reply's time slot. The transport rejects late completions.
    static constexpr AudioLane silence{};
    while (returned < sequence) consume(silence.data(), silence.data(), write);
    consume(v, c, write);
    return true;
  }
};
}  // namespace sounddeck
