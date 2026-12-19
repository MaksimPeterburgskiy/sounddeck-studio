#pragma once

#include <array>
#include <atomic>
#include <cstdint>
#include <memory>

namespace sounddeck::aec {

constexpr unsigned rate = 48000;
constexpr unsigned frames = rate / 100;
constexpr std::uint64_t ticksPerMs = 10000;
constexpr std::uint64_t blockTicks = 10 * ticksPerMs;

using Channel = std::array<float, frames>;
struct Block {
  Channel samples[2]{};
  std::uint64_t time = 0;
  std::uint64_t generation = 0;
};

// Single WASAPI producer and single mic consumer. A release publishes a
// complete block or retires a consumed one. Neither side waits for the other.
class Reference {
 public:
  ~Reference();
  bool publish(const Block& block);
  void poll(std::uint64_t now, bool idle);
  void invalidate();
  std::uint64_t generation() const { return generation_.load(); }
  bool healthy(std::uint64_t now) const;
  bool idle() const { return idle_.load(); }

  unsigned pending() const;
  const Block* front() const;
  void pop();
  void flush();

 private:
  std::array<Block, 16> blocks_{};  // hard limit of 160 ms
  std::atomic<std::uint64_t> read_{0}, written_{0};
  std::atomic<std::uint64_t> generation_{1}, heartbeat_{0};
  std::atomic<bool> idle_{true};
};

enum class Encoding { Float, Pcm16, Pcm24, Pcm32 };
struct Format {
  unsigned sampleRate, channels;
  Encoding encoding;
  bool valid() const;
};

// Decodes arbitrary length packets and resamples on the loopback thread.
// Passing null samples denotes a WASAPI packet flagged SILENT.
class Framer {
 public:
  Framer(Reference& output, Format format);
  ~Framer();
  bool packet(const void* samples, unsigned count, std::uint64_t position,
              std::uint64_t time, bool discontinuity);
  void idle();

 private:
  struct State;
  std::unique_ptr<State> state_;
};

}  // namespace sounddeck::aec
