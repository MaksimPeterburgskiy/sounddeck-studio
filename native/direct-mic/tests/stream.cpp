#include "engine.h"

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <limits>
#include <random>
#include <thread>
#include <vector>

#define CHECK(condition) do { if (!(condition)) { \
  std::fprintf(stderr, "Failed at %s:%d: %s\n", __FILE__, __LINE__, #condition); std::abort(); \
} } while (0)

namespace {
using namespace sounddeck;
using namespace sounddeck::direct;
constexpr float guard = 123456.f;
constexpr U64 origin = 100 * ticksPerSecond;

float signal(U64 frame, unsigned channel) {
  return (channel ? -1.f : 1.f) * static_cast<float>(1 + frame % 997) / 1024.f;
}

struct Rig {
  Format f;
  Stream s;
  Reader worker;
  Engine engine;
  U64 now = origin, position = 0;
  std::array<float, 2 * maxFrames + 1> in{}, out{}, raw{}, lane{};

  explicit Rig(unsigned rate = 48000, unsigned channels = 1, unsigned maximum = 480) {
    CHECK(f.configure(rate, channels, maximum));
    s.gates = voice | capture;
  }
  void gates(unsigned mask, unsigned flags) {
    s.gates = changeGates(s.gates, mask, flags);
  }
  bool run(unsigned n, const float* src, bool reset = false, bool heartbeat = true) {
    position += n;
    now = origin + (position * ticksPerSecond) / f.rate;
    if (heartbeat) s.authorized = s.pump = now;
    out.fill(guard);
    const bool r = engine.process(s, f, src, out.data(), n, now, reset);
    const auto samples = std::size_t(n) * f.channels;
    CHECK(out[samples] == guard);
    bool audible = false;
    for (std::size_t i = 0; i < samples; ++i) {
      CHECK(out[i] >= -1 && out[i] <= 1);
      audible |= out[i] != 0;
    }
    CHECK(r == audible);
    return r;
  }
  bool run() { return run(f.frames, in.data()); }
  bool read(CaptureBlock& b) {
    raw.fill(guard);
    const bool r = worker.read(s, f, raw.data(), maxFrames, b, now);
    CHECK(raw[f.samples()] == guard);
    return r;
  }
  bool write(const CaptureBlock& b, const float* v, const float* c) {
    return worker.write(s, f, b, v, c, now);
  }
  void answer(float v, float c) {
    CaptureBlock b;
    CHECK(read(b));
    raw.fill(v);
    lane.fill(c);
    CHECK(write(b, raw.data(), lane.data()));
    CHECK(!read(b));
  }
};

void reconstruction(unsigned rate, unsigned channels, unsigned maximum, bool inplace) {
  Rig r(rate, channels, maximum);
  std::minstd_rand random(rate + channels);
  U64 frame = 0, seq = 0, gen = 0, lastQpc = 0;
  const unsigned delay = r.f.delayFrames();
  const auto stop = larger(rate * 2, delay * 8);
  while (frame < stop) {
    const unsigned n = 1 + random() % maximum;
    for (unsigned i = 0; i < n; ++i)
      for (unsigned c = 0; c < channels; ++c) r.in[i * channels + c] = signal(frame + i, c);
    float* dst = inplace ? r.in.data() : r.out.data();
    dst[n * channels] = guard;
    const U64 now = origin + (frame + n) * ticksPerSecond / rate;
    r.s.authorized = r.s.pump = now;
    r.now = now;
    const bool valid = r.engine.process(r.s, r.f, r.in.data(), dst, n, now);
    CHECK(valid == (frame + n > delay));
    CHECK(dst[n * channels] == guard);
    for (unsigned i = 0; i < n; ++i) {
      for (unsigned c = 0; c < channels; ++c) {
        const float expected = frame + i < delay ? 0 : signal(frame + i - delay, c);
        CHECK(dst[i * channels + c] == expected);
      }
    }
    CaptureBlock b;
    while (r.read(b)) {
      if (!gen) gen = b.generation;
      CHECK(b.generation == gen && b.sequence == seq++ && b.qpc100ns > lastQpc);
      CHECK(b.rate == rate && b.channels == channels && b.frames == r.f.frames);
      CHECK(b.startFrame == b.sequence * b.frames);
      lastQpc = b.qpc100ns;
      const auto expected = origin + b.startFrame * ticksPerSecond / rate;
      CHECK(lastQpc + 1 >= expected && lastQpc <= expected + 1);
      for (unsigned i = 0; i < b.frames; ++i)
        for (unsigned c = 0; c < channels; ++c) CHECK(r.raw[i * channels + c] == signal(b.startFrame + i, c));
      CHECK(r.write(b, r.raw.data(), nullptr));
    }
    frame += n;
  }
  CHECK(r.s.delivered && r.s.submitted == seq && !r.s.missed && !r.s.dropped && !r.s.rejected);
}

void deadlines() {
  Rig r;
  r.in.fill(.25f);
  CaptureBlock first, second;
  CHECK(!r.run());
  CHECK(!r.worker.read(r.s, r.f, r.raw.data(), r.f.frames - 1, first, r.now));
  CHECK(r.read(first));
  CHECK(!r.run() && r.read(second));
  for (unsigned i = 0; i < 7; ++i) {
    auto bad = first;
    switch (i) {
      case 0: bad.rate = 44100; break;
      case 1: bad.channels = 8; break;
      case 2: bad.frames = ~0u; break;
      case 3: ++bad.sequence; break;
      case 4: ++bad.generation; break;
      case 5: ++bad.startFrame; break;
      default: ++bad.qpc100ns;
    }
    CHECK(!r.write(bad, r.raw.data(), nullptr));
  }
  CHECK(r.write(second, r.raw.data(), nullptr));
  CHECK(!r.write(second, r.raw.data(), nullptr));
  for (unsigned i = 2; i < r.f.delay; ++i) { CHECK(!r.run()); r.answer(.5f, 0); }
  CHECK(!r.run(1, r.in.data()));
  CHECK(!r.write(first, r.raw.data(), nullptr));
  CHECK(!r.run(r.f.frames - 1, r.in.data()));
  CHECK(r.run() && r.out[0] == .25f);
  CHECK(r.run() && r.out[0] == .5f);
  CHECK(r.s.missed == 1 && r.s.rejected == 9);

  // Simulate a compromised or version-skewed producer after publication.
  r.s.slot[3].block.frames = ~0u;
  CHECK(!r.run() && r.s.missed == 2);
  r.s.slot[4].block.generation++;
  CHECK(!r.run() && r.s.missed == 3);
  r.s.slot[5].block.startFrame++;
  CHECK(!r.run() && r.s.missed == 4);
  r.s.slot[6].block.qpc100ns++;
  CHECK(!r.run() && r.s.missed == 5);
  r.s.slot[7].gates ^= voice;
  CHECK(!r.run() && r.s.missed == 6);
  CHECK(r.run() && r.out[0] == .5f);
  for (unsigned i = 0; i < r.f.slots() * 4; ++i) r.run();
  CHECK(!r.run());
  CaptureBlock resumed;
  CHECK(r.read(resumed) && resumed.sequence >= r.s.expired.load());
  CHECK(!r.write(first, r.raw.data(), nullptr));
}

// A 10 ms processor can only answer the packets covered by its completed
// frame interval. Check scheduling across the measured 441/448 mismatch.
void delayedProcessor(unsigned rate, unsigned maximum, bool vary) {
  Rig r(rate, 2, maximum);
  r.in.fill(.25f);
  std::minstd_rand rng(123);
  struct Response { CaptureBlock block; U64 ready; };
  std::deque<Response> queue;
  U64 received = 0;
  while (r.position < 3 * rate) {
    const unsigned n = vary ? 1 + rng() % maximum : maximum;
    const U64 now = origin + (r.position + n) * ticksPerSecond / rate;
    while (!queue.empty() && queue.front().ready && queue.front().ready < now) {
      const auto& item = queue.front();
      CHECK(r.worker.write(r.s, r.f, item.block, r.in.data(), nullptr, item.ready));
      queue.pop_front();
    }
    r.run(n, r.in.data());
    for (unsigned i = 0; i < n; ++i) {
      const auto expected = r.position - n + i < r.f.delayFrames() ? 0 : .25f;
      CHECK(r.out[2*i] == expected && r.out[2*i+1] == expected);
    }
    CaptureBlock b;
    while (r.read(b)) {
      queue.push_back({b, 0});
      received += b.frames;
      const U64 completed = received / (rate / 100) * (rate / 100);
      for (auto& reply : queue) {
        if (!reply.ready && reply.block.startFrame + reply.block.frames <= completed)
          reply.ready = now + 40 * 10000;
      }
    }
  }
  CHECK(!r.s.missed && !r.s.rejected && !r.s.dropped);
}

void gatesAndMute() {
  Rig r;
  r.in.fill(.5f);
  r.gates(clips, clips);
  for (unsigned i = 0; i < r.f.delay; ++i) { CHECK(!r.run()); r.answer(.25f, -.125f); }
  CHECK(r.run(7, r.in.data()) && r.out[0] == .125f);
  r.gates(voice, 0);
  CHECK(r.run(5, r.in.data()) && r.out[0] == -.125f);
  r.gates(voice, voice);
  CHECK(r.run(r.f.frames - 12, r.in.data()) && r.out[0] == -.125f);
  r.answer(.25f, -.125f);
  r.gates(clips, 0);
  r.gates(clips, clips);
  for (unsigned i = 0; i < r.f.delay; ++i) { CHECK(!r.run()); r.answer(.75f, .5f); }
  CHECK(r.run() && r.out[0] == 1);
  r.answer(.75f, .5f);
  r.gates(voice | clips, 0);
  CHECK(!r.run());
  CaptureBlock before;
  CHECK(r.read(before));
  r.gates(voice | clips | capture, clips);
  CHECK(!r.run());
  CHECK(!r.write(before, r.raw.data(), r.lane.data()));
  CaptureBlock b;
  CHECK(r.read(b) && b.sequence == 0 && b.generation > before.generation);
  CHECK(std::all_of(r.raw.begin(), r.raw.begin() + r.f.samples(), [](float x){return x == 0;}));
  r.lane.fill(.375f);
  CHECK(r.write(b, r.in.data(), r.lane.data()));
  for (unsigned i = 1; i < r.f.delay; ++i) { CHECK(!r.run()); r.answer(.75f, .375f); }
  CHECK(r.run() && r.out[0] == .375f);
  r.gates(muted, muted);
  CHECK(!r.run() && !r.read(b));
  CHECK(r.s.connected(r.f, r.now));
  r.gates(muted, 0);
  CHECK(!r.run());
  r.answer(.5f, .5f);
  CHECK(r.s.generation.load() != 0);
  CHECK(!r.run(r.f.frames, nullptr) && !r.read(b));
  CHECK(r.s.generation.load() == 0);
  r.in.fill(0);
  CHECK(!r.run() && !r.read(b));
  CHECK(!r.run(0, r.in.data()));
  CHECK(std::all_of(r.s.pcm, r.s.pcm + 2 * r.f.samples() * r.f.slots(), [](float x){return x == 0;}));
}

void continuousClips() {
  Rig r;
  r.in.fill(.75f);
  r.gates(clips, clips);
  for (unsigned i = 0; i < r.f.delay; ++i) { CHECK(!r.run()); r.answer(.25f, .125f); }
  CHECK(r.run() && r.out[0] == .375f);
  // Leave a raw block unread, close and reopen capture before the next
  // callback. Old speech must not reach the worker or the listener.
  r.gates(voice | capture, 0);
  r.gates(voice | capture, voice | capture);
  CaptureBlock b;
  CHECK(r.read(b) && r.raw[0] == 0);
  r.lane.fill(.125f);
  CHECK(r.write(b, r.in.data(), r.lane.data()));
  for (unsigned i = 0; i < r.f.delay; ++i) {
    CHECK(r.run() && r.out[0] == .125f);
    r.answer(.25f, .125f);
  }
  CHECK(r.run() && r.out[0] == .375f);
  r.answer(.25f, .125f);
  r.gates(voice | capture, 0);
  for (unsigned i = 0; i < 2 * r.f.delay; ++i) {
    CHECK(r.run() && r.out[0] == .125f);
    CHECK(r.read(b) && r.raw[0] == 0);
    CHECK(r.write(b, r.in.data(), r.lane.data()));
  }
  // A fast device mute always clears both sends.
  r.gates(muted, muted);
  r.gates(muted, 0);
  CHECK(!r.run());
}

void stallsAndResets() {
  Rig r;
  r.in.fill(.25f);
  for (unsigned i = 0; i < r.f.delay; ++i) { CHECK(!r.run()); r.answer(.25f, 0); }
  CHECK(r.run());
  CaptureBlock old, next;
  CHECK(r.read(old));
  CHECK(!r.run(0, r.in.data(), true));
  CHECK(!r.write(old, r.in.data(), nullptr));
  CHECK(!r.run() && r.read(next) && next.sequence == 0 && next.generation > old.generation);
  old = next;
  r.s.authorized = 0;
  CHECK(!r.run(r.f.frames, r.in.data(), false, false));
  CHECK(!r.read(next) && !r.write(old, r.in.data(), nullptr) && !r.s.connected(r.f, r.now));
  CHECK(!r.run() && r.read(next) && next.sequence == 0 && next.generation > old.generation);
  CHECK(!r.write(old, r.in.data(), nullptr));
  old = next;
  r.s.pump = r.now - maxPumpGap;
  CHECK(!r.run(r.f.frames, r.in.data(), false, false));
  CHECK(!r.run() && r.read(next) && next.generation > old.generation);
  old = next;
  CHECK(!r.run(r.f.frames, r.in.data(), true));
  CHECK(r.read(next) && next.generation > old.generation);
  CHECK(!r.write(old, r.in.data(), nullptr));
  old = next;
  r.position += r.f.rate;
  CHECK(!r.run() && r.read(next) && next.generation > old.generation);
  CHECK(!r.write(old, r.in.data(), nullptr));
  CHECK(r.write(next, nullptr, nullptr));
  for (unsigned i = 0; i < r.f.delay; ++i) { CHECK(!r.run()); r.answer(.125f, 0); }
  CHECK(r.run() && r.out[0] == .125f);
  CHECK(r.read(next));
  const U64 later = r.now + r.f.callbackLimit() + 1;
  CHECK(!r.worker.write(r.s, r.f, next, r.raw.data(), nullptr, later));
  r.s.retired.store(1);
  // A racing authorization refresh cannot revive a disconnected graph.
  CHECK(!r.run() && !r.read(next) && !r.s.connected(r.f, r.now));
}

void timestampJitter() {
  Rig r(44100, 2, 448);
  r.in.fill(.25f);
  U64 prior = 0, frame = 0;
  // A late callback can be followed by one that catches up immediately.
  // The capture estimate must keep advancing even when their spans overlap.
  for (unsigned ms : {10u, 11u, 30u, 40u}) {
    r.now = origin + ms * 10000;
    r.s.authorized = r.s.pump = r.now;
    CHECK(!r.engine.process(r.s, r.f, r.in.data(), r.out.data(), 441, r.now));
    CaptureBlock b;
    while (r.read(b)) {
      CHECK(b.qpc100ns > prior && b.qpc100ns <= r.now);
      CHECK(b.startFrame == frame);
      if (ms >= 30) {
        const U64 expected = origin + frame * ticksPerSecond / r.f.rate;
        CHECK(b.qpc100ns + 1 >= expected && b.qpc100ns <= expected + 1);
      }
      prior = b.qpc100ns;
      frame += b.frames;
    }
  }
  CHECK(frame == 4 * 441);
}

void hostileFloats() {
  Rig r;
  const auto nan = std::numeric_limits<float>::quiet_NaN();
  const auto inf = std::numeric_limits<float>::infinity();
  r.in.fill(-1);
  r.in[1] = nan;
  r.in[2] = inf;
  r.in[3] = -inf;
  r.gates(clips, clips);
  CHECK(!r.run());
  CaptureBlock b;
  CHECK(r.read(b) && r.raw[0] == -1 && r.raw[1] == 0 && r.raw[2] == 0 && r.raw[3] == 0);
  r.lane.fill(-.25f);
  r.lane[2] = .125f;
  r.lane[3] = nan;
  CHECK(r.write(b, r.in.data(), r.lane.data()));
  r.s.voiceData(r.f, 0)[1] = nan;
  r.s.voiceData(r.f, 0)[2] = inf;
  for (unsigned i = 1; i < r.f.delay; ++i) { CHECK(!r.run()); r.answer(.125f, 0); }
  CHECK(r.run());
  CHECK(r.out[0] == -1.f && r.out[1] == -.25f && r.out[2] == .125f && r.out[3] == 0);
}

void pressure() {
  // No cooperation at deadlines. Hold one packet, let the queue wrap and
  // verify that the producer never takes a worker-owned buffer.
  Rig r;
  r.in.fill(.5f);
  CHECK(!r.run());
  CHECK(r.s.slot[0].take(request, worker));
  r.s.voiceData(r.f, 0)[0] = guard;
  for (unsigned i = 0; i < r.f.slots() * 3; ++i) CHECK(!r.run());
  CHECK(r.s.dropped == 3 && r.s.voiceData(r.f, 0)[0] == guard);
  r.s.slot[0].state.store(empty);
  for (unsigned i = 0; i < r.f.slots() * 2; ++i) {
    r.run();
    CaptureBlock b;
    while (r.read(b)) CHECK(r.write(b, r.raw.data(), nullptr));
  }
  CHECK(r.out[0] == .5f && r.s.dropped == 3);
}

void concurrentCopies() {
  Rig r(44100, 2, 448);
  r.s.authorized = r.s.pump = origin;
  std::atomic<bool> done{false};
  std::atomic<unsigned> reads{0};
  // Race the actual two owners through many wraps. Deliberately allow
  // either side to miss deadlines. Every returned packet must be intact.
  std::thread consumer([&] {
    CaptureBlock b;
    while (!done.load()) {
      if (!r.worker.read(r.s, r.f, r.raw.data(), maxFrames, b, origin)) {
        std::this_thread::yield();
        continue;
      }
      ++reads;
      for (unsigned i = 0; i < b.frames; ++i) {
        CHECK(r.raw[2*i] == signal(b.startFrame + i, 0));
        CHECK(r.raw[2*i+1] == signal(b.startFrame + i, 1));
      }
      if (b.sequence % 19 == 0) std::this_thread::yield();
      r.worker.write(r.s, r.f, b, r.raw.data(), nullptr, origin);
    }
  });
  for (U64 seq = 0; seq < 12000; ++seq) {
    for (unsigned i = 0; i < r.f.frames; ++i) {
      r.in[2*i] = signal(seq * r.f.frames + i, 0);
      r.in[2*i+1] = signal(seq * r.f.frames + i, 1);
    }
    const bool ok = r.engine.process(r.s, r.f, r.in.data(), r.out.data(), r.f.frames, origin);
    if (!seq) {
      const auto timeout = std::chrono::steady_clock::now() + std::chrono::seconds(5);
      while (!reads.load() && std::chrono::steady_clock::now() < timeout) std::this_thread::yield();
      CHECK(reads.load());
    }
    for (unsigned i = 0; i < r.f.frames; ++i) {
      const U64 expected = (seq - r.f.delay) * r.f.frames + i;
      CHECK(r.out[2*i] == (ok ? signal(expected, 0) : 0.f));
      CHECK(r.out[2*i+1] == (ok ? signal(expected, 1) : 0.f));
    }
  }
  done.store(true);
  consumer.join();
  CHECK(r.s.missed + r.s.delivered == 12000 - r.f.delay);
}
}  // namespace

int main() {
  Format f;
  CHECK(!f.configure(0, 1, 1) && !f.configure(48000, 0, 480) && !f.configure(44100, 3, 448));
  CHECK(!f.configure(48000, 2, 0) && !f.configure(48000, 2, 4097));
  for (unsigned hz : {8000u, 16000u, 22050u, 32000u, 44100u, 48000u, 88200u, 96000u, 192000u}) {
    for (unsigned ch : {1u, 2u}) {
      for (unsigned max : {127u, 448u, 1024u, 4096u}) {
        reconstruction(hz, ch, max, false);
        reconstruction(hz, ch, max, true);
      }
    }
  }
  deadlines();
  for (bool vary : {false, true}) {
    delayedProcessor(44100, 448, vary);
    delayedProcessor(48000, 480, vary);
  }
  gatesAndMute();
  continuousClips();
  stallsAndResets();
  timestampJitter();
  hostileFloats();
  pressure();
  concurrentCopies();
  std::puts("Direct microphone frame, gate, timing, overload and recovery tests passed.");
}
