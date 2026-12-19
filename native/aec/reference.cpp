#include "reference.h"

#include <algorithm>
#include <cmath>
#include <cstring>

#include "common_audio/resampler/push_sinc_resampler.h"
#include "rtc_base/zero_memory.h"

namespace sounddeck::aec {
namespace {

float decode(const std::uint8_t*& src, Encoding encoding) {
  if (!src) return 0;
  if (encoding == Encoding::Float) {
    float sample;
    std::memcpy(&sample, src, sizeof(sample));
    src += sizeof(sample);
    return std::isfinite(sample) ? std::clamp(sample, -1.f, 1.f) : 0;
  }
  // WASAPI PCM valid bits are left-aligned in the little-endian container.
  const unsigned bytes = encoding == Encoding::Pcm16 ? 2 : encoding == Encoding::Pcm24 ? 3 : 4;
  std::int32_t sample = 0;
  std::memcpy(reinterpret_cast<std::uint8_t*>(&sample) + 4 - bytes, src, bytes);
  src += bytes;
  return static_cast<float>(sample) / 2147483648.f;
}

std::uint64_t ticks(unsigned count, unsigned sampleRate) {
  return (std::uint64_t(count) * 1000 * ticksPerMs + sampleRate / 2) / sampleRate;
}

}  // namespace

Reference::~Reference() { rtc::ExplicitZeroMemory(blocks_.data(), sizeof(blocks_)); }

bool Reference::publish(const Block& block) {
  const auto write = written_.load(std::memory_order_relaxed);
  if (write - read_.load(std::memory_order_acquire) == blocks_.size()) return false;
  blocks_[write % blocks_.size()] = block;
  written_.store(write + 1, std::memory_order_release);
  return true;
}

unsigned Reference::pending() const {
  const auto read = read_.load(std::memory_order_relaxed);
  return static_cast<unsigned>(written_.load(std::memory_order_acquire) - read);
}

const Block* Reference::front() const {
  const auto read = read_.load(std::memory_order_relaxed);
  if (read == written_.load(std::memory_order_acquire)) return nullptr;
  return &blocks_[read % blocks_.size()];
}

void Reference::pop() {
  const auto read = read_.load(std::memory_order_relaxed);
  auto& slot = blocks_[read % blocks_.size()];
  rtc::ExplicitZeroMemory(&slot, sizeof(slot));
  read_.store(read + 1, std::memory_order_release);
}

void Reference::flush() {
  for (unsigned left = pending(); left; --left) pop();
}

void Reference::poll(std::uint64_t now, bool idle) {
  idle_.store(idle);
  heartbeat_.store(now);
}

void Reference::invalidate() {
  heartbeat_.store(0);
  generation_.fetch_add(1);
}

bool Reference::healthy(std::uint64_t now) const {
  const auto poll = heartbeat_.load();
  return poll && poll <= now + blockTicks && now <= poll + 80 * ticksPerMs;
}

bool Format::valid() const {
  return channels >= 1 && channels <= 2 && sampleRate >= 8000 &&
         sampleRate <= 192000 &&
         (sampleRate % 100 == 0 || sampleRate == 11025 || sampleRate == 22050);
}

struct Framer::State {
  Reference& output;
  const Format format;
  const unsigned length, converted;
  std::uint64_t generation = 0;
  std::uint64_t nextPosition = 0, nextTime = 0, inputTime = 0;
  unsigned used = 0, filled = 0;
  bool wasIdle = false;
  float input[2][1920]{};
  float outputSamples[2][640]{};
  std::unique_ptr<webrtc::PushSincResampler> resampler[2];
  Block block;

  // 22.05 and 11.025 kHz have fractional 10 ms frame counts. Convert 147
  // samples at a time into exactly 320 or 640, then reblock without drift.
  State(Reference& out, Format f)
      : output(out), format(f), length(f.sampleRate % 100 ? 147 : f.sampleRate / 100),
        converted(f.sampleRate == 22050 ? 320 : f.sampleRate == 11025 ? 640 : frames) {}

  void clear() {
    used = filled = 0;
    wasIdle = false;
    nextPosition = nextTime = inputTime = 0;
    for (auto& channel : resampler) channel.reset();
    rtc::ExplicitZeroMemory(input, sizeof(input));
    rtc::ExplicitZeroMemory(outputSamples, sizeof(outputSamples));
    rtc::ExplicitZeroMemory(&block, sizeof(block));
  }

  bool convert() {
    for (unsigned ch = 0; ch < format.channels; ++ch) {
      if (resampler[ch]) {
        resampler[ch]->Resample(input[ch], length, outputSamples[ch], converted);
        for (unsigned i = 0; i < converted; ++i)
          outputSamples[ch][i] = std::clamp(outputSamples[ch][i], -1.f, 1.f);
      }
    }
    used = 0;
    for (unsigned i = 0; i < converted;) {
      if (!filled) block.time = inputTime + ticks(i, rate);
      const auto n = std::min(frames - filled, converted - i);
      for (unsigned ch = 0; ch < format.channels; ++ch) {
        const float* samples = resampler[ch] ? outputSamples[ch] : input[ch];
        std::copy_n(samples + i, n, block.samples[ch].data() + filled);
      }
      i += n;
      filled += n;
      if (filled == frames) {
        if (format.channels == 1) block.samples[1] = block.samples[0];
        block.generation = generation;
        if (!output.publish(block)) return false;
        filled = 0;
      }
    }
    return true;
  }
};

Framer::Framer(Reference& output, Format format) : state_(std::make_unique<State>(output, format)) {}
Framer::~Framer() { state_->clear(); }

bool Framer::packet(const void* samples, unsigned count, std::uint64_t position,
                    std::uint64_t time, bool discontinuity) {
  auto& s = *state_;
  const auto hz = s.format.sampleRate;
  if (!s.format.valid() || !count || count > hz / 10 || !time) return false;

  // The first packet of a new WASAPI stream commonly carries DISCONTINUITY.
  // Afterwards check both device frames and QPC. Timestamp jitter is normal.
  const auto generation = s.output.generation();
  if (s.generation != generation) {
    s.clear();
    s.generation = generation;
  }
  if (s.nextTime && (discontinuity || position != s.nextPosition ||
      time > s.nextTime + 2 * blockTicks || s.nextTime > time + 2 * blockTicks))
    return false;
  if (!s.nextTime && hz != rate) {
    for (unsigned ch = 0; ch < s.format.channels; ++ch)
      s.resampler[ch] = std::make_unique<webrtc::PushSincResampler>(s.length, s.converted);
  }
  const auto delay = hz == rate ? 0 : ticks(webrtc::SincResampler::kKernelSize / 2, hz);
  // A healthy, idle endpoint establishes that audio before playback was silent.
  // Include that prefix on a partial first packet to avoid closing the mic
  // until the next packet arrives. A generation change clears wasIdle.
  const unsigned firstGroup = (frames + s.converted - 1) / s.converted * s.length;
  const unsigned prefix = s.wasIdle && count < firstGroup ? firstGroup - count : 0;
  if (time <= delay + ticks(prefix, hz)) return false;
  s.wasIdle = false;
  s.nextPosition = position + count;
  s.nextTime = time + ticks(count, hz);
  auto src = static_cast<const std::uint8_t*>(samples);
  for (unsigned i = 0; i < prefix + count; ++i) {
    if (!s.used) s.inputTime = time + ticks(i, hz) - ticks(prefix, hz) - delay;
    for (unsigned ch = 0; ch < s.format.channels; ++ch)
      s.input[ch][s.used] = i < prefix ? 0.f : decode(src, s.format.encoding);
    if (++s.used == s.length && !s.convert()) return false;
  }
  return true;
}

void Framer::idle() {
  // Loopback sends no packets when playback stops. Don't join a partial
  // tail or the resampler's previous samples to the next playback session.
  if (state_->nextTime) state_->clear();
  state_->generation = state_->output.generation();
  state_->wasIdle = true;
}

}  // namespace sounddeck::aec
