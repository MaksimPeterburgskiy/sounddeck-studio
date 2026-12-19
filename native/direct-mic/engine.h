#pragma once
#include "stream.h"

// Use the SDK's AVRT code section for the effect's real-time methods.
// MinGW gives each inline definition its own subsection for COMDAT folding.
#if defined(SoundDeckMic_EXPORTS) && defined(_MSC_VER)
#define SD_MIC_RT(name) __declspec(code_seg("RT_CODE"))
#elif defined(SoundDeckMic_EXPORTS) && defined(__MINGW32__)
#define SD_MIC_RT(name) __attribute__((section("RT_CODE$" #name)))
#else
#define SD_MIC_RT(name)
#endif

namespace sounddeck::direct {

// Private state of a single effect. Windows can use the same input and
// output buffer. Consume each input span before overwriting its samples.
class Engine {
  // Keep publication stamps outside worker-writable memory. In particular,
  // a reply cannot attribute pre-mute audio to a new set of send gates.
  struct Stamp { U64 time = 0, gates = 0; };
  Stamp sent_[maxSlots]{};
  U64 generation_ = 0, sequence_ = 0, gates_ = 0, last_ = 0, lastPacket_ = 0;
  unsigned offset_ = 0;
  bool running_ = false, filling_ = false, playing_ = false;

  SD_MIC_RT(flush) void flush(Stream& s, const Format& f) {
    if (!running_) return;
    running_ = filling_ = playing_ = false;
    s.generation.store(0);
    for (unsigned i = 0; i < f.slots(); ++i) {
      auto& slot = s.slot[i];
      const unsigned state = slot.state.load();
      if (state == playing || state == filling || slot.reclaim()) {
        zero(s.voiceData(f, i), 2 * f.samples());
        slot.state.store(empty);
      }
    }
  }

  SD_MIC_RT(begin) void begin(Stream& s, const Format& f, U64 qpc) {
    // Callback scheduling jitter can make two capture estimates overlap.
    // Keep timestamps strictly ordered without accumulating a clock offset.
    if (sequence_ && qpc <= lastPacket_) qpc = lastPacket_ + 1;
    lastPacket_ = qpc;
    auto& input = s.slot[sequence_ % f.slots()];
    filling_ = input.reclaim();
    sent_[sequence_ % f.slots()] = filling_ ? Stamp{qpc, gates_} : Stamp{};
    if (filling_) {
      input.block = {f.rate, f.channels, f.frames, generation_, sequence_, qpc, sequence_ * f.frames};
      input.gates = gates_;
    } else {
      ++s.dropped;
    }

    if (sequence_ < f.delay) return;
    const U64 wanted = sequence_ - f.delay;
    // A deadline belongs to the first frame of the packet. Never splice a
    // tardy answer into a partially played packet, or slide it into the next.
    s.expired.store(wanted + 1);
    auto& due = s.slot[wanted % f.slots()];
    if (due.take(reply, playing)) {
      const auto& stamp = sent_[wanted % f.slots()];
      playing_ = valid(due.block, f, generation_, wanted) &&
                 due.block.qpc100ns == stamp.time && due.gates == stamp.gates &&
                 !((stamp.gates ^ gates_) & privacyMask);
      if (!playing_) {
        zero(s.voiceData(f, wanted), 2 * f.samples());
        due.state.store(empty);
      }
    } else if (due.reclaim()) {
      zero(s.voiceData(f, wanted), 2 * f.samples());
      due.state.store(empty);
    }
    if (playing_) ++s.delivered;
    else ++s.missed;
  }

  SD_MIC_RT(finish) void finish(Stream& s, const Format& f) {
    if (playing_) {
      const U64 due = sequence_ - f.delay;
      zero(s.voiceData(f, due), 2 * f.samples());
      s.slot[due % f.slots()].state.store(empty);
      playing_ = false;
    }
    if (filling_) {
      s.slot[sequence_ % f.slots()].state.store(request);
      ++s.submitted;
      filling_ = false;
    }
    offset_ = 0;
    s.published.store(++sequence_);
  }

 public:
  void retire(Stream& s, const Format& f) { flush(s, f); }
  // now is the QPC timestamp at callback entry in 100 ns units. A null
  // source is BUFFER_SILENT, regardless of the contents of the engine buffer.
  SD_MIC_RT(engine) bool process(Stream& s, const Format& f, const float* src, float* dst,
                                 unsigned count, U64 now, bool reset = false) {
    if (!count) {
      // Reset is consumed on entry, even if Windows supplied no frames.
      if (reset || !src) flush(s, f);
      return false;
    }
    const unsigned samples = count * f.channels;
    const U64 gates = s.gates.load();
    const U64 changedGates = gates ^ gates_;
    const bool continuousClips = (gates & clips) && !(changedGates & clipMask);
    if (reset || !fresh(last_, now, f.callbackLimit()) || (changedGates & privacyMask) ||
        ((changedGates & captureMask) && !continuousClips)) flush(s, f);
    gates_ = gates;
    last_ = now;

    // The endpoint mute can arrive as either flagged silence or all-zero
    // PCM. Never inject a soundboard over either, even during a gate change.
    bool audible = false;
    if (src && !(gates & muted) && s.live(now)) {
      for (unsigned i = 0; i < samples; ++i) {
        if (finite(src[i]) != 0.f) { audible = true; break; }
      }
    }
    if (!audible) {
      flush(s, f);
      zero(dst, samples);
      s.applied.store(gates);
      s.callback.store(now);
      return false;
    }
    if (!running_) {
      sequence_ = offset_ = 0;
      generation_ = now > generation_ ? now : generation_ + 1;
      s.published.store(0);
      s.expired.store(0);
      s.generation.store(generation_);
      running_ = true;
    }

    bool validAudio = false;
    for (unsigned done = 0; done < count;) {
      if (!offset_) {
        const U64 lag = duration(count - done, f.rate);
        begin(s, f, now > lag ? now - lag : 1);
      }
      const unsigned remaining = f.frames - offset_;
      const unsigned frames = remaining < count - done ? remaining : count - done;
      const unsigned start = done * f.channels, offset = offset_ * f.channels;
      const unsigned n = frames * f.channels;
      if (filling_) {
        auto* raw = s.voiceData(f, sequence_) + offset;
        if (gates & capture) {
          for (unsigned i = 0; i < n; ++i) raw[i] = finite(src[start + i]);
        } else {
          zero(raw, n);
        }
      }
      if (playing_) {
        const U64 due = sequence_ - f.delay;
        const U64 changed = gates ^ sent_[due % f.slots()].gates;
        const bool takeVoice = (gates & voice) && (gates & capture) && !(changed & (voiceMask | captureMask));
        const bool takeClips = (gates & clips) && !(changed & clipMask);
        const auto* v = s.voiceData(f, due) + offset;
        const auto* c = v + f.samples();
        for (unsigned i = 0; i < n; ++i) {
          const float mixed = clampMix(takeVoice ? v[i] : 0.f, takeClips ? c[i] : 0.f);
          dst[start + i] = mixed;
          validAudio |= mixed != 0.f;
        }
      } else {
        zero(dst + start, n);
      }
      done += frames;
      offset_ += frames;
      if (offset_ == f.frames) finish(s, f);
    }

    // A control transition during this callback wins over the whole buffer.
    if (gates != s.gates.load() || !s.live(now)) {
      zero(dst, samples);
      return false;
    }
    // Acknowledge the gates only after processing the complete output.
    s.applied.store(gates);
    s.callback.store(now);
    return validAudio;
  }
};
}  // namespace sounddeck::direct
