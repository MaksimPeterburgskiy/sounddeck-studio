#include "protocol.h"

#include <cstdio>
#include <cstdlib>
#include <deque>
#include <memory>

using namespace sounddeck;
namespace {
#define CHECK(x) do { if (!(x)) { std::fprintf(stderr, "line %d: %s\n", __LINE__, #x); std::abort(); } } while (0)

void roundTrip(AudioBridge& audio, unsigned rate, unsigned channels) {
  std::array<float, maxFrames * 2> samples{};
  std::deque<wire::Input> replies;
  CaptureBlock block{rate, channels, 0, 9};
  unsigned resets = 0, packets = 0, total = 0, seen = 0;
  auto write = [&](const CaptureBlock& returned, const float* voice, const float* clips) {
    CHECK(returned.startFrame == total && returned.sequence == seen++);
    for (unsigned i = 0; i < returned.frames; ++i, ++total) {
      if (total < rate / 30) continue;
      CHECK(std::abs(voice[i * channels] - .25f) < .0001f);
      if (channels == 2) CHECK(std::abs(voice[i * 2 + 1] + .5f) < .0001f);
      CHECK(std::abs(clips[i * channels] - .125f) < .0001f);
    }
  };
  auto send = [&](unsigned gen, unsigned seq, std::uint64_t time, const AudioLane& packet) {
    CHECK(seq == packets++);
    // Each output describes the center of the input filter, including
    // the fractional position for requests spanning capture callbacks.
    const double halfWidth = std::ceil(24. * std::max(1., double(rate) / workerRate));
    const double lag = rate == workerRate ? 0. : 10000000. * (halfWidth / rate - 1. / workerRate);
    CHECK(std::abs(double(time) - (10000000. + 100000. * seq - lag)) < 4.);
    replies.push_back({{wire::input, 1, gen, seq}, packet});
  };
  AudioLane clips{};
  clips.fill(.125f);
  // Include the 441/448 mismatch, changing callbacks, fragments at stereo
  // boundaries and requests larger than the renderer packet.
  while (block.startFrame < 2 * rate) {
    const unsigned sizes[] = {448, 448, 448, 441, 1, 127, 512, 191, 853, 29, 3, 96};
    block.frames = std::min(sizes[block.sequence % 12], rate / 50);
    block.qpc100ns = 10000000 + block.startFrame * 10000000ULL / rate;
    for (std::size_t i = 0; i < block.frames; ++i) {
      samples[channels * i] = .25f;
      if (channels == 2) samples[2 * i + 1] = -.5f;
    }
    CHECK(audio.submit(block, samples.data(), [&] { ++resets; }, send));
    block.startFrame += block.frames;
    ++block.sequence;
    while (replies.size() > 1) {
      auto& item = replies.front();
      CHECK(audio.reply(item.header.generation, item.header.sequence, item.samples.data(), clips.data(), write));
      CHECK(!audio.reply(item.header.generation, item.header.sequence, item.samples.data(), clips.data(), write));
      replies.pop_front();
    }
  }
  CHECK(resets == 1 && packets == block.startFrame * 100 / rate);
  CHECK(total > block.startFrame - rate / 20 && total <= block.startFrame);
}

// Part of a native callback has already been assembled when a mute changes.
// One older reply is still in flight. Neither it nor filter history may
// reintroduce the muted lane, or cut samples from the unaffected lane.
void retireLane(AudioBridge& audio, unsigned rate, bool muteVoice) {
  audio.reset();
  AudioLane mic{}, clip{};
  mic.fill(.25f);
  clip.fill(.5f);
  const unsigned frames = rate / 100;
  unsigned generation = 0, packets = 0, resets = 0, written = 0;
  CaptureBlock block{rate, 2, 0, 17};
  auto submit = [&](unsigned count) {
    block.frames = count;
    CHECK(audio.submit(block, mic.data(), [&] { ++resets; },
      [&](unsigned g, unsigned seq, std::uint64_t, const AudioLane& samples) {
        CHECK(seq == packets++);
        generation = g;
        if (muteVoice && seq == 3)
          for (unsigned i = 0; i < 160; ++i) CHECK(samples[i] == 0);
      }));
    block.startFrame += count;
    ++block.sequence;
  };
  bool muted = false;
  auto write = [&](const CaptureBlock& req, const float* v, const float* c) {
    CHECK(req.sequence == written++);
    if (!muted) return;
    for (unsigned i = 0; i < req.frames * 2; ++i) {
      CHECK((muteVoice ? v[i] : c[i]) == 0);
      CHECK(std::abs((muteVoice ? c[i] : v[i]) - (muteVoice ? .5f : .25f)) < .00001f);
    }
  };
  submit(frames);
  submit(90);
  submit(frames);
  submit(frames);
  CHECK(packets == 3);
  for (unsigned n = 0; n < 2; ++n) CHECK(audio.reply(generation, n, mic.data(), clip.data(), write));
  CHECK(written == 2);
  muted = true;
  if (muteVoice) audio.retireVoice(true);
  else audio.retireClips();
  CHECK(audio.reply(generation, 2, mic.data(), clip.data(), write));
  submit(frames - 90);
  AudioLane silence{};
  CHECK(audio.reply(generation, 3, muteVoice ? silence.data() : mic.data(),
                    muteVoice ? clip.data() : silence.data(), write));
  CHECK(resets == 1 && written == 5);
}

void mixHeadroom(AudioBridge& audio) {
  AudioLane mic{}, clip{};
  mic.fill(1.5f);
  clip.fill(-.7f);
  unsigned gen = 0;
  CHECK(audio.submit({48000, 2, 480, 1, 0, 10000000, 0}, mic.data(), []{},
    [&](unsigned g, unsigned, std::uint64_t, const AudioLane&) { gen = g; }));
  CHECK(audio.reply(gen, 0, mic.data(), clip.data(), [](const auto&, const float* v, const float* c) {
    CHECK(std::abs(v[0] + c[0] - .8f) < .00001f);
  }));
}

void missingAndStale(AudioBridge& audio) {
  AudioLane mic{}, clip{};
  mic.fill(.25f);
  clip.fill(.5f);
  unsigned gen = 0, received = 0;
  auto push = [&](unsigned seq, unsigned epoch = 1) {
    CaptureBlock block{48000, 2, 480, epoch, seq, 1, seq * 480ull};
    CHECK(audio.submit(block, mic.data(), []{}, [&](unsigned g, unsigned, std::uint64_t, const AudioLane&) { gen = g; }));
  };
  auto write = [&](const CaptureBlock& block, const float* v, const float* c) {
    CHECK(block.sequence == received++);
    CHECK(*v == (block.sequence == 0 ? 0.f : .25f));
    CHECK(*c == (block.sequence == 0 ? 0.f : .5f));
  };
  push(0);
  push(1);
  CHECK(!audio.reply(gen, 2, mic.data(), clip.data(), write));
  CHECK(audio.reply(gen, 1, mic.data(), clip.data(), write));
  CHECK(received == 2);
  CHECK(!audio.reply(gen, 0, mic.data(), clip.data(), write));
  push(2);
  const auto old = gen;
  push(0, 2);
  CHECK(gen != old && !audio.reply(old, 2, mic.data(), clip.data(), write));
  const auto replacement = gen;
  push(9, 2);
  CHECK(gen != replacement);
  audio.reset();
  CHECK(!audio.reply(gen, 0, mic.data(), clip.data(), write));
  CHECK(!audio.submit({}, nullptr, []{}, [](auto...){ }));
  for (unsigned i = 0; i < 1000; ++i) push(i);
  CHECK(!audio.reply(old, 0, mic.data(), clip.data(), write));
}

// Verify actual signal content, not only the number of resampled frames.
// The right channel stays silent and out-of-band tones must not fold back.
void convertTone(unsigned from, unsigned to, unsigned hz, bool pass) {
  Resampler<2> converter;
  converter.configure(from, to);
  constexpr double tau = 6.283185307179586;
  double energy = 0, real = 0, imaginary = 0;
  unsigned n = 0;
  for (unsigned i = 0; i < from / 2; ++i) {
    const float x = static_cast<float>(std::sin(tau * hz * i / from));
    converter.push({x, 0}, [&](const std::array<float, 2>& y) {
      CHECK(y[1] == 0);
      if (n >= to / 10) {
        const double sample = y[0];
        energy += sample * sample;
        real += sample * std::cos(tau * hz * n / to);
        imaginary += sample * std::sin(tau * hz * n / to);
      }
      ++n;
    });
  }
  CHECK(n == to / 2);
  const double count = n - to / 10;
  if (pass) {
    const double amplitude = 2 * std::hypot(real, imaginary) / count;
    CHECK(std::abs(amplitude - 1) < .005);
    CHECK(energy / count - amplitude * amplitude / 2 < .00001);
  } else {
    CHECK(energy / count < .00001);
  }
  converter.configure(from, to);
  for (unsigned i = 0; i < 500; ++i)
    converter.push({}, [](auto y) { CHECK(y[0] == 0 && y[1] == 0); });
}
} // namespace

int main() {
  auto audio = std::make_unique<AudioBridge>();
  for (unsigned rate : {44100u, 48000u})
    for (bool voice : {true, false}) retireLane(*audio, rate, voice);
  mixHeadroom(*audio);
  for (unsigned hz : {8000u, 16000u, 22050u, 24000u, 32000u, 44100u, 48000u, 88200u, 96000u, 192000u})
    for (unsigned channels : {1u, 2u}) roundTrip(*audio, hz, channels);
  missingAndStale(*audio);
  convertTone(44100, 48000, 1000, true);
  convertTone(48000, 44100, 17000, true);
  convertTone(192000, 48000, 18000, true);
  convertTone(48000, 16000, 6000, true);
  convertTone(8000, 48000, 3000, true);
  convertTone(96000, 48000, 30000, false);
  convertTone(48000, 16000, 11000, false);
  std::puts("Mixed callback lengths, 20 mic formats, stream recreation, stalled worker and late replies passed");
}
