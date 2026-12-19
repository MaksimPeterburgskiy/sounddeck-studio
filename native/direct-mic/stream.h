#pragma once

#include "transport.h"
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <numeric>
#include <type_traits>

// The protocol is shared by the DLL, the worker and the device-independent
// tests. Only lock-free, naturally aligned integer atomics cross a process
// boundary. Sizes and offsets always come from a private, validated Format.
namespace sounddeck::direct {
using U64 = std::uint64_t;
using Word = std::atomic<U64>;
static_assert(Word::is_always_lock_free && std::atomic<unsigned>::is_always_lock_free);
constexpr unsigned protocol = 2;
constexpr unsigned maxFrames = 4096;
constexpr unsigned maxRate = 192000;
constexpr unsigned workerRate = 48000;
constexpr unsigned latencyMs = 60;
constexpr unsigned maxSlots = 30;
constexpr unsigned maxPacket = maxRate / 200;
constexpr U64 ticksPerSecond = 10000000;
constexpr U64 maxPumpGap = ticksPerSecond / 8;
constexpr U64 maxControlGap = ticksPerSecond / 4;
constexpr unsigned voice = 1, clips = 2, capture = 4, muted = 8;
constexpr U64 voiceMask = (0xfffffULL << 4) | voice;
constexpr U64 clipMask = (0xfffffULL << 24) | clips;
// Raw capture can stop while the board is still playing. Keep its epoch
// separate from the device mute, which always invalidates both lanes.
constexpr U64 captureMask = (0x3ffULL << 44) | capture;
constexpr U64 privacyMask = (0x3ffULL << 54) | muted;

inline U64 changeGates(U64 old, unsigned mask, unsigned flags) {
  U64 next = (old & ~static_cast<U64>(mask)) | (flags & mask);
  const U64 changed = next ^ old;
  // A mute followed by unmute between callbacks must still retire old PCM.
  if (changed & voice) next = (next & ~voiceMask) | ((next + (1ULL << 4)) & voiceMask);
  if (changed & clips) next = (next & ~clipMask) | ((next + (1ULL << 24)) & clipMask);
  if (changed & capture) next = (next & ~captureMask) | ((next + (1ULL << 44)) & captureMask);
  if (changed & muted) next += 1ULL << 54;
  return next;
}

inline U64 duration(unsigned frames, unsigned rate) {
  return (frames * ticksPerSecond + rate / 2) / rate;
}
inline bool fresh(U64 stamp, U64 now, U64 tolerance) {
  // Another thread may publish a newer timestamp just after our clock read.
  return stamp && (stamp > now ? stamp - now <= ticksPerSecond / 50 : now - stamp <= tolerance);
}
inline unsigned ceilDiv(unsigned n, unsigned d) { return (n + d - 1) / d; }
inline unsigned larger(unsigned a, unsigned b) { return a > b ? a : b; }

// The bridge precomputes one sinc kernel per phase in each direction.
inline bool supportedRate(double hz) {
  if (!(hz >= 8000 && hz <= maxRate)) return false;
  const auto rate = static_cast<unsigned>(hz);
  const auto factor = std::gcd(rate, workerRate);
  return rate == hz && rate / factor <= 1024 && workerRate / factor <= 1024;
}

struct Format {
  unsigned rate = 0, channels = 0, maximum = 0, frames = 0, delay = 0;

  // Windows callbacks and IPC packets are independent. Align requests with
  // the host's 10 ms cadence where possible. At 44.1 kHz, 221-frame requests
  // would force the worker to wait for a second answer to get frame 442.
  // Three 147-frame requests finish together. At 22.05 kHz use 7 per 20 ms.
  bool configure(unsigned hz, unsigned ch, unsigned max) {
    if (!supportedRate(hz) || ch < 1 || ch > 2 || !max || max > maxFrames) return false;
    rate = hz;
    channels = ch;
    maximum = max;
    const unsigned unit = rate == 44100 ? 147 : rate == 22050 ? 63 : ceilDiv(rate, 200);
    const unsigned minimum = ceilDiv(maximum, 8);
    frames = ceilDiv(minimum, unit) * unit;
    if (frames > maxPacket) frames = minimum;
    delay = larger(ceilDiv(rate * latencyMs, 1000 * frames), ceilDiv(2 * maximum, frames));
    return slots() <= maxSlots && frames <= maxPacket;
  }
  unsigned slots() const { return delay + 1; }
  unsigned samples() const { return frames * channels; }
  unsigned delayFrames() const { return delay * frames; }
  // Stop accepting queued data when callbacks themselves stall. Allow
  // scheduling jitter without carrying a pre-suspend queue into a new call.
  U64 callbackLimit() const { return duration(maximum, rate) + ticksPerSecond / 25; }
};

enum State : unsigned { empty, filling, request, worker, pending, reply, playing };
struct Slot {
  std::atomic<unsigned> state{empty};
  CaptureBlock block;
  U64 gates = 0;

  bool take(unsigned from, unsigned to) {
    return state.compare_exchange_strong(from, to);
  }
  // A slot left behind at its deadline may be recycled. Never wait for or
  // steal a slot that the other thread is currently copying.
  bool reclaim() {
    unsigned from = state.load();
    return (from == empty || from == request || from == pending || from == reply) &&
           take(from, filling);
  }
};

struct alignas(64) Stream {
  // Worker control thread authorizes a short session lease. Its I/O thread
  // renews a separate heartbeat so a hung producer cannot keep recording.
  alignas(64) Word authorized{0}, pump{0}, gates{muted}, retired{0};
  alignas(64) Word callback{0}, applied{0}, generation{0}, published{0}, expired{0};
  alignas(64) Word submitted{0}, delivered{0}, missed{0}, dropped{0}, rejected{0};
  Slot slot[maxSlots];
  // Input and voice use the same lane at disjoint ownership states.
  float pcm[maxSlots * maxPacket * 2 * 2]{};

  float* voiceData(const Format& f, U64 sequence) {
    return pcm + (sequence % f.slots()) * 2 * f.samples();
  }
  static std::size_t bytes(const Format& f) {
    return offsetof(Stream, pcm) + f.slots() * 2 * f.samples() * sizeof(float);
  }
  bool live(U64 now) const {
    return !retired.load() && fresh(authorized.load(), now, maxControlGap) &&
           fresh(pump.load(), now, maxPumpGap);
  }
  bool current(const Format& f, U64 now) const {
    return live(now) && fresh(callback.load(), now, f.callbackLimit());
  }
  bool connected(const Format& f, U64 now) const {
    // A single send can change between consecutive Windows callbacks. The
    // transport remains live while the other lane is still playing.
    return current(f, now) && !((applied.load() ^ gates.load()) & privacyMask);
  }
};
static_assert(std::is_standard_layout_v<Stream> && sizeof(float) == 4);

// Test the bits before any FP arithmetic, including signaling NaNs. A unity
// path is exact within [-1,1]. Clamp only at the final output.
inline float finite(float sample) {
  std::uint32_t bits;
  std::memcpy(&bits, &sample, sizeof bits);
  return (bits & 0x7f800000u) == 0x7f800000u ? 0.f : sample;
}
inline float clampMix(float a, float b) {
  const double sample = static_cast<double>(finite(a)) + finite(b);
  return sample > 1.0 ? 1.f : sample < -1.0 ? -1.f : static_cast<float>(sample);
}
inline void zero(float* buffer, unsigned samples) {
  for (unsigned i = 0; i < samples; ++i) buffer[i] = 0;
}

inline bool valid(const CaptureBlock& b, const Format& f, U64 generation, U64 sequence) {
  return b.rate == f.rate && b.channels == f.channels && b.frames == f.frames &&
         b.generation == generation && b.sequence == sequence &&
         b.startFrame == sequence * f.frames && b.qpc100ns;
}

// One Reader per connection. A claim protects samples and metadata as a
// unit. A slow or dead worker can cost a packet, never stall the callback.
class Reader {
  U64 generation_ = 0, next_ = 0;
 public:
  bool read(Stream& s, const Format& f, float* dst, unsigned capacity,
            CaptureBlock& block, U64 now) {
    s.pump.store(now);
    if (!dst || capacity < f.frames || !s.current(f, now)) return false;
    const U64 current = s.generation.load();
    if (!current) return false;
    if (generation_ != current) {
      generation_ = current;
      next_ = 0;
    }
    const U64 end = s.published.load();
    if (end > next_ && end - next_ > f.slots()) next_ = end - f.slots();
    const U64 first = s.expired.load();
    if (next_ < first) next_ = first;
    for (unsigned i = 0; next_ < end && i < f.slots(); ++i) {
      const U64 seq = next_++;
      auto& slot = s.slot[seq % f.slots()];
      if (!slot.take(request, worker)) continue;
      const auto b = slot.block;
      if (b.generation != generation_ || b.sequence != seq) {
        slot.state.store(request);
        continue;
      }
      auto* src = s.voiceData(f, seq);
      const auto gates = s.gates.load();
      bool ok = valid(b, f, generation_, seq) && s.generation.load() == generation_ &&
                !((gates ^ slot.gates) & privacyMask) && !(gates & muted) &&
                seq >= s.expired.load() && s.live(now);
      if (ok && (gates & capture) && !((gates ^ slot.gates) & captureMask)) {
        for (unsigned n = 0; n < f.samples(); ++n) dst[n] = finite(src[n]);
      } else {
        zero(dst, f.samples());
      }
      zero(src, f.samples());
      const U64 changed = gates ^ s.gates.load();
      if (changed & captureMask) zero(dst, f.samples());
      ok = ok && s.generation.load() == generation_ && seq >= s.expired.load() &&
           !(changed & privacyMask) && s.live(now);
      slot.state.store(ok ? pending : empty);
      if (!ok) {
        zero(dst, f.samples());
        ++s.rejected;
        continue;
      }
      block = b;
      return true;
    }
    return false;
  }

  bool write(Stream& s, const Format& f, const CaptureBlock& block,
             const float* voiceIn, const float* clipsIn, U64 now) {
    const U64 seq = block.sequence;
    auto& slot = s.slot[seq % f.slots()];
    if (!valid(block, f, generation_, seq) || generation_ != s.generation.load() ||
        !s.current(f, now) || seq < s.expired.load() || !slot.take(pending, worker)) {
      ++s.rejected;
      return false;
    }
    if (!valid(slot.block, f, generation_, seq) || block.qpc100ns != slot.block.qpc100ns) {
      slot.state.store(pending);
      ++s.rejected;
      return false;
    }
    const U64 gates = s.gates.load(), changed = gates ^ slot.gates;
    const bool useVoice = voiceIn && (gates & voice) && (gates & capture) && !(changed & (voiceMask | captureMask));
    const bool useClips = clipsIn && (gates & clips) && !(changed & clipMask);
    auto* v = s.voiceData(f, seq);
    auto* c = v + f.samples();
    for (unsigned n = 0; n < f.samples(); ++n) {
      v[n] = useVoice ? finite(voiceIn[n]) : 0.f;
      c[n] = useClips ? finite(clipsIn[n]) : 0.f;
    }
    const bool ok = !(gates & muted) && !(changed & privacyMask) &&
                    generation_ == s.generation.load() && seq >= s.expired.load() && s.live(now);
    if (!ok) {
      zero(v, f.samples() * 2);
      ++s.rejected;
    }
    slot.state.store(ok ? reply : empty);
    return ok;
  }
};
}  // namespace sounddeck::direct
