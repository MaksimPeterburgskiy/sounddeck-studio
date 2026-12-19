#include "echo.h"
#include "processor.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <limits>
#include <random>
#include <vector>

namespace {
using namespace sounddeck::aec;
constexpr std::uint64_t start = 300000000;

double square(double sample) { return sample * sample; }

void check(bool valid, const char* message) {
  if (!valid) {
    std::fprintf(stderr, "FAIL %s\n", message);
    std::exit(1);
  }
}

void formats() {
  for (const auto hz : {8000u, 11025u, 16000u, 22050u, 32000u, 44100u, 48000u,
                        88200u, 96000u, 192000u}) {
    Reference ref;
    Framer framer(ref, {hz, 2, Encoding::Float});
    const double radians = 2 * std::acos(-1.) * 400;
    const auto count = hz * 8 / 100;
    std::vector<float> samples(2 * count);
    for (unsigned i = 0; i < count; ++i) {
      samples[2*i] = .5f * std::sin(radians * i / hz);
      samples[2*i+1] = .25f * std::cos(radians * i / hz);
    }
    unsigned offset = 0;
    const unsigned chunks[] = {1, 77, 448, 1000, 37};
    for (unsigned n = 0; offset < count; ++n) {
      const auto length = std::min(chunks[n % 5], count - offset);
      const auto time = start + offset * 10000000ULL / hz;
      check(framer.packet(&samples[offset*2], length, offset, time, !n), "split packet");
      offset += length;
    }
    for (unsigned n = 0; n < 8; ++n) {
      const auto* block = ref.front();
      check(block, "missing resampled audio");
      const auto expected = start + n * blockTicks - (hz == rate ? 0 : (160000000ULL + hz / 2) / hz);
      check(block->time + 1 >= expected && block->time <= expected + 1, "resampled timestamp");
      if (n > 0) {
        for (unsigned i = 0; i < frames; ++i) {
          const double phase = radians * (double(i) / rate - (hz == rate ? 0. : 16. / hz));
          check(std::abs(block->samples[0][i] - .5 * std::sin(phase)) < .035, "left channel");
          check(std::abs(block->samples[1][i] - .25 * std::cos(phase)) < .018, "right channel");
        }
      }
      ref.pop();
    }
    check(!ref.front(), "extra resampled block");
    framer.idle();
    check(framer.packet(samples.data(), hz / 200, 0, start, true) && ref.pending() == 1,
          "short first packet after healthy idle");
  }

  for (const auto type : {Encoding::Pcm16, Encoding::Pcm24, Encoding::Pcm32}) {
    Reference ref;
    Framer framer(ref, {rate, 1, type});
    std::array<unsigned char, 4 * frames> packed{};
    const unsigned bytes = type == Encoding::Pcm16 ? 2 : type == Encoding::Pcm24 ? 3 : 4;
    packed[bytes-1] = 0x80;
    packed[2*bytes-1] = 0x40;
    check(framer.packet(packed.data(), frames, 0, start, false), "PCM packet");
    const auto* block = ref.front();
    check(block && block->samples[0][0] == -1.f && block->samples[0][1] == .5f &&
          block->samples[0] == block->samples[1], "PCM sign and scaling");
  }
  check(!Format{0, 1, Encoding::Float}.valid() && !Format{rate, 8, Encoding::Float}.valid(),
        "unsupported formats");
}

void recovery() {
  Reference reference;
  Framer framer(reference, {rate, 1, Encoding::Float});
  Processor processor(reference);
  Channel mic;
  auto available = [&](std::uint64_t time) {
    mic.fill(.1f);
    const bool ok = processor.process(mic.data(), frames, 1, time, time + blockTicks);
    if (!ok) check(mic == Channel{}, "unavailable AEC leaked input");
    return ok;
  };
  check(!available(start), "no reference");
  framer.idle();
  reference.poll(start + blockTicks, true);
  check(available(start) && mic != Channel{}, "healthy idle endpoint");
  // A partial first speaker packet after confirmed silence must not close
  // the voice gate. Its first sample is 5 ms into the completed block.
  Channel tone;
  tone.fill(.25f);
  check(framer.packet(tone.data(), frames / 2, 0, start + blockTicks, true), "resume playback");
  const auto* resumed = reference.front();
  check(resumed && resumed->time == start + blockTicks / 2, "idle prefix timestamp");
  for (unsigned i = 0; i < frames; ++i)
    check(resumed->samples[0][i] == (i < frames / 2 ? 0.f : .25f), "idle prefix samples");
  // The mic can run between publication in drain() and the subsequent
  // poll(false). A real block must take precedence over the old idle flag.
  check(processor.pauseCapture(start + blockTicks) && reference.pending() == 1, "preserve resumed audio while gated");
  check(available(start + blockTicks), "uninterrupted microphone on playback resume");
  reference.poll(start + 2 * blockTicks, false);
  check(framer.packet(nullptr, frames / 2, frames / 2, start + 3 * blockTicks / 2, false),
        "second half after idle");
  reference.poll(start + 3 * blockTicks, false);
  check(available(start + 2 * blockTicks), "resumed playback");
  check(!available(start + 12 * blockTicks), "missing capture");
  reference.poll(start + 13 * blockTicks, true);
  check(available(start + 12 * blockTicks), "recovered heartbeat");
  reference.invalidate();
  check(!available(start + 13 * blockTicks), "unplugged");
  check(framer.packet(nullptr, frames, 17, start, true), "silent packet");
  check(reference.front() && reference.front()->samples[0] == Channel{}, "silent flag");
  check(!framer.packet(nullptr, frames, 17 + frames + 1, start + blockTicks, false), "frame gap");
  check(!framer.packet(nullptr, frames, 17 + frames, start + 6 * blockTicks, false), "QPC gap");
  check(!framer.packet(nullptr, frames, 17 + frames, start + blockTicks, true), "discontinuity");
  processor.reset();
  check(!reference.front() && !available(start), "reset flush");
  check(framer.packet(nullptr, frames / 2, 0, start, true), "partial packet");
  processor.reset();
  check(framer.packet(nullptr, frames / 2, 0, start, true) && !reference.front(), "partial reset");
  framer.idle();
  reference.invalidate();
  check(framer.packet(nullptr, frames / 2, 0, start, true) && !reference.front(),
        "lost reference must not reuse idle silence");
  processor.reset();
  for (unsigned n = 0; n < 16; ++n)
    check(framer.packet(nullptr, frames, n * frames, start + n * blockTicks, false), "bounded queue");
  check(!framer.packet(nullptr, frames, frames * 16, start + 16 * blockTicks, false), "overrun");
  reference.poll(start + 16 * blockTicks, false);
  check(!available(start + 16 * blockTicks), "stale backlog");
  processor.reset();
  check(framer.packet(nullptr, frames, 0, start, true), "new device");
  reference.poll(start + blockTicks, false);
  check(available(start), "reconnected");

  for (bool silentPlayback : {true, false}) {
    processor.reset();
    for (unsigned i = 0; i < 50; ++i) {
      const auto clock = start + i * blockTicks;
      if (!silentPlayback) check(framer.packet(nullptr, frames, i * frames, clock, false), "continuous playout");
      reference.poll(clock + blockTicks, silentPlayback);
      check(processor.pauseCapture(clock + blockTicks), "speaker remains available between phrases");
      check(reference.pending() <= 3, "discard old speaker audio while microphone is gated");
    }
    check(available(start + 50 * blockTicks), "first word after digital silence");
    reference.invalidate();
    check(!processor.pauseCapture(start + 51 * blockTicks), "unplug during digital silence");
    check(!available(start + 51 * blockTicks), "no voice after unplug");
  }

  sounddeck::Echo stopped;
  stopped.stop();
  mic.fill(.3f);
  check(!stopped.process(mic.data(), frames, 1, start) && mic == Channel{}, "stopped");
}

void privacy() {
  Reference reference;
  Processor processor(reference);
  Framer framer(reference, {rate, 2, Encoding::Float});
  using Stereo = std::array<float, 2 * frames>;
  Stereo speaker{}, mic{};
  std::mt19937 rng(37);
  for (unsigned n = 0; n < 240; ++n) {
    const auto time = start + n * blockTicks;
    for (unsigned i = 0; i < frames; ++i) {
      speaker[2*i] = float(rng() / 4294967296.0 - .5);
      speaker[2*i+1] = float(rng() / 4294967296.0 - .5);
      mic[2*i] = n < 200 ? speaker[2*i] * .5f : 0;
      mic[2*i+1] = 0;
    }
    if (!n) {
      speaker[1] = mic[0] = std::numeric_limits<float>::infinity();
      speaker[2] = mic[2] = std::numeric_limits<float>::quiet_NaN();
      speaker[3] = mic[4] = -3;
    }
    check(framer.packet(speaker.data(), frames, n * frames, time, false), "stereo render");
    reference.poll(time + blockTicks, false);
    check(processor.process(mic.data(), frames, 2, time, time + blockTicks), "stereo capture");
    for (unsigned i = 0; i < frames; ++i) {
      check(std::isfinite(mic[2*i]) && std::abs(mic[2*i]) <= 1, "invalid output");
      check(mic[2*i+1] == 0.f, "silent channel leaked");
    }
    if (n >= 200) check(mic == Stereo{}, "render or filter tail on silent mic");
  }
}

// Distinct clock rates, a known physical delay and periodic late packets.
// AEC3 must receive each sample exactly once even when two packets arrive
// between consecutive mic callbacks or no new packet is available yet.
void independentClocks(int ppm) {
  Reference ref;
  Framer framer(ref, {rate, 1, Encoding::Float});
  Processor processor(ref);
  constexpr unsigned blocks = 3000;
  const double speed = 1. + ppm / 1000000.;
  std::vector<float> render((blocks + 10) * frames);
  std::mt19937 rng(2026);
  for (unsigned i = 1; i < render.size(); ++i)
    render[i] = .87f * render[i-1] + .12f * static_cast<float>(rng() / 4294967296.0 - .5);
  unsigned sent = 0;
  double in = 0, out = 0;
  for (unsigned n = 0; n < blocks; ++n) {
    const auto time = start + n * blockTicks;
    if (n % 17 != 15) {
      while (sent <= n * speed) {
        const auto stamp = start + static_cast<std::uint64_t>(sent * blockTicks / speed);
        check(framer.packet(&render[sent*frames], frames, sent*frames, stamp, false), "clock drift");
        ++sent;
      }
    }
    ref.poll(time + blockTicks, false);
    Channel mic{};
    for (unsigned i = 0; i < frames && n >= 6; ++i) {
      const double at = ((n - 6) * frames + i) * speed;
      const auto j = static_cast<unsigned>(at);
      mic[i] = .5f * (render[j] + (render[j+1] - render[j]) * (at-j));
      if (n > blocks / 2) in += square(mic[i]);
    }
    check(processor.process(mic.data(), frames, 1, time, time + blockTicks), "late packet");
    if (n > blocks / 2)
      for (float sample : mic) out += square(sample);
  }
  const auto reduction = 10 * std::log10(in / out);
  std::printf("Render clock %+d ppm, echo reduction %.2f dB\n", ppm, reduction);
  check(reduction > 6, "clock drift cancellation");
}

// Each speaker has a different signal and acoustic path. Halfway through a
// call the output gain drops, then a new device changes both delays.
void stereoRecovery() {
  Reference ref;
  Framer framer(ref, {rate, 2, Encoding::Float});
  Processor processor(ref);
  std::mt19937 rng(9821);
  constexpr unsigned phase = 600;
  std::vector<float> speaker(3 * phase * frames * 2);
  for (unsigned i = 2; i < speaker.size(); ++i)
    speaker[i] = .87f * speaker[i-2] + .12f * static_cast<float>(rng() / 4294967296.0 - .5);

  double before = 0, after = 0;
  unsigned firstGood = 0;
  for (unsigned n = 0; n < 3 * phase; ++n) {
    const auto time = start + n * blockTicks;
    const auto index = n * frames * 2;
    if (n == 2 * phase) ref.invalidate();
    const bool changed = n >= 2 * phase;
    const auto pos = (changed ? n - 2 * phase : n) * frames;
    check(framer.packet(&speaker[index], frames, pos, time, !pos), "stereo route change");
    ref.poll(time + blockTicks, false);
    Channel mic{};
    if (pos >= 9 * frames) {
      const float gain = n < phase ? .5f : .25f;
      for (unsigned i = 0; i < frames; ++i) {
        const auto j = index + i * 2;
        mic[i] = gain * (speaker[j - (changed ? 4 : 6) * 2 * frames] +
                       .64f * speaker[j - (changed ? 9 : 7) * 2 * frames + 1]);
        before += square(mic[i]);
      }
    }
    check(processor.process(mic.data(), frames, 1, time, time + blockTicks), "stereo path");
    for (float sample : mic) after += square(sample);
    if ((n + 1) % 50 == 0) {
      const auto reduction = 10 * std::log10(before / after);
      if (!firstGood && reduction > 10) firstGood = (n % phase + 1) * 10;
      if ((n + 1) % phase == 0) {
        std::printf("Stereo phase %u, first 10 dB window by %u ms, final %.2f dB\n",
                    n / phase, firstGood, reduction);
        check(firstGood && reduction > 8, "stereo echo recovery");
        firstGood = 0;
      }
      before = after = 0;
    }
  }
}

// A mic plus an unused Aux jack is still a stereo device. The monitor plays
// the processed mic into the speaker reference. With headphones it must not
// erase speech. With speakers the same signal also arrives at the physical
// mic, where we still need to suppress reflections during speech pauses.
void monitoring(float roomGain) {
  Reference reference;
  Framer framer(reference, {rate, 1, Encoding::Float});
  Processor processor(reference);
  constexpr unsigned blocks = 600;
  std::vector<float> post(blocks * frames), playback(post.size());
  std::mt19937 rng(392);
  auto noise = [&] { return static_cast<float>(rng() / 4294967296.0 - .5); };
  double input = 0, output = 0, bleed = 0, residual = 0;
  float speech = 0;
  for (unsigned n = 0; n < blocks; ++n) {
    const auto time = start + n * blockTicks;
    const auto offset = n * frames;
    const auto phase = n % 60;
    const bool active = phase < 35;
    const bool pause = phase >= 38 && phase < 47;
    Channel render{};
    float mic[frames * 2];
    for (unsigned i = 0; i < frames; ++i) {
      const auto j = offset + i;
      render[i] = j >= 4800 ? .75f * post[j - 4800] : 0;
      playback[j] = .4f * render[i] + (j ? .6f * playback[j - 1] : 0);
      speech = .91f * speech + .1f * noise();
      float sample = active ? speech : .0001f * noise();
      if (j >= 4677)
        sample += roomGain * (playback[j-1137] + .68f * playback[j-1297] - .54f * playback[j-1362]
                              + .57f * playback[j-1502] - .4f * playback[j-1719] + .32f * playback[j-1936]
                              + .33f * playback[j-2380] - .23f * playback[j-2914]
                              + .21f * playback[j-3607] - .13f * playback[j-4677]);
      mic[i*2] = sample;
      // A mono input arrives at the host duplicated. Check both layouts.
      mic[i*2+1] = roomGain > .5f ? sample : .00002f * noise();
      if (n >= blocks / 2) {
        if (active && phase > 1) input += square(sample);
        if (pause) bleed += square(sample);
      }
    }
    check(framer.packet(render.data(), frames, offset, time, false), "monitor packet");
    reference.poll(time + blockTicks, false);
    check(processor.process(mic, frames, 2, time, time + blockTicks), "monitor processing");
    for (unsigned i = 0; i < frames; ++i) {
      const auto sample = mic[i*2];
      post[offset+i] = sample;
      if (n >= blocks / 2) {
        if (active && phase > 1) output += square(sample);
        if (pause) residual += square(sample);
      }
    }
  }
  const double level = 10 * std::log10(output / input);
  std::printf("Monitor, room gain %.2f, voice level %+.2f dB\n", roomGain, level);
  check(level > (roomGain ? -6 : -2) && level < 3, "lost speech or unstable monitor");
  if (roomGain) {
    const double echo = 10 * std::log10(bleed / residual);
    std::printf("Speaker echo reduction during pauses %.2f dB\n", echo);
    check(echo > 10, "monitor echo during speech pauses");
  }
}

// Repeat the original filtered-noise feasibility test with real packet
// assembly and processing. A silent reference controls for broadband gain.
void cancellation(bool matched) {
  Reference reference;
  Processor processor(reference);
  Framer framer(reference, {rate, 1, Encoding::Float});
  std::vector<float> speaker(rate * 16), mic(speaker.size()), local(speaker.size());
  std::mt19937 rng(2026);
  auto noise = [&] { return static_cast<float>(rng() / 4294967296.0 - .5); };
  for (unsigned i = 1; i < mic.size(); ++i) {
    speaker[i] = .87f * speaker[i-1] + .12f * noise();
    if (i >= rate * 12) local[i] = .84f * local[i-1] + .16f * noise();
    mic[i] = local[i];
    if (i >= 2880) mic[i] += .52f * speaker[i-2880];
    if (i >= 3360) mic[i] += .13f * speaker[i-3360];
  }
  double before = 0, after = 0;
  for (unsigned i = 0; i < mic.size(); i += frames) {
    const auto time = start + i / frames * blockTicks;
    check(framer.packet(matched ? &speaker[i] : nullptr, frames, i, time, i == 0), "render");
    reference.poll(time + blockTicks, false);
    if (i >= 6 * rate && i < 12 * rate)
      for (unsigned j = i; j < i + frames; ++j) before += square(mic[j]);
    check(processor.process(&mic[i], frames, 1, time, time + blockTicks), "AEC available");
    if (i >= 6 * rate && i < 12 * rate)
      for (unsigned j = i; j < i + frames; ++j) after += square(mic[j]);
  }
  const double reduction = 10 * std::log10(before / after);
  double best = 0;
  for (unsigned lag = 0; lag <= frames * 2; ++lag) {
    double x = 0, y = 0, xy = 0;
    for (unsigned i = 13 * rate; i < 15 * rate; ++i) {
      const double original = local[i], captured = mic[i+lag];
      x += square(original);
      y += square(captured);
      xy += original * captured;
    }
    best = std::max(best, xy / std::sqrt(x*y));
  }
  std::printf("%s reference, echo reduction %.2f dB, overlapping local correlation %.3f\n",
              matched ? "Matching" : "Silent", reduction, best);
  check(matched ? reduction > 10 : reduction < 3, "echo reduction");
  check(best > .5, "overlapping local audio lost");
}

}  // namespace

int main() {
  formats();
  recovery();
  privacy();
  cancellation(false);
  cancellation(true);
  independentClocks(-200);
  independentClocks(200);
  stereoRecovery();
  monitoring(0);
  monitoring(.35f);
  monitoring(.75f);
}
