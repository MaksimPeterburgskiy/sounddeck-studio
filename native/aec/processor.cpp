#include "processor.h"
#include "monitor.h"

#include <algorithm>
#include <cmath>

#include "api/audio/audio_processing.h"
#include "modules/audio_processing/aec3/echo_canceller3.h"
#include "rtc_base/zero_memory.h"
#include "system_wrappers/include/field_trial.h"

namespace sounddeck::aec {
namespace {

using APM = webrtc::AudioProcessing;
// This host has its own statically linked APM. Set its process-wide option
// once, before constructing any streams. The HMM uses filter convergence
// to recognize headphones and re-engages when an acoustic path appears.
struct EchoOptions {
  EchoOptions() {
    webrtc::field_trial::InitFieldTrialsFromString("WebRTC-Aec3TransparentModeHmm/Enabled/");
  }
};
const EchoOptions echoOptions;
const webrtc::StreamConfig render(rate, 2);
const webrtc::StreamConfig monoCapture(rate, 1);
constexpr Block silence{};

struct VoiceEchoFactory final : webrtc::EchoControlFactory {
  std::unique_ptr<webrtc::EchoControl> Create(int hz, int renderChannels, int captureChannels) override {
    webrtc::EchoCanceller3Config mono;
    auto stereo = webrtc::EchoCanceller3::CreateDefaultMultichannelConfig();
    // While local speech dominates, let suppressed bands recover in about
    // 24 ms from the default power floor. Keep the normal echo settings.
    for (auto* config : {&mono, &stereo})
      config->suppressor.nearend_tuning.max_inc_factor = 8.f;
    return std::make_unique<webrtc::EchoCanceller3>(mono, stereo, hz, renderChannels, captureChannels);
  }
};

rtc::scoped_refptr<APM> createProcessor() {
  APM::Config cfg;
  cfg.echo_canceller.enabled = true;
  cfg.echo_canceller.mobile_mode = false;  // AEC3
  cfg.noise_suppression.enabled = false;
  cfg.gain_controller1.enabled = false;
  cfg.gain_controller2.enabled = false;
  cfg.pipeline.multi_channel_render = true;

  auto apm = webrtc::AudioProcessingBuilder()
                 .SetConfig(cfg)
                 .SetEchoControlFactory(std::make_unique<VoiceEchoFactory>())
                 .Create();
  webrtc::ProcessingConfig streams;
  streams.input_stream() = streams.output_stream() = monoCapture;
  streams.reverse_input_stream() = streams.reverse_output_stream() = render;
  if (!apm || apm->Initialize(streams) != APM::kNoError) return nullptr;
  return apm;
}

}  // namespace

struct Processor::State {
  const std::uint64_t generation;
  const unsigned channels;
  // AEC3 shares the minimum suppression gain across a capture stream.
  // A quiet Aux input must not gate speech on the other microphone.
  // Each input still needs the complete stereo loudspeaker reference.
  rtc::scoped_refptr<APM> apm[2];
  MonitorDetector monitor;
  std::uint64_t lastMic = 0, lastRender = 0;
  Channel scratch[2]{};

  State(std::uint64_t gen, unsigned count) : generation(gen), channels(count) {
    for (unsigned ch = 0; ch < channels; ++ch) apm[ch] = createProcessor();
  }
  ~State() { rtc::ExplicitZeroMemory(scratch, sizeof(scratch)); }

  bool reverse(const Block& block) {
    // Preserve the render clock and always process the capture through AEC3.
    const auto& analysis = monitor.isMonitor(block) ? silence : block;
    const float* src[] = {analysis.samples[0].data(), analysis.samples[1].data()};
    float* dest[] = {scratch[0].data(), scratch[1].data()};
    for (unsigned ch = 0; ch < channels; ++ch)
      if (apm[ch]->ProcessReverseStream(src, render, render, dest) != APM::kNoError) return false;
    return true;
  }

  bool run(Reference& reference, bool idle, float* mic, std::uint64_t time) {
    for (unsigned ch = 0; ch < channels; ++ch)
      if (!apm[ch]) return false;
    // WASAPI and the mic have independent clocks. Deliver each 10 ms of
    // playout once, letting AEC3's render buffer handle occasional zero or
    // two-block bursts. Timestamps bound the backlog and expose clock jumps.
    // Take one snapshot so a fast producer cannot extend this call.
    bool received = false;
    for (unsigned left = reference.pending(); left; --left) {
      const auto* block = reference.front();
      if (block->generation == generation) {
        if (block->time > time + 100 * ticksPerMs || time > block->time + 100 * ticksPerMs ||
            (lastRender && block->time <= lastRender) || !reverse(*block))
          return false;
        lastRender = block->time;
        received = true;
      }
      reference.pop();
    }
    // The first resumed block can arrive before the loopback thread has
    // cleared idle. Never advance the render clock twice on that edge.
    if (idle && !received) {
      if (!reverse(silence)) return false;
      lastRender = 0;
    } else if (!lastRender || time > lastRender + 50 * ticksPerMs) {
      return false;
    }

    // APM specifies (t_render - t_analyze) + (t_process - t_capture).
    // We analyze immediately before processing, so the two "now" terms
    // cancel. AEC3 estimates propagation through the room independently.
    const auto ahead = lastRender > time ? lastRender - time : 0;
    const int delay = static_cast<int>((ahead + ticksPerMs / 2) / ticksPerMs);
    lastMic = time;

    bool active[2]{};
    for (unsigned i = 0; i < frames; ++i) {
      for (unsigned ch = 0; ch < channels; ++ch) {
        const float sample = mic[i * channels + ch];
        const float safe = std::isfinite(sample) ? std::clamp(sample, -1.f, 1.f) : 0;
        scratch[ch][i] = safe;
        active[ch] |= safe != 0;
      }
    }
    monitor.observeMic(scratch, channels);
    for (unsigned ch = 0; ch < channels; ++ch) {
      float* data[] = {scratch[ch].data()};
      if (apm[ch]->set_stream_delay_ms(delay) != APM::kNoError ||
          apm[ch]->ProcessStream(data, monoCapture, monoCapture, data) != APM::kNoError) return false;
    }
    for (unsigned i = 0; i < frames; ++i) {
      for (unsigned ch = 0; ch < channels; ++ch) {
        const auto sample = scratch[ch][i];
        if (!std::isfinite(sample)) return false;
        // A muted channel must not emit comfort noise or an adaptive filter tail.
        mic[i * channels + ch] = active[ch] ? std::clamp(sample, -1.f, 1.f) : 0;
      }
    }
    monitor.observeOutput(mic, channels);
    return true;
  }
};

Processor::Processor(Reference& reference) : reference_(reference) {}
Processor::~Processor() = default;

void Processor::reset() {
  reference_.invalidate();
  reference_.flush();
  state_.reset();
}

bool Processor::pauseCapture(std::uint64_t now) {
  // A digital mic gate can suppress callbacks indefinitely while Windows
  // and the speaker clock are healthy. Forget old speech, retain only the
  // latest reference frames and keep consuming so the ring cannot overrun.
  state_.reset();
  const bool healthy = reference_.healthy(now);
  const bool idle = reference_.idle();
  const auto generation = reference_.generation();
  for (unsigned left = reference_.pending(); left; --left) {
    const auto* block = reference_.front();
    if (healthy && left <= 3 && block->generation == generation &&
        block->time + 50 * ticksPerMs >= now && block->time <= now + blockTicks) break;
    reference_.pop();
  }
  return healthy && (idle || reference_.pending());
}

bool Processor::process(float* mic, unsigned count, unsigned channels,
                        std::uint64_t time, std::uint64_t now) {
  if (!mic || channels < 1 || channels > 2 || count != frames) {
    if (mic && count <= 4096 && channels <= 8) std::fill_n(mic, count * channels, 0.f);
    reset();
    return false;
  }
  const auto generation = reference_.generation();
  const bool idle = reference_.idle();
  if (state_ && state_->generation != generation) state_.reset();
  const bool gap = state_ && (time <= state_->lastMic || time > state_->lastMic + 3 * blockTicks ||
                              state_->channels != channels);
  if (gap || !time || time > now + 2 * blockTicks || now > time + 120 * ticksPerMs) {
    // Discard a partial render packet as well as complete queued blocks.
    reset();
  } else if (!reference_.healthy(now)) {
    if (state_) reset();
    else reference_.flush();
  } else if (idle || reference_.pending() || (state_ && state_->lastRender)) {
    if (!state_) state_ = std::make_unique<State>(generation, channels);
    if (state_->run(reference_, idle, mic, time) && reference_.generation() == generation)
      return true;
    reset();
  }
  // On startup or after a reset, a short packet may still be in the framer.
  // Silence this mic block without discarding that partial packet.
  std::fill_n(mic, frames * channels, 0.f);
  return false;
}

}  // namespace sounddeck::aec
