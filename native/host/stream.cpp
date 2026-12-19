#include "capture.h"
#include "../aec/echo.h"

#include <avrt.h>
#include <mmsystem.h>
#include <cstring>
#include <memory>

namespace sounddeck {
namespace {
std::uint64_t wallTimeMs() {
  FILETIME time{};
  GetSystemTimePreciseAsFileTime(&time);
  const auto ticks = (std::uint64_t(time.dwHighDateTime) << 32) | time.dwLowDateTime;
  return (ticks - 116444736000000000ULL) / 10000;
}

class Stream {
  const std::wstring mic;
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE), out = GetStdHandle(STD_OUTPUT_HANDLE);
  Transport transport;
  AudioBridge bridge;
  CaptureWatch watch;
  Echo echo;
  std::wstring reference;
  std::array<float, maxFrames * 2> samples{};
  std::array<unsigned char, sizeof(wire::Mix)> bytes{};
  std::uint32_t revision = 0;
  unsigned flags = 0, lastState = 0, lastIssue = 0;
  TransportStats previous{};
  ULONGLONG nextCheck = 0, nextIdle = 0;
  bool late = false;
  DWORD buffered = 0;
  ULONGLONG nextReport = 0, nextOpen = 0, expectSince = 0, nextEcho = 0, lastBlock = 0;
  bool restored = false;
  bool alive = true, opened = false, capturing = false, micMuted = true, echoRunning = false, cancelling = false;

  template <typename T> void send(const T& value) {
    DWORD written = 0;
    if (!WriteFile(out, &value, sizeof(value), &written, nullptr) || written != sizeof(value)) alive = false;
  }
  void stopEcho() {
    if (echoRunning) echo.stop();
    echoRunning = cancelling = false;
    nextEcho = nextIdle = 0;
  }
  void echoReady(bool ready) {
    if (cancelling == ready) return;
    bridge.retireVoice(false);
    cancelling = ready;
    setGates();
  }
  void resetAudio() {
    bridge.reset();
    samples.fill(0);
    stopEcho();
  }
  void setGates() {
    if (!opened) return;
    transport.setSends((flags & wire::voice) && capturing && (!(flags & wire::echo) || cancelling),
                       (flags & wire::clips) != 0);
  }
  void apply(const wire::Config& config) {
    if (config.header.generation > 31 || config.header.sequence || !config.header.revision ||
        config.referenceId[sizeof(config.referenceId)-1]) { alive = false; return; }
    const std::string ref(config.referenceId);
    const std::wstring refId(ref.begin(), ref.end());
    if (!refId.empty() && !endpointId(refId, eRender)) { alive = false; return; }
    const auto next = config.header.generation;
    // Only the changed lane crosses a gate. Switching tabs, opening a
    // recorder or muting clips must not interrupt a live microphone.
    const auto changed = next ^ flags;
    const bool resetVoice = (changed & (wire::echo | wire::capture)) ||
                            ((next & wire::echo) && refId != reference);
    if (changed & wire::clips) bridge.retireClips();
    if (resetVoice || (changed & wire::voice)) bridge.retireVoice(resetVoice);
    if (resetVoice) {
      // Even turning echo off while sending voice needs a new voice epoch.
      if (opened) transport.setSends(false, (next & wire::clips) != 0);
      stopEcho();
    }
    if (opened && !(next & wire::capture)) transport.setCapture(false);
    if (!(next & wire::capture)) capturing = false;
    reference = refId;
    flags = next;
    revision = config.header.revision;
    watch.set(flags);
    nextReport = 0;
    nextCheck = 0;
    late = false;
    setGates();
  }

  // Peek and consume partial messages. Small pipe buffers must never force
  // a read of a whole 7696-byte response while the writer is waiting for us.
  void commands() {
    for (int i = 0; i < 64 && alive; ++i) {
      DWORD available = 0;
      if (!PeekNamedPipe(in, nullptr, 0, nullptr, &available, nullptr)) { alive = false; return; }
      if (!available) return;
      wire::Header header{};
      DWORD size = sizeof(header);
      if (buffered >= size) {
        std::memcpy(&header, bytes.data(), sizeof(header));
        size = header.kind == wire::configure ? sizeof(wire::Config) : sizeof(wire::Mix);
      }
      DWORD read = 0;
      if (!ReadFile(in, bytes.data() + buffered, std::min(size - buffered, available), &read, nullptr)
          || !read) { alive = false; return; }
      buffered += read;
      if (buffered < size) continue;
      if (size == sizeof(header)) {
        std::memcpy(&header, bytes.data(), sizeof(header));
        if (header.kind == wire::restore && header.revision == revision && revision) {
          restored = transport.close();
          opened = false;
          alive = false;
          return;
        }
        if (header.kind != wire::configure && header.kind != wire::mix) { alive = false; return; }
        continue;
      }
      buffered = 0;
      if (header.kind == wire::configure) {
        wire::Config config{};
        std::memcpy(&config, bytes.data(), sizeof(config));
        apply(config);
      } else if (header.revision == revision && opened) {
        wire::Mix mix{};
        std::memcpy(&mix, bytes.data(), sizeof(mix));
        bridge.reply(header.generation, header.sequence, mix.voice.data(), mix.clips.data(),
          [&](const CaptureBlock& block, const float* voice, const float* clips) {
            transport.write(block, voice, clips);
          });
      }
    }
  }

  void pump(ULONGLONG now, unsigned device) {
    if (!opened && now >= nextOpen) {
      opened = transport.open(mic);
      nextOpen = now + 1000;
      if (opened) {
        micMuted = true;
        capturing = false;
        setGates();
      }
    }
    if (!opened) return;
    const bool silence = !(device & CaptureWatch::available) || (device & CaptureWatch::silent);
    const bool enabled = !silence && (device & CaptureWatch::opened) && (flags & wire::capture);
    if (micMuted != silence || capturing != enabled) {
      if (micMuted != silence) resetAudio();
      else {
        bridge.retireVoice(true);
        stopEcho();
      }
      micMuted = silence;
      capturing = enabled;
      transport.setMicMuted(micMuted);
      transport.setCapture(capturing);
      setGates();
    }
    // Keep the speaker reference current through digital mic silence.
    // The APO still silences both sends and emits no raw speech in this case.
    if (capturing && (flags & wire::echo) && transport.connected()) {
      if (!echoRunning && now >= nextEcho) {
        echoRunning = echo.start(reference);
        nextEcho = now + 1000;
      }
      // A long callback or a late poll can leave continuous speech queued.
      // Only discard the adaptive filter when the APO actually stopped
      // publishing. The bridge also resets it on a new capture generation.
      if (echoRunning && now - lastBlock > 30 && now >= nextIdle && transport.capturePaused()) {
        echoReady(echo.pauseCapture());
        nextIdle = now + 10;
      }
    }
    CaptureBlock block;
    for (int i = 0; alive && i < 32 && transport.read(samples.data(), maxFrames, block); ++i) {
      lastBlock = now;
      // A listener can keep Windows pulling even with both sends off.
      // Acknowledge silence locally instead of waking Electron 100 times a
      // second. Monitoring, metering and recording still require capture.
      if (!capturing && !(flags & wire::clips)) {
        transport.write(block, nullptr, nullptr);
        continue;
      }
      if (!capturing) samples.fill(0);
      bridge.submit(block, samples.data(), [&] {
        if (echoRunning) echo.pauseCapture();
      }, [&](unsigned epoch, unsigned seq, std::uint64_t timestamp, AudioLane& pcm) {
        if (capturing && (flags & wire::echo)) {
          const bool ok = echoRunning && echo.process(pcm.data(), packetFrames, 2, timestamp);
          echoReady(ok);
          if (!ok) pcm.fill(0);
        }
        if (!capturing) pcm.fill(0);
        send(wire::Input{{wire::input, revision, epoch, seq}, pcm, wallTimeMs()});
      });
    }
    if (echoRunning && now - lastBlock > 250 && !transport.connected()) {
      stopEcho();
      setGates();
    }
  }

  void report(ULONGLONG now, unsigned device) {
    const bool listening = device & CaptureWatch::outside;
    const bool expected = listening || (flags & wire::lease);
    const bool connected = opened && transport.connected();
    // Starting or stopping a recording client can rebuild the Windows
    // graph even when a local lease is open. Don't report retired packets
    // from that transition as ongoing dropouts in the new session.
    if (!connected || listening != bool(lastState & wire::listening)) {
      nextCheck = 0;
      late = false;
    } else if (now >= nextCheck) {
      const auto counters = transport.stats();
      // Give the renderer its first second for graph startup. Expose ongoing
      // missed deadlines even if the host and APO themselves are healthy.
      const auto delivered = counters.delivered - previous.delivered;
      const auto missed = counters.missed - previous.missed;
      late = nextCheck && counters.missed >= previous.missed && counters.delivered >= previous.delivered &&
             missed >= 3 && missed > delivered / 50;
      previous = counters;
      nextCheck = now + 1000;
    }
    if (!expected || connected) expectSince = 0;
    else if (!expectSince) expectSince = now;
    unsigned state = connected ? wire::active : wire::waiting;
    unsigned issue = wire::none;
    if (!opened || transport.captureDenied() || (device & CaptureWatch::denied)) {
      state = wire::unavailable;
      issue = wire::authorization;
    } else if (!(device & CaptureWatch::available)) {
      state = wire::reconnecting;
      issue = wire::endpoint;
    } else if (expectSince && now - expectSince > 1000) {
      state = wire::unavailable;
      issue = wire::effect;
    } else if (micMuted) issue = wire::muted;
    if (listening) state |= wire::listening;
    if (capturing && (flags & wire::echo) && connected) {
      state |= cancelling ? wire::echoActive : wire::echoUnavailable;
      if (!cancelling && !issue) issue = wire::reference;
    }
    if (!issue && late && (flags & (wire::voice | wire::clips))) issue = wire::late;
    if (state != lastState || issue != lastIssue || now >= nextReport) {
      send(wire::Header{wire::status, revision, state, issue});
      lastState = state;
      lastIssue = issue;
      nextReport = now + 500;
    }
  }
 public:
  explicit Stream(const std::wstring& id) : mic(id), watch(id) {}
  int run() {
    if (GetFileType(in) != FILE_TYPE_PIPE || GetFileType(out) != FILE_TYPE_PIPE) return 1;
    // The desktop app gets WM_ENDSESSION at the default shutdown level.
    // Keep its host alive long enough to receive an explicit idle restore.
    // If Windows ends us earlier, ordinary pipe loss still leaves silence.
    SetProcessShutdownParameters(0x180, 0);
    DWORD index = 0;
    const auto mmcss = AvSetMmThreadCharacteristicsW(L"Audio", &index);
    const bool timer = timeBeginPeriod(1) == TIMERR_NOERROR;
    while (alive) {
      commands();
      if (!alive) break;
      if (revision) {
        const auto now = GetTickCount64();
        const auto device = watch.get();
        pump(now, device);
        if (alive) report(now, device);
      }
      Sleep(opened && transport.connected() ? 1 : 3);
    }
    // Pipe loss, including a renderer crash, never restores the unfiltered mic.
    if (opened) transport.abandon();
    resetAudio();
    if (timer) timeEndPeriod(1);
    if (mmcss) AvRevertMmThreadCharacteristics(mmcss);
    // A zero exit is the desktop's acknowledgement of a successful restore.
    return restored ? 0 : 1;
  }
};
} // namespace
int stream(const std::wstring& mic) {
  return std::make_unique<Stream>(mic)->run();
}
} // namespace sounddeck
