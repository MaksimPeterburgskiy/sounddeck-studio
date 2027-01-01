import type { ControlPlaybackVoice } from "./controlProtocol";
import type { AudioSettings, OutputTarget, SoundEffects, SoundSlot } from "../types";
import { isSoundDeckInput, makeMicrophoneConstraints, normalizeSelectableDeviceId } from "./devices";
import { HotkeyPreloader } from "./hotkeyPreloader";
import { DecodedAudioCache } from "./decodedAudioCache";
import { ClipStream, ClipStreamNode, ClipStreams } from "./clipStream";
import { normalizeSoundEffects } from "./model";
import { isMicrophonePermissionError } from "./devices";
import { MicChain, analyserPeakDb, type MicMeterReading } from "./micChain";
import { activeMicChainCount } from "./micFilters";
import { DirectMicBridge, directMicConfig } from "./directMic";
import { analyzePcmWav } from "./pcmWav";
import { isCableCapture, isDirectMic, type CableOutputConflict } from "./windowsAudio";
import { makeWaveform } from "./waveform";

// The conflict comes from the current Windows scan and is never saved.
type EngineSettings = AudioSettings & {
  cableConflict?: CableOutputConflict;
  linux?: { token?: string; input: string; output: string; defaultInput?: string; defaultOutput?: string };
};

function needsSilentMicSink(settings: EngineSettings) {
  return Boolean(settings.linux) || isDirectMic(settings) || settings.cableConflict?.isDefault === true;
}

interface ReverbTap {
  destination: GainNode;
  trimStart: number;
  duration: number;
  rate: number;
  volume: number;
  fadeInSec: number;
}

interface ReverbBus {
  tap: ReverbTap;
  input: AudioBufferSourceNode;
  startTime: number;
  decaySec: number;
  convolver: ConvolverNode;
  gain: GainNode;
  users: Set<ActiveEffectChain>;
  balanceTimer?: ReturnType<typeof setTimeout>;
}
type ClipSource = AudioBufferSourceNode | ClipStreamNode;

interface ActiveEffectChain {
  source: ClipSource;
  baseRate: number;
  output: GainNode;
  tap?: ReverbTap;
  fadeEndsAt?: number;
  eq?: [BiquadFilterNode, BiquadFilterNode, BiquadFilterNode];
  eqFadeEndsAt?: number;
  compressor?: DynamicsCompressorNode;
  limiter?: DynamicsCompressorNode;
  reverb?: {
    convolver: ConvolverNode;
    bus?: ReverbBus;
    needsPrivateInput?: boolean;
    wet: GainNode;
    dry: GainNode;
    decaySec: number;
    mix: number;
    fadeEndsAt?: number;
  };
  nodes?: AudioNode[];
  bypassTimer?: ReturnType<typeof setTimeout>;
}

interface ActiveVoice {
  id: string;
  soundId: string;
  sources: ClipSource[];
  stream?: ClipStream;
  gains: GainNode[];
  effects: ActiveEffectChain[];
  startedAt: number;
  epochStartedAt: number;
  fadeOutMs: number;
  trimStart: number;
  clipDuration: number;
  baseRate: number;
  rate: number;
  positionOffset: number;
  loop: boolean;
  cleanupHandle?: number;
  releaseFadeEndsAt?: number;
  cleanedUp?: boolean;
}

interface PreviewVoice {
  sources: ClipSource[];
  stream?: ClipStream;
  gains: GainNode[];
  effects: ActiveEffectChain[];
  soundId: string;
  trimStart: number;
  trimEnd: number;
  baseRate: number;
  rate: number;
  baseOffset: number;
  startedAt: number;
  cleanupHandle?: number;
  cleanedUp?: boolean;
}

interface MicRoute {
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  context: AudioContext;
  /** Unprocessed mic for hold-to-bypass, added to the monitor route the first time it's used. */
  raw?: { source: MediaStreamAudioSourceNode; gain: GainNode };
}

type EngineStatus = "idle" | "playing";

export interface MicrophoneProcessingStatus {
  echoCancellation: "disabled" | "active" | "unavailable" | "paused";
  noiseSuppression: "disabled" | "standby" | "loading" | "active" | "unavailable";
  /** "disabled" when no filter in the chain is switched on. */
  filterChain: "disabled" | "standby" | "loading" | "active" | "unavailable";
  /** Delay the enabled filters add, in milliseconds. */
  latencyMs: number;
}

export interface ProcessedMicLease {
  stream: MediaStream;
  release: () => void;
}

export interface DeviceRouteStatus {
  state: "closed" | "selected" | "fallback" | "unavailable";
  requestedDeviceId: string;
  activeDeviceId: string;
}

export interface AudioDeviceStatus {
  microphone: DeviceRouteStatus & { cableLoopback?: boolean; permissionDenied?: boolean };
  monitor: DeviceRouteStatus & { cableConflict?: boolean };
  virtualOutput: { deviceId: string; state: "connecting" | "selected" | "unavailable" } | null;
}

export const disabledMicrophoneProcessingStatus: MicrophoneProcessingStatus = {
  echoCancellation: "disabled",
  noiseSuppression: "disabled",
  filterChain: "disabled",
  latencyMs: 0
};

const IMPORT_CONCURRENCY = 6;
const WAV_IMPORT_CACHE_BYTES = 192 * 1024 * 1024;
const BULK_IMPORT_CACHE_BYTES = 32 * 1024 * 1024;
const METER_INTERVAL_MS = 33;
const OUTPUT_TIMEOUT_MS = 250;
const EFFECT_BYPASS_MS = 200;
// Two private taps followed by bounded groups, per output and decay.
// The first three taps therefore have independent tails without moving a live voice.
const PRIVATE_REVERB_TAPS = 2;
// Bound the work to rebalance a group when one copy changes volume.
const MAX_REVERB_SENDS = 16;

function hasPlainInput(effects: SoundEffects) {
  return !effects.eq.enabled && !effects.compressor.enabled && !effects.limiter.enabled && !effects.pitchEnabled;
}

// Reserve the same render quantum for private and shared taps. Delaying
// only the shared copies makes their dry signal comb-filter the others.
function reverbStartTime(context: BaseAudioContext) {
  return context.currentTime + (context.state === "running" ? 128 / context.sampleRate : 0);
}

/**
 * Clips at least this long play while they decode. Shorter ones decode completely first, which
 * takes under half a second and makes every later play instant.
 */
const STREAM_FROM_SEC = 120;

export class AudioEngine {
  private monitorContext: AudioContext;
  private virtualContext: AudioContext;
  private decodeContext: OfflineAudioContext;
  private activeImports = 0;
  private waitingImports: (() => void)[] = [];
  private outputUsers = new Map<AudioContext, number>();
  private interruptedOutputs = new Set<AudioContext>();
  private outputDrains = new Map<AudioContext, ReturnType<typeof setTimeout>>();
  private monitorBus: GainNode;
  private previewBus: GainNode;
  private isolatedTaps = new Set<ActiveEffectChain>();
  private joinableReverbs = new Set<ReverbBus>();
  private virtualBus: GainNode;
  private linuxBus?: GainNode;
  private linuxTap?: AudioWorkletNode;
  private linuxModule?: Promise<void>;
  private direct?: DirectMicBridge;
  private directClipsRunning = false;
  private disarming?: "required" | Promise<void>;
  // Keyed by media path (not sound id) so a late decode of an old path can't overwrite
  // the buffer for a path the slot has since been re-pointed at (e.g. after a permanent cut).
  private cache = new DecodedAudioCache(async (mediaPath, beforeDecode) => {
    const data = await window.sounddeck.readMedia(mediaPath, !!beforeDecode);
    const skipped = typeof data === "string";
    beforeDecode?.(skipped ? data : undefined);
    // A press that joined a suppressed idle read still needs the audio.
    return this.decodeContext.decodeAudioData(skipped ? await window.sounddeck.readMedia(mediaPath) : data);
  });
  private hotkeyPreloader: HotkeyPreloader;
  private streams = new ClipStreams();
  private streamFiles = new Map<string, { readers: number; pendingDelete: boolean }>();
  /** Media paths that failed to stream, so they decode completely instead. */
  private unstreamable = new Set<string>();
  /** Bars of streamed clips, so opening the editor again doesn't decode them again. */
  private waveforms = new Map<string, number[]>();
  private active = new Map<string, ActiveVoice[]>();
  private tails = new Map<string, ActiveVoice[]>();
  private previewVoice: PreviewVoice | null = null;
  private pendingPreview: SoundSlot | null = null;
  private previewOffset = 0;
  private previewGeneration = 0;
  private micStream?: MediaStream;
  private micNodes: MicRoute[] = [];
  private micRoutedStream?: MediaStream;
  private micChain?: MicChain;
  private micChainCreating?: Promise<void>;
  private micChainFailed = false;
  private cableFilterTimers = false;
  private recorderLeases = 0;
  private cableCaptureDemand: boolean | null = null;
  private monitorBypass = false;
  private playbackSubscribers = new Set<() => void>();
  private meterSubscribers = new Set<(reading: MicMeterReading | null) => void>();
  private meterTimer?: ReturnType<typeof setInterval>;
  private meterFallback?: { analyser: AnalyserNode; route: MicRoute; buffer: Float32Array<ArrayBuffer> };
  private micConfigureGeneration = 0;
  private pendingMicConfiguration?: Promise<void>;
  private configureGeneration = 0;
  private micAppliedSettings?: EngineSettings;
  private micAppliedVirtualSinkId = "";
  private micAppliedVirtualSinkReady = false;
  private disposed = false;
  private settings: EngineSettings;
  // A new monitor context uses the system default until a sink switch is attempted.
  private monitorSinkReady = true;
  private virtualSinkId = "";
  private pairedCableOutput = "";
  private statusCallback: (status: EngineStatus, activeSoundIds: string[], playback: ControlPlaybackVoice[]) => void;
  private processingStatusCallback: (status: MicrophoneProcessingStatus) => void;
  private processingStatus: MicrophoneProcessingStatus = disabledMicrophoneProcessingStatus;
  private deviceStatusCallback: (status: AudioDeviceStatus) => void;
  private deviceStatus: AudioDeviceStatus;

  constructor(
    settings: EngineSettings,
    statusCallback: (status: EngineStatus, activeSoundIds: string[], playback: ControlPlaybackVoice[]) => void,
    processingStatusCallback: (status: MicrophoneProcessingStatus) => void = () => undefined,
    deviceStatusCallback: (status: AudioDeviceStatus) => void = () => undefined
  ) {
    this.settings = settings;
    this.statusCallback = statusCallback;
    this.processingStatusCallback = processingStatusCallback;
    this.deviceStatusCallback = deviceStatusCallback;
    this.deviceStatus = {
      virtualOutput: null,
      microphone: {
        state: "closed",
        requestedDeviceId: this.microphoneId(),
        activeDeviceId: ""
      },
      monitor: {
        state: "selected",
        requestedDeviceId: normalizeSelectableDeviceId(settings.monitorDeviceId),
        activeDeviceId: ""
      }
    };
    // Chromium can hold the default speaker for seconds even if the context
    // is suspended immediately. Start off that speaker when it blocks the cable.
    const silent = { sinkId: { type: "none" } };
    this.monitorContext = new AudioContext({
      latencyHint: "interactive",
      ...(settings.linux || settings.cableConflict?.isDefault ? silent : {})
    });
    const direct = isDirectMic(settings);
    // Keep the same clip graph (including running voices and tails) when
    // switching between the cable and the 48 kHz Windows capture effect.
    const windows = direct || globalThis.window?.sounddeck?.getPlatformSync?.() === "win32";
    this.virtualContext = new AudioContext({
      latencyHint: "interactive",
      ...(windows || settings.linux ? { sampleRate: 48000 } : {}),
      ...(direct || settings.linux || settings.cableConflict?.isDefault ? silent : {})
    });
    this.decodeContext = new OfflineAudioContext(2, 1, this.monitorContext.sampleRate);
    for (const context of [this.monitorContext, this.virtualContext]) {
      context.addEventListener("error", () => {
        this.interruptedOutputs.add(context);
        // Only managed VB-CABLE schedules a retry for a render error.
        if (context === this.virtualContext && this.pairedCableOutput && this.virtualSinkReady && !this.disposed) {
          this.setVirtualOutputStatus("unavailable");
          this.applyBusVolumes();
          this.connectMicRoutes();
        }
      });
    }
    this.hotkeyPreloader = new HotkeyPreloader(this.cache, this.monitorContext.sampleRate);
    this.suspendUnusedOutput(this.monitorContext);
    this.suspendUnusedOutput(this.virtualContext);
    this.monitorBus = this.monitorContext.createGain();
    this.monitorBus.connect(this.monitorContext.destination);
    this.previewBus = this.monitorContext.createGain();
    this.previewBus.connect(this.monitorContext.destination);
    this.virtualBus = this.virtualContext.createGain();
    if (settings.linux) this.linuxBus = this.virtualContext.createGain();
    if (!direct) this.virtualBus.connect(this.linuxBus ?? this.virtualContext.destination);
    this.applyBusVolumes();
  }

  async configure(settings: EngineSettings, virtualSinkId: string, cableOutput = "CABLE Output") {
    if (this.disposed) return;
    const generation = this.configureGeneration + 1;
    this.configureGeneration = generation;
    const pairedCableOutput = settings.virtualOutputMode === "managed" && settings.virtualBackend === "windows-vbcable"
      ? cableOutput : "";
    // A saved manual route can already be using this sink. Recheck its
    // open microphone against the new cable even if neither device ID changed.
    if (pairedCableOutput !== this.pairedCableOutput) this.micAppliedSettings = undefined;
    this.pairedCableOutput = pairedCableOutput;
    // Pulse can move Chromium streams on a system default change even
    // when the app opened a particular device. Reopen pinned choices too.
    const resetMonitor = settings.linux && (settings.linux.defaultOutput !== this.settings.linux?.defaultOutput ||
      settings.linux.token !== this.settings.linux?.token);
    // Mutes and bus gains take effect even while asynchronous routes are opening.
    const route = this.selectVirtualRoute(settings, virtualSinkId);
    this.applyBusVolumes();
    this.applyMicVolumes();
    if (resetMonitor) await this.selectSilentSink(this.monitorContext);
    const monitor = this.applyMonitorSink(generation);
    await Promise.all([route, monitor, this.syncMicChainSink()]);
    if (generation !== this.configureGeneration || this.disposed) {
      await this.restoreLatestSinks();
      return;
    }
    if (this.direct) return;
    const applied = this.micAppliedSettings;
    const echoCancellationChanged = applied?.echoCancellationEnabled !== settings.echoCancellationEnabled;
    const chainChanged =
      applied?.micChain !== settings.micChain ||
      applied?.noiseSuppressionModel !== settings.noiseSuppressionModel ||
      applied?.noiseSuppressionEnabled !== settings.noiseSuppressionEnabled ||
      applied?.noiseSuppressionAttenuationDb !== settings.noiseSuppressionAttenuationDb;
    const shouldConfigureMicForSettings = this.shouldConfigureMic(settings);
    const virtualSinkResult = await this.openVirtualSink();
    if (generation !== this.configureGeneration || this.disposed) {
      await this.restoreLatestSinks();
      return;
    }
    this.setVirtualOutputStatus(virtualSinkResult === "selected" ? "selected" : "unavailable");
    const shouldConfigureMic =
      shouldConfigureMicForSettings ||
      this.micAppliedVirtualSinkId !== this.virtualSinkId ||
      this.micAppliedVirtualSinkReady !== this.virtualSinkReady;
    this.applyBusVolumes();
    if (shouldConfigureMic) {
      this.micAppliedSettings = undefined;
      await this.configureMic(generation);
    } else if (echoCancellationChanged) {
      this.micAppliedSettings = undefined;
      const updatedInPlace = await this.applyEchoCancellationConstraint();
      if (generation !== this.configureGeneration || this.disposed) return;
      if (!updatedInPlace) await this.configureMic(generation);
      else {
        this.applyMicVolumes();
        if (chainChanged) await this.syncMicChain();
        this.markMicApplied(generation);
      }
    } else {
      this.applyMicVolumes();
      // Filter changes rewire the running chain; they never reopen the microphone.
      if (chainChanged) await this.syncMicChain();
      this.markMicApplied(generation);
    }
  }

  // Share slots across overlapping imports, without queuing playback behind them.
  async preloadImport(sound: SoundSlot, batchSize: number) {
    if (this.activeImports < IMPORT_CONCURRENCY) this.activeImports++;
    else await new Promise<void>((resolve) => this.waitingImports.push(resolve));
    try {
      if (this.disposed) return;
      const maxBytes = batchSize <= 8 ? Infinity : BULK_IMPORT_CACHE_BYTES / batchSize;
      const wavBudget = Math.min(maxBytes, WAV_IMPORT_CACHE_BYTES / batchSize);
      return await this.cache.loadImport(sound.mediaPath, maxBytes, () =>
        analyzePcmWav(sound, this.decodeContext, wavBudget).catch(() => undefined));
    } finally {
      const next = this.waitingImports.shift();
      if (next) next();
      else this.activeImports--;
    }
  }

  preloadHotkeys(sounds: SoundSlot[]) {
    this.hotkeyPreloader.setSounds(sounds);
  }

  async preload(sound: SoundSlot, signal?: AbortSignal) {
    this.hotkeyPreloader.defer();
    return this.cache.load(sound.mediaPath, signal);
  }

  /** The rate clips are decoded at. */
  get sampleRate() {
    return this.decodeContext.sampleRate;
  }

  /** The clip's length and `buckets` bars to draw, without keeping all of a long clip in memory. */
  async waveform(sound: SoundSlot, buckets: number, signal: AbortSignal): Promise<{ duration: number; peaks: number[] }> {
    const { mediaPath, duration } = sound;
    if (duration && this.streamable(sound)) {
      try {
        const peaks = this.waveforms.get(mediaPath) ?? await this.streams.waveform(mediaPath, duration, this.decodeContext.sampleRate, buckets, signal);
        this.waveforms.set(mediaPath, peaks);
        return { duration, peaks };
      } catch (error) {
        signal.throwIfAborted();
        this.stopStreaming(mediaPath, error);
      }
    }
    const buffer = await this.preload(sound);
    return { duration: buffer.duration, peaks: makeWaveform(buffer, buckets) };
  }

  /** Check that all of a newly written clip decodes. Returns its length and `buckets` bars to draw. */
  async inspect(sound: SoundSlot, buckets = 48): Promise<{ duration: number; peaks: number[] }> {
    const { mediaPath, duration = 0 } = sound;
    if (duration >= STREAM_FROM_SEC) {
      try {
        return await this.streams.inspect(mediaPath, this.sampleRate, buckets);
      } catch (error) {
        console.warn("Could not check a new clip piece by piece; decoding it completely", error);
        this.streams.forget(mediaPath);
      }
    }
    const buffer = await this.preload(sound);
    return { duration: buffer.duration, peaks: makeWaveform(buffer, buckets) };
  }

  async play(sound: SoundSlot, signal?: AbortSignal, options: { fresh?: boolean; waitForRouting?: () => Promise<void> } | (() => Promise<void>) = {}): Promise<string | false> {
    const { fresh, waitForRouting } = typeof options === "function" ? { waitForRouting: options } : options;
    if (signal?.aborted || !this.hasLiveRoute(sound.outputTarget)) return false;
    const routes = this.contextsForTarget(sound.outputTarget);
    const outputs = routes.map(({ context }) => context);
    const clip = await this.openClip(sound, outputs, undefined, signal);
    let retained = false;
    const buffer = clip instanceof ClipStream ? undefined : clip;
    const release = () => { if (buffer) this.cache.release(buffer); };
    if (buffer && !signal?.aborted) {
      this.cache.retain(buffer);
      signal?.addEventListener("abort", release, { once: true });
    }
    let started = false;
    try {
      if (waitForRouting) await waitForRouting();
      // Settings may have changed while decoding; re-check before any side effects.
      if (signal?.aborted || this.disposed || !this.hasLiveRoute(sound.outputTarget)) return false;
      retained = true;
      await Promise.all(outputs.map((context) => this.retainOutput(context)));
      if (waitForRouting) await waitForRouting();
      if (signal?.aborted || this.disposed || !this.hasLiveRoute(sound.outputTarget)) return false;
      const id = this.startVoice(sound, clip, routes, fresh);
      started = true;
      if (this.settings.hotkeysEnabled) this.hotkeyPreloader.played(sound);
      return id;
    } finally {
      signal?.removeEventListener("abort", release);
      if (!signal?.aborted) release();
      if (!started) {
        if (retained) outputs.forEach((context) => this.releaseOutput(context));
        if (clip instanceof ClipStream) clip.dispose();
      }
    }
  }

  private streamable({ mediaPath, duration = 0 }: SoundSlot) {
    return duration >= STREAM_FROM_SEC && !this.cache.get(mediaPath) && !this.unstreamable.has(mediaPath);
  }

  private stopStreaming(mediaPath: string, error: unknown) {
    console.warn("Could not stream a long clip; decoding it completely from now on", error);
    this.unstreamable.add(mediaPath);
    this.streams.forget(mediaPath);
  }

  private async openClip(sound: SoundSlot, contexts: AudioContext[], preview?: { fromSec: number }, signal?: AbortSignal): Promise<AudioBuffer | ClipStream> {
    const { mediaPath, duration } = sound;
    if (duration && this.streamable(sound)) {
      const { trimStart, trimEnd } = this.trimWindow(sound, duration);
      // A preview of the very end still needs something to play.
      const startSec = preview ? Math.min(Math.max(trimStart, preview.fromSec), trimEnd - 0.01) : trimStart;
      let decoded: Promise<AudioBuffer> | undefined;
      const recover = (error: unknown) => {
        if (!decoded) this.stopStreaming(mediaPath, error);
        return decoded ??= this.preload(sound);
      };
      const release = this.retainStreamFile(mediaPath);
      try {
        const stream = await this.streams.open(mediaPath, duration, { startSec, endSec: trimEnd, loop: sound.loop && !preview }, contexts, recover);
        stream.onDispose = release;
        return stream;
      } catch (error) {
        return recover(error).finally(release);
      }
    }
    return this.preload(sound, signal);
  }

  private trimWindow(sound: SoundSlot, duration: number) {
    const trimStart = Math.min(Math.max(0, sound.trimStartSec ?? 0), duration);
    const trimEnd = Math.min(Math.max(trimStart + 0.01, sound.trimEndSec ?? duration), duration);
    return { trimStart, trimEnd };
  }

  private startVoice(sound: SoundSlot, clip: AudioBuffer | ClipStream, routes: { context: AudioContext; bus: GainNode }[], fresh = false) {
    // Only stop other voices once nothing else can bail out; a muted trigger must not silence what is playing.
    if (sound.soloPlay) this.stopAllExcept(sound.id);
    if (!fresh && sound.retriggerMode === "restart") this.stop(sound.id);
    const { trimStart, trimEnd } = this.trimWindow(sound, clip.duration);
    const clipDuration = Math.max(0.01, trimEnd - trimStart);
    const rate = Math.max(0.0625, sound.playbackRate ?? 1);
    const effects = normalizeSoundEffects(sound.effects);
    const voice: ActiveVoice = {
      id: crypto.randomUUID(),
      soundId: sound.id,
      sources: [],
      stream: clip instanceof ClipStream ? clip : undefined,
      gains: [],
      effects: [],
      startedAt: performance.now(),
      epochStartedAt: Date.now(),
      fadeOutMs: sound.fadeOutMs,
      trimStart,
      clipDuration,
      baseRate: rate,
      rate: this.effectivePlaybackRate(rate, effects),
      positionOffset: 0,
      loop: sound.loop
    };

    for (const route of routes) {
      const context = route.context;
      const source = clip instanceof ClipStream ? clip.nodeFor(context) : context.createBufferSource();
      const gain = context.createGain();
      const totalGain = sound.volume;
      if (!(source instanceof ClipStreamNode)) {
        source.buffer = clip as AudioBuffer;
        source.playbackRate.value = rate;
        if (source.detune) source.detune.value = effects.pitchEnabled ? effects.pitchSemitones * 100 : 0;
      }
      // Only plain, simultaneous copies can use the same wet input. Each
      // copy keeps its own dry source, mix and final volume envelope.
      const canShare = !(source instanceof ClipStreamNode) && !fresh && sound.triggerMode === "tap" && sound.retriggerMode === "overlap" && !sound.loop && !sound.soloPlay;
      const tap = canShare && effects.reverb.enabled && effects.reverb.mix > 0 && hasPlainInput(effects)
        ? { destination: route.bus, trimStart, duration: clipDuration, rate, volume: totalGain, fadeInSec: sound.fadeInMs / 1000 }
        : undefined;
      // A stop can cancel automation before the scheduled start. Give the
      // gain its initial value immediately so it never fades from unity.
      gain.gain.value = sound.fadeInMs > 0 ? 0.0001 : totalGain;
      const chain = this.connectEffectChain(source, gain, effects, rate, tap);
      gain.connect(route.bus);
      const startTime = chain.reverb?.bus?.startTime ?? (tap ? reverbStartTime(context) : undefined);
      const now = source instanceof ClipStreamNode ? source.start() : startTime ?? context.currentTime;
      if (sound.fadeInMs > 0) {
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, totalGain), now + sound.fadeInMs / 1000);
      }
      if (!(source instanceof ClipStreamNode)) {
        source.onended = () => this.finishVoice(sound.id, voice, source);
        this.cache.retain(clip as AudioBuffer);
        source.loop = sound.loop;
        if (sound.loop) {
          source.loopStart = trimStart;
          source.loopEnd = trimEnd;
          source.start(0, trimStart);
        } else source.start(startTime ?? 0, trimStart, clipDuration);
      }
      voice.sources.push(source);
      voice.gains.push(gain);
      voice.effects.push(chain);
    }
    if (clip instanceof ClipStream) clip.onended = () => this.finishVoice(sound.id, voice);

    this.active.set(sound.id, [...(this.active.get(sound.id) || []), voice]);
    this.emitStatus();
    return voice.id;
  }

  stop(soundId: string) {
    this.stopTails(soundId);
    for (const voice of this.active.get(soundId) || []) {
      // Keep a slow stop reachable so Stop All can shorten it, including
      // both the dry path and any private reverb still fading with it.
      this.releaseVoice(voice);
    }
    this.active.delete(soundId);
    this.emitStatus();
  }

  stopVoice(soundId: string, voiceId: string) {
    const voice = [...(this.active.get(soundId) || []), ...(this.tails.get(soundId) || [])].find((candidate) => candidate.id === voiceId);
    if (!voice || voice.releaseFadeEndsAt !== undefined) return;
    if (voice.cleanupHandle !== undefined) window.clearTimeout(voice.cleanupHandle);
    this.removeTail(soundId, voiceId);
    this.releaseVoice(voice);
    this.removeVoice(soundId, voiceId);
  }

  private releaseVoice(voice: ActiveVoice) {
    voice.releaseFadeEndsAt = performance.now() + voice.fadeOutMs;
    this.fadeVoice(voice, voice.fadeOutMs / 1000);
    this.addTail(voice.soundId, voice);
  }

  stopAllExcept(soundId: string) {
    for (const [activeId, voices] of this.active) {
      if (activeId === soundId) continue;
      for (const voice of voices) this.fadeVoice(voice, 0.03);
      this.active.delete(activeId);
    }
    for (const tailId of [...this.tails.keys()]) {
      if (tailId !== soundId) this.stopTails(tailId, 0.03);
    }
    this.emitStatus();
  }

  stopAll() {
    for (const voices of this.active.values()) {
      for (const voice of voices) this.fadeVoice(voice, 0.03);
    }
    this.active.clear();
    this.stopAllTails(0.03);
    this.emitStatus();
  }

  isPlaying(soundId: string) {
    return (this.active.get(soundId) || []).length > 0;
  }

  /** Apply a new per-sound volume to any currently playing voices of that sound. */
  setSoundVolume(soundId: string, volume: number) {
    if (this.pendingPreview?.id === soundId) this.pendingPreview.volume = volume;
    for (const voice of this.active.get(soundId) || []) {
      for (const chain of voice.effects) {
        this.setGainVolume(chain.output, volume);
        if (chain.tap) {
          chain.tap.volume = volume;
          chain.tap.fadeInSec = 0;
        }
        if (chain.reverb?.bus) this.balanceReverb(chain.reverb.bus, true);
      }
    }
    if (this.previewVoice?.soundId === soundId) {
      for (const gain of this.previewVoice.gains) this.setGainVolume(gain, volume);
    }
  }

  /** Apply new per-sound effects to any currently playing voices and preview audio. */
  setSoundEffects(soundId: string, effects: SoundEffects | undefined) {
    const normalized = normalizeSoundEffects(effects);
    if (this.pendingPreview?.id === soundId) this.pendingPreview.effects = normalized;
    const voices = this.active.get(soundId) || [];
    for (const voice of voices) {
      const currentElapsed = this.voiceElapsed(voice);
      voice.positionOffset = currentElapsed;
      voice.startedAt = performance.now();
      voice.rate = this.effectivePlaybackRate(voice.baseRate, normalized);
      voice.epochStartedAt = Date.now() - (currentElapsed / voice.rate) * 1000;
      for (const chain of voice.effects) this.applyEffectsToChain(chain, normalized, true);
    }
    if (voices.length) this.emitStatus();
    if (this.previewVoice?.soundId === soundId) {
      const position = this.getPreviewPosition();
      if (position !== null) {
        this.previewVoice.baseOffset = position;
        this.previewVoice.startedAt = performance.now();
        this.previewVoice.rate = this.effectivePlaybackRate(this.previewVoice.baseRate, normalized);
      }
      for (const chain of this.previewVoice.effects) this.applyEffectsToChain(chain, normalized, true);
    }
  }

  /** Current playback position in seconds within the source buffer, or null when not playing. */
  getPosition(soundId: string): number | null {
    const voices = this.active.get(soundId);
    if (!voices?.length) return null;
    const voice = voices[voices.length - 1];
    const elapsed = this.voiceElapsed(voice);
    if (voice.loop) return voice.trimStart + (elapsed % voice.clipDuration);
    return voice.trimStart + Math.min(elapsed, voice.clipDuration);
  }

  /** How the newest voice of a sound is moving through its clip, or null when not playing. */
  getPlayhead(soundId: string) {
    const voice = this.active.get(soundId)?.at(-1);
    if (!voice) return null;
    return {
      position: this.getPosition(soundId)!,
      start: voice.trimStart,
      end: voice.trimStart + voice.clipDuration,
      rate: voice.rate,
      loop: voice.loop
    };
  }

  /** Runs the callback whenever a voice starts, stops or changes speed. */
  subscribePlayback(callback: () => void) {
    this.playbackSubscribers.add(callback);
    return () => { this.playbackSubscribers.delete(callback); };
  }

  /**
   * Editor-only preview playback (headphones / monitor context only). Independent of the
   * regular soundboard voices so it can be paused in place, restarted, and scrubbed.
   */
  async previewPlay(sound: SoundSlot, fromSec: number, rate: number) {
    // Stop any current preview and claim this generation, so a pause/stop/close (or a
    // newer previewPlay) that happens while we await below cancels this stale start.
    this.stopPreviewSources();
    const generation = this.previewGeneration;
    // Keep live edits made during decode or resume without mutating the library slot.
    const pending = { ...sound };
    this.pendingPreview = pending;
    this.previewOffset = fromSec;
    let clip: AudioBuffer | ClipStream | undefined;
    let retained: AudioBuffer | undefined;
    let releaseOnExit = false;
    try {
      clip = await this.openClip(sound, [this.monitorContext], { fromSec });
      if (generation !== this.previewGeneration || this.disposed) return;
      if (!(clip instanceof ClipStream)) {
        this.cache.retain(clip);
        retained = clip;
      }
      releaseOnExit = true;
      await this.retainOutput(this.monitorContext);
      if (generation !== this.previewGeneration || this.disposed) return;
      this.startPreview(pending, clip, fromSec, rate);
      releaseOnExit = false; // The voice now owns the output and the stream.
      return retained;
    } catch (error) {
      // A cancelled start must not report a failure for its replacement.
      if (generation === this.previewGeneration) throw error;
    } finally {
      if (generation === this.previewGeneration) this.pendingPreview = null;
      if (retained) this.cache.release(retained);
      if (releaseOnExit) this.releaseOutput(this.monitorContext);
      if (clip instanceof ClipStream && this.previewVoice?.stream !== clip) clip.dispose();
    }
  }

  private startPreview(sound: SoundSlot, clip: AudioBuffer | ClipStream, fromSec: number, rate: number) {
    const { trimStart, trimEnd } = this.trimWindow(sound, clip.duration);
    const safeRate = Math.max(0.0625, rate || 1);
    const offset = Math.min(Math.max(trimStart, fromSec), trimEnd);
    const remaining = Math.max(0.01, trimEnd - offset);
    const source = clip instanceof ClipStream ? clip.nodeFor(this.monitorContext) : this.monitorContext.createBufferSource();
    const gain = this.monitorContext.createGain();
    const effects = normalizeSoundEffects(sound.effects);
    if (!(source instanceof ClipStreamNode)) {
      source.buffer = clip as AudioBuffer;
      source.playbackRate.value = safeRate;
      if (source.detune) source.detune.value = effects.pitchEnabled ? effects.pitchSemitones * 100 : 0;
    }
    const chain = this.connectEffectChain(source, gain, effects, safeRate);
    gain.connect(this.previewBus);
    gain.gain.setValueAtTime(sound.volume, this.monitorContext.currentTime);
    const voice: PreviewVoice = {
      sources: [source],
      stream: clip instanceof ClipStream ? clip : undefined,
      gains: [gain],
      effects: [chain],
      soundId: sound.id,
      trimStart,
      trimEnd,
      baseRate: safeRate,
      rate: this.effectivePlaybackRate(safeRate, effects),
      baseOffset: offset,
      startedAt: performance.now()
    };
    const onended = () => {
      if (this.previewVoice === voice) {
        this.previewOffset = trimEnd;
        this.finishPreviewVoice(voice);
      }
    };
    if (clip instanceof ClipStream) clip.onended = onended;
    else source.onended = onended;
    // A stream begins a moment from now. The playhead waits for it.
    if (source instanceof ClipStreamNode) voice.startedAt += (source.start() - this.monitorContext.currentTime) * 1000;
    else {
      source.start(0, offset, remaining);
      this.cache.retain(clip as AudioBuffer);
    }
    this.previewVoice = voice;
    this.previewOffset = offset;
  }

  previewPause() {
    const position = this.getPreviewPosition();
    if (position !== null) this.previewOffset = position;
    this.stopPreviewSources();
  }

  async previewRestart(sound: SoundSlot, rate: number) {
    const trimStart = Math.min(Math.max(0, sound.trimStartSec ?? 0), sound.duration ?? Infinity);
    return this.previewPlay(sound, trimStart, rate);
  }

  async previewSeek(sound: SoundSlot, sec: number, isPlaying: boolean, rate: number) {
    if (isPlaying) {
      await this.previewPlay(sound, sec, rate);
    } else {
      this.stopPreviewSources();
      this.previewOffset = sec;
    }
  }

  previewStop() {
    this.stopPreviewSources();
    this.previewOffset = 0;
  }

  /** Current preview position in seconds, or the stored offset when paused/stopped. */
  getPreviewPosition(): number | null {
    const voice = this.previewVoice;
    if (!voice) return this.previewOffset;
    const elapsed = Math.max(0, (performance.now() - voice.startedAt) / 1000) * voice.rate;
    return Math.min(voice.baseOffset + elapsed, voice.trimEnd);
  }

  isPreviewing() {
    return this.pendingPreview !== null || this.previewVoice !== null;
  }

  private stopPreviewSources() {
    this.previewGeneration += 1;
    this.pendingPreview = null;
    const voice = this.previewVoice;
    this.previewVoice = null;
    if (!voice) return;
    this.cleanupPreviewVoice(voice, true);
  }

  /** Drop the cached decoded buffer for a media path (e.g. after that file is removed). */
  invalidate(mediaPath: string) {
    this.cache.delete(mediaPath);
    this.streams.forget(mediaPath);
    this.unstreamable.delete(mediaPath);
    this.waveforms.delete(mediaPath);
  }

  private retainStreamFile(mediaPath: string) {
    // Count opens too: a cut can finish while a pad is still starting.
    const file = this.streamFiles.get(mediaPath) ?? { readers: 0, pendingDelete: false };
    this.streamFiles.set(mediaPath, file);
    file.readers++;
    return () => {
      file.readers--;
      if (file.readers > 0) return;
      this.streamFiles.delete(mediaPath);
      if (file.pendingDelete) this.deleteAfterCut(mediaPath);
    };
  }

  /** Keep the original readable by playing pads until the last one stops. */
  deleteAfterCut(mediaPath: string) {
    const file = this.streamFiles.get(mediaPath);
    if (file && !this.disposed) {
      file.pendingDelete = true;
      return;
    }
    this.invalidate(mediaPath);
    void window.sounddeck.deleteMedia(mediaPath).catch(() => undefined);
  }

  async dispose() {
    this.disposed = true;
    this.disconnectLinuxMix();
    for (const timer of this.outputDrains.values()) clearTimeout(timer);
    this.outputDrains.clear();
    // On unload there may be no more timers to finish the voices' fades.
    for (const [path, file] of this.streamFiles) {
      if (file.pendingDelete) {
        file.pendingDelete = false;
        this.deleteAfterCut(path);
      }
    }
    this.configureGeneration += 1;
    this.direct?.dispose();
    this.direct = undefined;
    this.stopPreviewSources();
    this.stopAll();
    this.micConfigureGeneration += 1;
    this.stopMeters();
    this.stopMic();
    this.disposeMicChain();
    this.hotkeyPreloader.dispose();
    this.cache.clear();
    await Promise.allSettled([this.monitorContext.close(), this.virtualContext.close()]);
  }

  /** recheckMonitor: the preferred output is missing from the device list. */
  async retryPreferredDevices(options: { recheckMonitor?: boolean; defaultMicChanged?: boolean } = {}): Promise<void> {
    if (this.disposed) return;
    if (this.disarming === "required") return this.configure(this.settings, this.virtualSinkId, this.pairedCableOutput);
    const generation = this.configureGeneration;
    const { state: monitorState, requestedDeviceId } = this.deviceStatus.monitor;
    const shouldReapplyMonitor =
      monitorState === "fallback" ||
      monitorState === "unavailable" ||
      (options.recheckMonitor === true && requestedDeviceId !== "");
    // While configure() is switching headphones, status still describes the old pair.
    if (shouldReapplyMonitor && requestedDeviceId === normalizeSelectableDeviceId(this.settings.monitorDeviceId)) {
      await this.applyMonitorSink(generation, options.recheckMonitor);
      if (generation !== this.configureGeneration || this.disposed) {
        if (!this.disposed) await this.restoreLatestSinks();
        return;
      }
    }
    if (this.direct) await this.configureDirect();
    else if (!this.disarming) await this.retryPreferredMicrophone(options.defaultMicChanged);
  }

  async syncOutputDevices(isAvailable: (deviceId: string) => boolean) {
    if (this.disposed) return;
    // A brief disconnect can end before the debounced scan. Chromium still
    // leaves a play started during the gap stuck in resume() until we suspend
    // and restart rendering, even though the selected device is back.
    for (const context of [this.monitorContext, this.virtualContext]) {
      if (!this.interruptedOutputs.delete(context) || !this.outputUsers.has(context) || context.state !== "suspended") continue;
      const { sinkId } = context as AudioContext & { sinkId?: unknown };
      if (typeof sinkId !== "string" || !isAvailable(sinkId)) continue;
      await context.suspend().catch(() => undefined);
      if (this.disposed) return;
      this.resumeRetainedOutput(context);
    }

    // Every sound sent to both outputs waits for the virtual context too.
    const generation = this.configureGeneration;
    const { sinkId } = this.virtualContext as AudioContext & { sinkId?: unknown };
    const missing = typeof sinkId === "string" && sinkId !== "" && !isAvailable(sinkId);
    if (missing) {
      this.setVirtualOutputStatus("unavailable");
      this.applyBusVolumes();
      this.connectMicRoutes();
      await this.selectSilentSink();
      this.resumeRetainedOutput(this.virtualContext);
      if (generation !== this.configureGeneration || this.disposed) return this.restoreLatestSinks();
    }
    // The old sink may have disappeared while a different cable was being selected.
    if (!this.direct && !this.disarming && this.virtualSinkId &&
        this.deviceStatus.virtualOutput?.state === "unavailable" && isAvailable(this.virtualSinkId)) {
      const result = await this.openVirtualSink();
      if (generation !== this.configureGeneration || this.disposed) return this.restoreLatestSinks();
      this.setVirtualOutputStatus(result === "selected" ? "selected" : "unavailable");
      this.applyBusVolumes();
      // Opening meters or recording while the cable was gone can remove this
      // route. Reconnect the live stream without interrupting capture.
      if (this.virtualSinkReady) this.connectMicRoutes();
    }
  }

  getDeviceStatus(): AudioDeviceStatus {
    return this.deviceStatus;
  }

  private get virtualSinkReady() {
    return this.deviceStatus.virtualOutput?.state === "selected" && this.deviceStatus.virtualOutput.deviceId === this.virtualSinkId;
  }

  private setVirtualOutputStatus(state: "connecting" | "selected" | "unavailable") {
    const current = this.deviceStatus.virtualOutput;
    const deviceId = this.virtualSinkId;
    if (!deviceId ? !current : current?.deviceId === deviceId && current.state === state) return;
    this.deviceStatus = { ...this.deviceStatus, virtualOutput: deviceId ? { deviceId, state } : null };
    this.deviceStatusCallback(this.deviceStatus);
  }

  hasPreferredOutputs() {
    return this.deviceStatus.monitor.state === "selected" && (!this.virtualSinkId || this.virtualSinkReady);
  }

  /** Hold-to-bypass: while held, only the headphones hear the unprocessed mic. */
  setMonitorBypass(held: boolean) {
    if (this.monitorBypass === held) return;
    this.monitorBypass = held;
    this.applyMonitorBypass();
  }

  /** Level and gain-reduction readings at ~30 Hz while subscribed; null when the mic is closed. */
  subscribeMicMeters(callback: (reading: MicMeterReading | null) => void) {
    this.meterSubscribers.add(callback);
    this.micChain?.setMetering(true);
    if (this.meterSubscribers.size === 1) void this.reconcileMicDemand();
    this.meterTimer ??= setInterval(() => this.emitMeters(), METER_INTERVAL_MS);
    return () => {
      this.meterSubscribers.delete(callback);
      if (this.meterSubscribers.size) return;
      this.micChain?.setMetering(false);
      if (this.meterTimer !== undefined) clearInterval(this.meterTimer);
      this.meterTimer = undefined;
      void this.reconcileMicDemand();
    };
  }

  /**
   * The mic after the filter chain, for recording. Opens the mic if no route has it open and keeps
   * the chain (and so the stream) alive until released, even across device switches.
   */
  async acquireProcessedMic(): Promise<ProcessedMicLease> {
    if (this.disposed) throw new Error("Audio engine has stopped.");
    this.recorderLeases += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.recorderLeases -= 1;
      void this.reconcileMicDemand();
    };
    try {
      await this.reconcileMicDemand();
      if (this.direct && (!this.direct.micReady || !await this.direct.waitForCapture())) {
        throw new Error("Direct microphone is unavailable. Check the selected microphone in Devices.");
      }
      const stream = (this.micStream || this.direct?.micReady) && this.micChain?.destination.stream;
      if (!stream && this.deviceStatus.microphone.permissionDenied) {
        throw new DOMException("Microphone access was denied.", "NotAllowedError");
      }
      if (!stream) throw new Error("The microphone could not be opened.");
      return { stream, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  private async reconcileMicDemand() {
    if (this.disposed) return;
    if (this.direct) return this.configureDirect();
    if (this.disarming || this.hasDirectEndpoint()) return;
    if (this.needsMicrophone() && !this.micStream && this.pendingMicConfiguration) {
      // A recorder, meter and cable client can all arrive during the same device open.
      await this.pendingMicConfiguration;
      if (this.disposed) return;
    }
    if (this.needsMicrophone() !== Boolean(this.micStream)) await this.configureMic(this.configureGeneration);
    else await this.syncMicChain();
  }

  private connectEffectChain(
    source: ClipSource, output: GainNode, effects: SoundEffects, baseRate: number, tap?: ReverbTap
  ): ActiveEffectChain {
    const chain: ActiveEffectChain = { source, output, baseRate, tap };
    this.applyEffectsToChain(chain, effects, false);
    return chain;
  }

  private createEqualizer(context: BaseAudioContext): NonNullable<ActiveEffectChain["eq"]> {
    const low = context.createBiquadFilter();
    const mid = context.createBiquadFilter();
    const high = context.createBiquadFilter();
    low.type = "lowshelf";
    low.frequency.value = 320;
    mid.type = "peaking";
    mid.frequency.value = 1000;
    mid.Q.value = 1;
    high.type = "highshelf";
    high.frequency.value = 3200;
    return [low, mid, high];
  }

  private acquireReverbBus(chain: ActiveEffectChain, tap: ReverbTap, decaySec: number) {
    if (chain.source instanceof ClipStreamNode) return undefined;
    const { destination, trimStart, duration } = tap;
    let privateCount = 0;
    for (const other of this.isolatedTaps) {
      if (other.tap?.destination === destination && other.reverb?.decaySec === decaySec) privateCount++;
    }
    if (privateCount < PRIVATE_REVERB_TAPS) return undefined;

    const context = destination.context;
    for (const bus of this.joinableReverbs) {
      if (bus.startTime < bus.input.context.currentTime || bus.users.size >= MAX_REVERB_SENDS) {
        this.joinableReverbs.delete(bus);
        continue;
      }
      if (bus.tap.destination !== destination || bus.decaySec !== decaySec ||
          bus.input.buffer !== chain.source.buffer || bus.tap.rate !== tap.rate ||
          bus.tap.trimStart !== trimStart || bus.tap.duration !== duration) continue;
      bus.users.add(chain);
      return bus;
    }

    const convolver = context.createConvolver();
    convolver.buffer = this.getReverbImpulse(context, decaySec);
    const gain = context.createGain();
    // An independent, unscaled input keeps playing even if the first copy
    // stops. Only copies scheduled for this exact start can join.
    const input = context.createBufferSource();
    input.buffer = chain.source.buffer;
    input.playbackRate.value = chain.baseRate;
    input.connect(convolver).connect(gain);
    const startTime = reverbStartTime(context);
    input.start(startTime, trimStart, duration);
    const bus: ReverbBus = { tap, input, startTime, decaySec, convolver, gain, users: new Set([chain]) };
    this.joinableReverbs.add(bus);
    return bus;
  }

  // Independent random impulses add in power. Copies of one impulse add
  // in amplitude. Match the expected wet power, including unequal levels.
  private balanceReverb(bus: ReverbBus, smooth: boolean) {
    const now = bus.gain.context.currentTime;
    let sum = 0;
    let power = 0;
    let fading = false;
    for (const user of bus.users) {
      const tap = user.tap!;
      const fadingIn = tap.fadeInSec > 0 && now < bus.startTime + tap.fadeInSec;
      const volume = fadingIn || user.fadeEndsAt !== undefined ? user.output.gain.value : tap.volume;
      if (fadingIn || (user.fadeEndsAt ?? 0) > now) fading = true;
      const level = volume * user.reverb!.mix;
      sum += level;
      power += level * level;
    }
    const scale = sum ? Math.sqrt(power) / sum : 1;
    bus.gain.gain.cancelScheduledValues(now);
    if (smooth) bus.gain.gain.setTargetAtTime(scale, now, 0.02);
    else bus.gain.gain.setValueAtTime(scale, now);
    // Follow the actual envelopes so a quiet copy doesn't hold down its
    // siblings. Update at most once per smoothing time while fading.
    if (fading && bus.users.size > 1 && bus.balanceTimer === undefined) {
      bus.balanceTimer = setTimeout(() => {
        bus.balanceTimer = undefined;
        this.balanceReverb(bus, true);
      }, 20);
    }
  }

  private releaseReverbBus(chain: ActiveEffectChain) {
    this.isolatedTaps.delete(chain);
    const reverb = chain.reverb;
    const bus = reverb?.bus;
    if (!bus) return;
    bus.gain.disconnect(reverb.wet);
    bus.users.delete(chain);
    if (bus.users.size) {
      this.balanceReverb(bus, true);
    } else {
      this.joinableReverbs.delete(bus);
      if (bus.balanceTimer !== undefined) clearTimeout(bus.balanceTimer);
      bus.input.stop();
      bus.input.disconnect();
      bus.input.buffer = null;
      bus.convolver.disconnect();
      bus.gain.disconnect();
    }
  }

  // Even a flat EQ and an empty convolver cost render time. Disabled dynamics
  // also add lookahead latency, so omit every inactive stage from the path.
  private wireEffects(chain: ActiveEffectChain, effects: SoundEffects) {
    const { source, output, eq, compressor, limiter, reverb } = chain;
    const serial: AudioNode[] = [...(eq ?? [])];
    if (compressor && effects.compressor.enabled) serial.push(compressor);
    if (limiter && effects.limiter.enabled) serial.push(limiter);
    const nodes = [...serial];
    if (reverb) {
      nodes.push(reverb.dry, reverb.wet);
      if (!reverb.bus) nodes.push(reverb.convolver);
    }
    if (chain.nodes?.length === nodes.length && chain.nodes.every((node, i) => node === nodes[i])) return;
    if (chain.nodes) {
      source.disconnect();
      for (const node of chain.nodes) node.disconnect();
    }
    chain.nodes = nodes;
    let tail: AudioNode | ClipSource = source;
    for (const node of serial) tail = tail.connect(node);
    if (reverb) {
      tail.connect(reverb.dry).connect(output);
      if (!reverb.bus) tail.connect(reverb.convolver).connect(reverb.wet);
      reverb.wet.connect(output);
    } else {
      tail.connect(output);
    }
  }

  private disconnectEffects(chain: ActiveEffectChain) {
    this.releaseReverbBus(chain);
    if (chain.bypassTimer !== undefined) clearTimeout(chain.bypassTimer);
    for (const node of chain.nodes ?? []) node.disconnect();
  }

  private applyEffectsToChain(chain: ActiveEffectChain, effects: SoundEffects, smooth: boolean) {
    const context = chain.source.context;
    if (effects.eq.enabled) chain.eq ??= this.createEqualizer(context);
    // Reuse disconnected dynamics nodes so each re-enable doesn't start with
    // an empty lookahead buffer and a fresh compressor envelope.
    if (effects.compressor.enabled) chain.compressor ??= context.createDynamicsCompressor();
    if (effects.limiter.enabled) chain.limiter ??= context.createDynamicsCompressor();
    const mix = effects.reverb.enabled ? effects.reverb.mix : 0;
    // Let a disabled return finish fading on its original bus. If the
    // input diverges meanwhile, even a quick re-enable must split it off.
    if (chain.reverb?.bus && !hasPlainInput(effects)) chain.reverb.needsPrivateInput = true;
    if (mix > 0 && (chain.reverb?.decaySec !== effects.reverb.decaySec || chain.reverb.needsPrivateInput)) {
      const { decaySec } = effects.reverb;
      const bus = !smooth && chain.tap ? this.acquireReverbBus(chain, chain.tap, decaySec) : undefined;
      // A lone copy can keep its impulse history when adding input effects.
      const existing = chain.reverb?.bus?.users.size === 1 && chain.reverb.decaySec === decaySec
        ? chain.reverb.convolver : undefined;
      const convolver = bus?.convolver ?? existing ?? context.createConvolver();
      if (!bus && !existing) convolver.buffer = this.getReverbImpulse(context, decaySec);
      // Rewiring a live return must preserve its current mix, especially
      // when a lone copy keeps its convolver and existing tail.
      const wet = chain.reverb?.wet ?? context.createGain();
      if (!chain.reverb) wet.gain.value = 0;
      const dry = chain.reverb?.dry ?? context.createGain();
      this.releaseReverbBus(chain);
      bus?.gain.connect(wet);
      chain.reverb = { dry, wet, convolver, bus, decaySec, mix };
      if (chain.tap && !bus) this.isolatedTaps.add(chain);
    }
    const now = chain.source.context.currentTime;
    const set = (param: AudioParam, value: number) => {
      param.cancelScheduledValues(now);
      if (smooth) param.setTargetAtTime(value, now, 0.02);
      else param.setValueAtTime(value, now);
    };

    const pitchRatio = effects.pitchEnabled ? 2 ** (effects.pitchSemitones / 12) : 1;
    if (chain.source instanceof ClipStreamNode) chain.source.setSpeed(chain.baseRate * pitchRatio);
    else if (chain.source.detune) set(chain.source.detune, effects.pitchEnabled ? effects.pitchSemitones * 100 : 0);
    else set(chain.source.playbackRate, chain.baseRate * pitchRatio);

    // Unrelated slider changes must not extend an in-progress fade.
    const fadeEndsAt = now + EFFECT_BYPASS_MS / 1000;
    if (chain.eq) {
      chain.eqFadeEndsAt = effects.eq.enabled ? undefined : chain.eqFadeEndsAt ?? fadeEndsAt;
      set(chain.eq[0].gain, effects.eq.enabled ? effects.eq.lowGainDb : 0);
      set(chain.eq[1].gain, effects.eq.enabled ? effects.eq.midGainDb : 0);
      set(chain.eq[2].gain, effects.eq.enabled ? effects.eq.highGainDb : 0);
    }

    if (chain.compressor && effects.compressor.enabled) {
      set(chain.compressor.threshold, effects.compressor.thresholdDb);
      set(chain.compressor.knee, 18);
      set(chain.compressor.ratio, effects.compressor.ratio);
      set(chain.compressor.attack, effects.compressor.attackMs / 1000);
      set(chain.compressor.release, effects.compressor.releaseMs / 1000);
    }

    if (chain.limiter && effects.limiter.enabled) {
      set(chain.limiter.threshold, effects.limiter.ceilingDb);
      set(chain.limiter.knee, 0);
      set(chain.limiter.ratio, 20);
      set(chain.limiter.attack, 0.001);
      set(chain.limiter.release, 0.05);
    }

    if (chain.reverb) {
      chain.reverb.mix = mix;
      chain.reverb.fadeEndsAt = mix ? undefined : chain.reverb.fadeEndsAt ?? fadeEndsAt;
      set(chain.reverb.dry.gain, 1 - mix);
      set(chain.reverb.wet.gain, mix);
      if (chain.reverb.bus) this.balanceReverb(chain.reverb.bus, smooth);
    }
    this.wireEffects(chain, effects);

    // Let the 20 ms targets settle before removing a live stage. A quick
    // toggle back on reuses the same nodes and cancels the pending bypass.
    if (chain.bypassTimer !== undefined) clearTimeout(chain.bypassTimer);
    const bypassAt = Math.max(chain.eqFadeEndsAt ?? 0, chain.reverb?.fadeEndsAt ?? 0);
    if (bypassAt > 0) {
      // Device switches can pause audio rendering without pausing JS timers.
      // Only bypass after the fade has actually run on this output.
      const bypass = () => {
        const remainingMs = (bypassAt - context.currentTime) * 1000;
        if (remainingMs > 0) {
          chain.bypassTimer = setTimeout(bypass, Math.max(20, remainingMs));
          return;
        }
        chain.bypassTimer = undefined;
        if (!effects.eq.enabled) {
          chain.eq = undefined;
          chain.eqFadeEndsAt = undefined;
        }
        if (!mix) {
          this.releaseReverbBus(chain);
          chain.reverb = undefined;
        }
        this.wireEffects(chain, effects);
      };
      chain.bypassTimer = setTimeout(bypass, Math.max(0, (bypassAt - now) * 1000));
    }
  }

  private effectivePlaybackRate(baseRate: number, effects: SoundEffects) {
    return baseRate * (effects.pitchEnabled ? 2 ** (effects.pitchSemitones / 12) : 1);
  }

  private voiceElapsed(voice: ActiveVoice) {
    return voice.positionOffset + ((performance.now() - voice.startedAt) / 1000) * voice.rate;
  }

  private scheduleTailCleanup(voice: ActiveVoice | PreviewVoice, cleanup: () => void) {
    // A source can end while its wet gain is still fading to zero. Keep the
    // remaining fade on the audio clock, even if the output stalls.
    const finish = () => {
      let remaining = 0;
      for (const { source, reverb } of voice.effects) {
        if (reverb?.fadeEndsAt !== undefined) remaining = Math.max(remaining, reverb.fadeEndsAt - source.context.currentTime);
      }
      if (remaining > 0) voice.cleanupHandle = window.setTimeout(finish, Math.max(20, remaining * 1000));
      else cleanup();
    };
    voice.cleanupHandle = window.setTimeout(finish, this.effectTailMs(voice.effects));
  }

  private effectTailMs(effects: ActiveEffectChain[]) {
    return Math.max(0, ...effects.map(({ reverb, nodes, compressor, limiter }) => {
      const decay = reverb && reverb.fadeEndsAt === undefined ? reverb.decaySec * 1000 : 0;
      // Allow for dynamics lookahead and a final render block when in the path.
      const dynamics = (compressor && nodes?.includes(compressor)) || (limiter && nodes?.includes(limiter));
      return Math.max(decay, dynamics ? 20 : 0);
    }));
  }

  private getReverbImpulse(context: BaseAudioContext, decaySec: number) {
    const safeDecay = Math.min(6, Math.max(0.1, decaySec));
    const sampleRate = context.sampleRate || 48000;
    const length = Math.max(1, Math.floor(sampleRate * safeDecay));
    const impulse = context.createBuffer(2, length, sampleRate);
    for (let channel = 0; channel < impulse.numberOfChannels; channel += 1) {
      const data = impulse.getChannelData(channel);
      for (let i = 0; i < length; i += 1) {
        const t = i / length;
        data[i] = (Math.random() * 2 - 1) * ((1 - t) ** 2);
      }
    }
    return impulse;
  }

  // Count pending starts as well as connected sources. A fade or reverb tail owns
  // its output until its nodes are cleaned up, even after it leaves the playing list.
  private retainOutput(context: AudioContext) {
    clearTimeout(this.outputDrains.get(context));
    this.outputDrains.delete(context);
    this.outputUsers.set(context, (this.outputUsers.get(context) ?? 0) + 1);
    return context.resume();
  }

  // A sound started just as its output went away is still waiting in resume().
  private resumeRetainedOutput(context: AudioContext) {
    if (this.outputUsers.has(context)) void context.resume().catch(() => undefined);
  }

  private releaseOutput(context: AudioContext) {
    const users = this.outputUsers.get(context);
    if (users === undefined) return;
    const remaining = users - 1;
    if (remaining > 0) {
      this.outputUsers.set(context, remaining);
    } else {
      this.outputUsers.delete(context);
      this.drainOutput(context);
    }
  }

  private drainOutput(context: AudioContext) {
    if (this.disposed) return;
    // Suspending discards queued audio. Capture the render position once,
    // then wait for the device to play it, even as currentTime advances.
    const end = context.currentTime;
    const deadline = performance.now() + OUTPUT_TIMEOUT_MS;
    const check = () => {
      const played = context.getOutputTimestamp?.().contextTime;
      // A disconnected sink can leave the playback clock frozen.
      if (context.state === "running" && played !== undefined && played < end && performance.now() < deadline) {
        this.outputDrains.set(context, setTimeout(check, 20));
        return;
      }
      this.outputDrains.delete(context);
      this.suspendUnusedOutput(context);
    };
    check();
  }

  private suspendUnusedOutput(context: AudioContext) {
    if (!this.disposed) void context.suspend().catch((error) => {
      if (!this.disposed) console.warn("Could not suspend idle audio output", error);
    });
  }

  private contextsForTarget(target: OutputTarget) {
    const contexts: Array<{ context: AudioContext; bus: GainNode }> = [];
    if (target === "monitor" || target === "both") contexts.push({ context: this.monitorContext, bus: this.monitorBus });
    if (target === "virtual" || target === "both") contexts.push({ context: this.virtualContext, bus: this.virtualBus });
    return contexts;
  }

  private hasLiveRoute(target: OutputTarget) {
    const monitorEnabled =
      (target === "monitor" || target === "both") &&
      this.settings.monitorToHeadphones &&
      this.monitorSinkReady;
    const virtualEnabled =
      (target === "virtual" || target === "both") &&
      this.settings.soundboardToVirtualMic &&
      this.sendReady();
    return monitorEnabled || virtualEnabled;
  }

  private applyBusVolumes() {
    // Native configuration already closes the send gates and clears tickets.
    // Keep an unrelated mic change from fading a playing sound down and back up.
    const virtualReady = this.sendReady() || this.direct?.busy;
    this.setBusGain(this.monitorBus, this.settings.monitorToHeadphones && !this.settings.soundboardMonitorMuted ? this.settings.soundboardMonitorVolume : 0);
    this.setBusGain(this.previewBus, this.settings.soundboardMonitorMuted ? 0 : this.settings.soundboardMonitorVolume);
    this.setBusGain(this.virtualBus, virtualReady && this.settings.soundboardToVirtualMic && !this.settings.soundboardVirtualMuted ? this.settings.soundboardVirtualVolume : 0);
  }

  private sendReady() {
    return isDirectMic(this.settings) ? Boolean(this.direct?.ready) : this.virtualSinkReady;
  }

  /**
   * Bus gain is what enforces the global route toggles, so a disabled route must read zero
   * immediately. Automation only advances while a context is running: on a suspended context a
   * setTargetAtTime toward zero would still start from the default gain of 1 once play() resumes
   * it, leaking the first slice of a sound through a disabled route.
   */
  private setBusGain(bus: GainNode, target: number) {
    const context = bus.context;
    const now = context.currentTime;
    bus.gain.cancelScheduledValues(now);
    if (target <= 0 || context.state !== "running") {
      bus.gain.setValueAtTime(target, now);
      return;
    }
    bus.gain.setTargetAtTime(target, now, 0.02);
  }

  private wantsMicPassthrough(settings: AudioSettings = this.settings) {
    if (this.linuxBus && !this.virtualSinkId) return false;
    return !isDirectMic(settings) && settings.micPassthrough && (settings.micPassthroughAlwaysOn || this.cableCaptureDemand !== false);
  }

  async setCableCaptureDemand(demand: boolean | null) {
    if (isDirectMic(this.settings)) return;
    const previouslyRouted = this.wantsMicPassthrough();
    this.cableCaptureDemand = demand;
    if (this.configureGeneration > 0 && this.wantsMicPassthrough() !== previouslyRouted) await this.reconcileMicDemand();
  }

  private needsMicrophone(settings: AudioSettings = this.settings) {
    // Until the user chooses a Direct endpoint, meters alone must never
    // open an unrelated browser mic. Explicit local recording still works.
    return this.wantsMicPassthrough(settings) || settings.monitorMicToHeadphones || this.recorderLeases > 0 ||
      (!isDirectMic(settings) && this.meterSubscribers.size > 0);
  }

  private shouldConfigureMic(nextSettings: AudioSettings) {
    const applied = this.micAppliedSettings;
    return (
      !applied ||
      (this.needsMicrophone(nextSettings) && !this.micStream) ||
      this.wantsMicPassthrough(applied) !== this.wantsMicPassthrough(nextSettings) ||
      applied.microphoneDeviceId !== nextSettings.microphoneDeviceId ||
      applied.linux?.token !== this.settings.linux?.token ||
      applied.linux?.input !== this.settings.linux?.input ||
      applied.linux?.defaultInput !== this.settings.linux?.defaultInput ||
      applied.monitorMicToHeadphones !== nextSettings.monitorMicToHeadphones
    );
  }

  private markMicApplied(generation: number) {
    if (generation !== this.configureGeneration || this.disposed) return;
    this.micAppliedSettings = { ...this.settings };
    this.micAppliedVirtualSinkId = this.virtualSinkId;
    this.micAppliedVirtualSinkReady = this.virtualSinkReady;
  }

  private setGainVolume(gain: GainNode, volume: number) {
    const now = gain.context.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setTargetAtTime(Math.max(0.0001, volume), now, 0.02);
  }

  private applyMicVolumes() {
    if (this.direct?.micGain) {
      this.setBusGain(this.direct.micGain, this.settings.micPassthrough ? this.micVolumeFor(this.virtualContext) : 0);
    }
    for (const node of this.micNodes) {
      const volume = this.micVolumeFor(node.context);
      if (!node.raw) {
        this.setBusGain(node.gain, volume);
        continue;
      }
      this.setMixGain(node.gain, this.monitorBypass ? 0 : volume, volume);
      this.setMixGain(node.raw.gain, this.monitorBypass ? volume : 0, volume);
    }
  }

  /** Crossfade for hold-to-bypass; a muted route still drops to zero at once. */
  private setMixGain(gain: GainNode, target: number, volume: number) {
    if (volume <= 0) {
      this.setBusGain(gain, 0);
      return;
    }
    const now = gain.context.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setTargetAtTime(target, now, 0.01);
  }

  private micVolumeFor(context: AudioContext) {
    return context === this.monitorContext
      ? (this.settings.micMonitorMuted ? 0 : this.settings.micMonitorVolume)
      : (this.settings.micVirtualMuted ? 0 : this.settings.micVirtualVolume);
  }

  private async setSink(context: AudioContext, deviceId: string, fallbackToDefault: boolean): Promise<"selected" | "fallback" | "failed"> {
    const maybeContext = context as AudioContext & { setSinkId?: (sinkId: string) => Promise<void> };
    if (!maybeContext.setSinkId) return deviceId === "" ? "selected" : "failed";
    try {
      await maybeContext.setSinkId(deviceId);
      return "selected";
    } catch (error) {
      console.warn("Audio output device switch failed", error);
      if (deviceId && fallbackToDefault) {
        try {
          await maybeContext.setSinkId("");
          return "fallback";
        } catch (fallbackError) {
          console.warn("Audio output fallback to system default failed", fallbackError);
        }
      }
      return "failed";
    }
  }

  private async applyMonitorSink(generation: number, missing = false) {
    const requestedDeviceId = normalizeSelectableDeviceId(this.settings.monitorDeviceId);
    // Chromium leaves a context on an output that has gone. There resume()
    // never settles, and selecting the same ID again succeeds without doing
    // anything. Only another sink revives it. Don't try the missing one first:
    // Chromium would then reject it for a few more seconds after it comes back.
    const other = this.settings.cableConflict;
    const linux = this.settings.linux;
    const id = missing ? "" : linux?.output ?? requestedDeviceId;
    const blocked = linux ? !id : id ? id === other?.deviceId : other?.isDefault;
    const result = blocked ? "failed" : await this.setSink(this.monitorContext, id, !linux && !missing && !other?.isDefault);
    // Monitoring can keep a speaker open even at zero volume. A missing
    // headset must not fall back to the other half of the same cable.
    const cableConflict = result === "failed" && !linux && (blocked || other?.isDefault);
    if (result === "failed" && (linux || missing || cableConflict) && generation === this.configureGeneration) {
      await this.selectSilentSink(this.monitorContext);
    }
    if (missing) this.resumeRetainedOutput(this.monitorContext);
    if (generation !== this.configureGeneration || this.disposed) return;
    this.monitorSinkReady = result !== "failed";
    const sinkId = (this.monitorContext as { sinkId?: unknown }).sinkId;
    this.setMonitorDeviceStatus({
      state: result === "failed" ? "unavailable" : missing ? "fallback" : result,
      ...(cableConflict && { cableConflict: true }),
      requestedDeviceId,
      activeDeviceId: typeof sinkId === "string" ? sinkId : ""
    });
  }

  private disconnectLinuxMix() {
    if (!this.linuxTap) return;
    this.linuxTap.port.onmessage = null;
    this.linuxTap.port.close();
    this.linuxBus?.disconnect(this.linuxTap);
    this.linuxTap = undefined;
  }

  private async openLinuxMix() {
    const token = this.settings.linux?.token;
    if (!token || !this.virtualSinkId || !this.linuxBus) return "failed";
    try {
      this.linuxModule ??= this.virtualContext.audioWorklet.addModule(new URL("./linuxMixWorklet.js", import.meta.url));
      await this.linuxModule;
      if (this.disposed || token !== this.settings.linux?.token) return "failed";
      if (!this.linuxTap) {
        const tap = new AudioWorkletNode(this.virtualContext, "sounddeck-linux-mix", {
          numberOfOutputs: 0, channelCount: 2, channelCountMode: "explicit"
        });
        tap.port.onmessage = ({ data }) => {
          if (this.linuxTap !== tap || !this.virtualSinkReady) return tap.port.postMessage(null);
          void window.sounddeck.sendLinuxMix(token, data).catch(() => {}).finally(() => tap.port.postMessage(null));
        };
        tap.onprocessorerror = () => {
          if (tap !== this.linuxTap || this.disposed) return;
          this.disconnectLinuxMix();
          this.setVirtualOutputStatus("unavailable");
          this.applyBusVolumes();
          this.connectMicRoutes();
        };
        this.linuxBus.connect(tap);
        this.linuxTap = tap;
      }
      return "selected";
    } catch {
      this.linuxModule = undefined;
      return "failed";
    }
  }

  private async openVirtualSink() {
    if (this.linuxBus) return this.openLinuxMix();
    const id = this.virtualSinkId;
    const generation = this.configureGeneration;
    const context = this.virtualContext as AudioContext & { sinkId?: unknown };
    if (!id) {
      if (this.pairedCableOutput && context.sinkId) await this.selectSilentSink();
      return "failed";
    }
    // After a render error Chromium may still list the endpoint and report
    // its old sinkId. Selecting that same ID succeeds without reopening it.
    if (!this.virtualSinkReady && context.sinkId === id) {
      await this.selectSilentSink();
      if (this.disposed || this.virtualSinkId !== id || context.sinkId === id) return "failed";
    }
    const result = await this.setSink(context, id, false);
    if (result !== "selected" || !this.pairedCableOutput || this.virtualSinkReady || !context.getOutputTimestamp ||
        this.disposed || generation !== this.configureGeneration) return result;
    if (await this.confirmCablePlayback(generation)) return "selected";
    if (!this.disposed && generation === this.configureGeneration) {
      // A blocked device can leave resume() pending for a sound sent to both
      // outputs. Let its headphone copy keep playing on the other context.
      await this.selectSilentSink();
      this.resumeRetainedOutput(context);
    }
    return "failed";
  }

  // In exclusive mode another app can own the device even after Chromium
  // resolves setSinkId and resume. Keep the bus muted until Windows has
  // played a frame from this selection. Only do this on open and recovery.
  private async confirmCablePlayback(generation: number) {
    const context = this.virtualContext;
    const start = context.currentTime;
    const deadline = performance.now() + 1000;
    let failed = false;
    const fail = () => { failed = true; };
    context.addEventListener("error", fail);
    try {
      void this.retainOutput(context).catch(fail);
      while (!failed && !this.disposed && generation === this.configureGeneration) {
        if (context.state === "running" && (context.getOutputTimestamp().contextTime ?? 0) > start) return true;
        if (performance.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return false;
    } finally {
      context.removeEventListener("error", fail);
      this.releaseOutput(context);
    }
  }

  private async selectSilentSink(audio = this.virtualContext) {
    // AudioContext.setSinkId is Chromium-specific. The direct graph also has
    // no edge to the destination, even if a driver rejects the silent sink.
    const context = audio as AudioContext & { sinkId?: unknown; setSinkId?: (sink: { type: "none" }) => Promise<void> };
    if (typeof context.sinkId === "object" && context.sinkId !== null) return;
    try {
      await context.setSinkId?.({ type: "none" });
    } catch (error) {
      console.warn("Could not select a silent audio context", error);
    }
  }

  private async restoreLatestSinks() {
    while (!this.disposed) {
      const generation = this.configureGeneration;
      await Promise.all([this.applyMonitorSink(generation), this.syncMicChainSink()]);
      if (this.disposed) return;
      if (generation !== this.configureGeneration) continue;
      if (isDirectMic(this.settings)) {
        await this.selectSilentSink();
        if (generation !== this.configureGeneration) continue;
        return;
      }
      if (this.disarming) return;
      const virtualSinkResult = await this.openVirtualSink();
      if (this.disposed) return;
      if (generation !== this.configureGeneration) continue;
      this.setVirtualOutputStatus(virtualSinkResult === "selected" ? "selected" : "unavailable");
      this.applyBusVolumes();
      this.connectMicRoutes();
      return;
    }
  }

  private hasDirectEndpoint() {
    return isDirectMic(this.settings) && Boolean(this.settings.directMicEndpointId);
  }

  private microphoneId() {
    return this.hasDirectEndpoint() ? this.settings.directMicEndpointId! : normalizeSelectableDeviceId(this.settings.microphoneDeviceId);
  }

  private selectVirtualRoute(settings: EngineSettings, virtualSinkId: string) {
    const direct = isDirectMic(settings);
    const changedBackend = direct !== isDirectMic(this.settings);
    const endpointId = direct ? settings.directMicEndpointId || "" : "";
    const changedEndpoint = endpointId !== (this.direct?.endpointId ?? "");
    if (this.linuxBus && (this.settings.linux?.token !== settings.linux?.token || !virtualSinkId)) {
      this.disconnectLinuxMix();
    }
    this.settings = settings;
    this.virtualSinkId = direct ? "" : virtualSinkId;
    if (this.virtualSinkId !== (this.deviceStatus.virtualOutput?.deviceId ?? "")) {
      this.setVirtualOutputStatus("connecting");
      if (!changedBackend && this.micStream) this.connectMicRoutes();
    }
    if (changedBackend || changedEndpoint) {
      this.micAppliedSettings = undefined;
      this.micConfigureGeneration++;
      this.pendingMicConfiguration = undefined;
      const previous = this.direct;
      this.direct = undefined;
      previous?.dispose();
      this.runDirectClips(false);
      this.stopMic();
      this.micChain?.reset();
      if (changedBackend) {
        if (direct) this.virtualBus.disconnect(this.virtualContext.destination);
        else {
          // The previous physical sink may still be selected if the driver
          // refused the silent sink. Reconnect only at zero gain.
          this.setBusGain(this.virtualBus, 0);
          this.virtualBus.connect(this.virtualContext.destination);
        }
      }
      if (previous && !endpointId) this.disarming = "required";
      if (direct) this.cableCaptureDemand = null;
    }
    if (endpointId) {
      this.disarming = undefined;
      this.direct ??= new DirectMicBridge(endpointId, this.virtualBus,
        () => { void this.syncDirectRoute(); }, () => this.resetDirectFilters(),
        () => { void this.restartClipClock(); });
    }
    const work = this.direct ? this.configureDirect() : this.releaseDirectMic();
    return direct && changedBackend ? Promise.all([work, this.selectSilentSink()]) : work;
  }

  private async configureDirect() {
    const bridge = this.direct!;
    // A new setting can arrive while the recorder's worklets are loading.
    do {
      await bridge.configure(directMicConfig(this.settings, this.recorderLeases > 0 || this.meterSubscribers.size > 0));
      if (this.disposed || bridge !== this.direct) return;
      await this.syncDirectRoute();
    } while (bridge === this.direct && bridge.busy);
  }

  private releaseDirectMic() {
    // Never open a browser capture of a still-replaced signal. Share the
    // pending release, but allow a failed release to be retried.
    if (this.disarming !== "required") return this.disarming;
    const work: Promise<void> = window.sounddeck.configureDirectMic({
      active: false, endpointId: "", referenceId: "", capture: false, lease: false,
      echoCancellation: false, voice: false, clips: false
    }).then((status) => {
      if (status.state !== "off") throw new Error("Could not release the direct microphone.");
      if (this.disarming === work) this.disarming = undefined;
    }).catch((error) => {
      if (this.disarming === work && !this.disposed) {
        this.disarming = "required";
        this.setVirtualOutputStatus("unavailable");
        this.setMicrophoneDeviceStatus({ state: "unavailable", requestedDeviceId: this.microphoneId(), activeDeviceId: "" });
      }
      throw error;
    });
    this.disarming = work;
    return work;
  }

  private runDirectClips(enabled: boolean) {
    if (this.directClipsRunning === enabled) return;
    this.directClipsRunning = enabled;
    if (enabled) {
      void this.retainOutput(this.virtualContext).catch((error) => {
        if (!this.disposed) console.warn("Could not start the direct soundboard output", error);
      });
    } else {
      this.releaseOutput(this.virtualContext);
    }
  }

  private async restartClipClock() {
    if (!this.directClipsRunning || this.disposed) return;
    try {
      // Keep the current voices and output references. A mute or route
      // change during suspension may have released the last reference.
      await this.virtualContext.suspend();
      if (!this.disposed && this.outputUsers.has(this.virtualContext)) await this.virtualContext.resume();
    } catch (error) {
      if (!this.disposed) console.warn("Could not resume the direct soundboard output", error);
    }
  }

  private resetDirectFilters() {
    this.micChain?.reset();
    this.micChain?.apply(this.settings);
    this.refreshChainStatus();
  }

  private async syncDirectRoute() {
    const bridge = this.direct;
    if (!bridge || bridge.busy || this.disposed) return;
    this.runDirectClips(bridge.wantsClips);
    this.applyBusVolumes();
    this.setProcessingStatus({ echoCancellation: bridge.echoCancellation });
    if (!bridge.wantsCapture) {
      bridge.detach();
      this.disconnectMicRoutes();
      if (this.recorderLeases === 0) this.disposeMicChain();
      else this.micChain?.reset();
    } else {
      await this.ensureMicChain();
      if (this.disposed || bridge !== this.direct || !bridge.wantsCapture) return;
      const chain = this.micChain;
      if (chain) {
        try {
          chain.apply(this.settings);
          await bridge.attach(chain, this.settings.micVirtualVolume);
        } catch (error) {
          if (chain !== this.micChain) return;
          console.warn("Direct microphone processing could not be started", error);
          bridge.detach();
        }
        if (chain !== this.micChain || bridge !== this.direct || !bridge.wantsCapture) return;
        this.micChainFailed = !bridge.micReady;
      }
      this.connectMicRoutes();
      this.applyMicVolumes();
    }
    const open = bridge.micReady && bridge.live;
    this.setMicrophoneDeviceStatus({
      state: open ? "selected" : !bridge.available || (bridge.wantsCapture && !bridge.micReady) ? "unavailable" : "closed",
      requestedDeviceId: bridge.endpointId,
      activeDeviceId: open ? bridge.endpointId : ""
    });
    this.refreshChainStatus();
  }

  private async configureMic(configureGeneration: number, preacquired?: MediaStream) {
    if (this.hasDirectEndpoint() || this.disarming || this.disposed) {
      preacquired?.getTracks().forEach((track) => track.stop());
      return;
    }
    const work = this.applyMicConfiguration(configureGeneration, preacquired);
    this.pendingMicConfiguration = work;
    try {
      await work;
    } finally {
      if (this.pendingMicConfiguration === work) this.pendingMicConfiguration = undefined;
    }
  }

  private async applyMicConfiguration(configureGeneration: number, preacquired?: MediaStream) {
    this.micAppliedSettings = undefined;
    const generation = this.micConfigureGeneration + 1;
    this.micConfigureGeneration = generation;
    this.stopMic(generation);
    if (!this.needsMicrophone()) {
      preacquired?.getTracks().forEach((track) => track.stop());
      this.disposeMicChain();
      this.setProcessingStatus({ echoCancellation: "disabled" });
      this.refreshChainStatus();
      this.markMicApplied(configureGeneration);
      return;
    }
    const microphoneDeviceId = normalizeSelectableDeviceId(this.settings.microphoneDeviceId);
    const linux = this.settings.linux;
    if (linux && !linux.input) {
      preacquired?.getTracks().forEach(track => track.stop());
      this.setMicrophoneDeviceStatus({ state: "unavailable", requestedDeviceId: microphoneDeviceId, activeDeviceId: "" });
      return;
    }
    const constraints: MediaStreamConstraints = {
      audio: makeMicrophoneConstraints(linux?.input ?? microphoneDeviceId, { echoCancellation: this.settings.echoCancellationEnabled })
    };
    let stream: MediaStream;
    let usedFallback = false;
    if (preacquired) {
      stream = preacquired;
    } else {
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
      } catch (error) {
        if (generation !== this.micConfigureGeneration || !this.needsMicrophone()) return;
        if (linux || !microphoneDeviceId) {
          console.warn("Microphone passthrough failed", error);
          this.setMicrophoneOpenFailure(microphoneDeviceId, error);
          return;
        }
        console.warn("Selected microphone failed; retrying with system default", error);
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: makeMicrophoneConstraints("", { echoCancellation: this.settings.echoCancellationEnabled })
          });
          usedFallback = true;
        } catch (fallbackError) {
          if (generation !== this.micConfigureGeneration || !this.needsMicrophone()) return;
          console.warn("Microphone passthrough fallback failed", fallbackError);
          this.setMicrophoneOpenFailure(microphoneDeviceId, fallbackError);
          return;
        }
      }
    }

    if (generation !== this.micConfigureGeneration || configureGeneration !== this.configureGeneration || this.disposed || !this.needsMicrophone()) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    const track = stream.getAudioTracks?.()[0] ?? stream.getTracks()[0];
    // An unconstrained capture can resolve to the recording end of the
    // cable we're feeding. Check the actual track, including retries.
    if ((linux && (!track?.label || isSoundDeckInput(track.label))) ||
        (this.pairedCableOutput && isCableCapture(track?.label || "", this.pairedCableOutput))) {
      stream.getTracks().forEach(item => item.stop());
      this.setMicrophoneDeviceStatus({
        state: "unavailable", requestedDeviceId: microphoneDeviceId, activeDeviceId: "", cableLoopback: true
      });
      return;
    }
    this.micStream = stream;
    track?.addEventListener?.("ended", () => {
      if (generation !== this.micConfigureGeneration || this.disposed || !this.needsMicrophone()) return;
      void this.configureMic(this.configureGeneration);
    });
    this.setMicrophoneDeviceStatus({
      state: usedFallback ? "fallback" : "selected",
      requestedDeviceId: microphoneDeviceId,
      activeDeviceId: track?.getSettings?.().deviceId ?? ""
    });
    if (preacquired) {
      const updatedInPlace = await this.applyEchoCancellationConstraint();
      if (generation !== this.micConfigureGeneration || this.disposed || !this.needsMicrophone()) return;
      if (!updatedInPlace) {
        await this.configureMic(configureGeneration);
        return;
      }
    }
    this.updateEchoCancellationStatus(stream);

    // Reopening already interrupts the audio, so a chain nothing needs can go now.
    if (!this.chainWanted()) this.disposeMicChain();
    await this.syncMicChain();
    if (generation !== this.micConfigureGeneration || configureGeneration !== this.configureGeneration || this.disposed || !this.needsMicrophone()) return;
    this.markMicApplied(configureGeneration);
  }

  private async retryPreferredMicrophone(defaultChanged = false) {
    if (this.disposed || !this.needsMicrophone()) return;
    const microphoneState = this.deviceStatus.microphone.state;
    if (microphoneState === "unavailable" ||
        (defaultChanged && (microphoneState === "fallback" || !this.deviceStatus.microphone.requestedDeviceId))) {
      await this.configureMic(this.configureGeneration);
      return;
    }
    if (microphoneState !== "fallback") return;
    const probeGeneration = this.micConfigureGeneration;
    const requested = normalizeSelectableDeviceId(this.settings.microphoneDeviceId);
    if (requested === "") return;
    let probeStream: MediaStream;
    try {
      probeStream = await navigator.mediaDevices.getUserMedia({
        audio: makeMicrophoneConstraints(requested, { echoCancellation: this.settings.echoCancellationEnabled })
      });
    } catch (error) {
      console.warn("Selected microphone is still unavailable", error);
      return;
    }
    if (
      probeGeneration !== this.micConfigureGeneration ||
      this.disposed ||
      !this.needsMicrophone() ||
      requested !== normalizeSelectableDeviceId(this.settings.microphoneDeviceId)
    ) {
      probeStream.getTracks().forEach((track) => track.stop());
      return;
    }
    await this.configureMic(this.configureGeneration, probeStream);
  }

  private stopMic(generation = this.micConfigureGeneration) {
    this.disconnectMicRoutes();
    // The chain outlives a reopen so a recording keeps a stable stream across device changes.
    this.micChain?.setSource(undefined);
    this.micStream?.getTracks().forEach((track) => track.stop());
    this.micStream = undefined;
    this.setProcessingStatus({ echoCancellation: "disabled" });
    this.refreshChainStatus();
    if (generation === this.micConfigureGeneration) {
      this.setMicrophoneDeviceStatus({
        state: "closed",
        requestedDeviceId: this.microphoneId(),
        activeDeviceId: ""
      });
    }
  }

  private async applyEchoCancellationConstraint() {
    const stream = this.micStream;
    const track = stream?.getAudioTracks?.()[0] ?? stream?.getTracks()[0];
    if (!track || !track.applyConstraints) return false;
    const microphoneDeviceId = normalizeSelectableDeviceId(this.settings.microphoneDeviceId);
    try {
      await track.applyConstraints(makeMicrophoneConstraints(this.settings.linux?.input ?? microphoneDeviceId, {
        echoCancellation: this.settings.echoCancellationEnabled
      }));
      if (stream !== this.micStream) return false;
      const actual = track.getSettings?.().echoCancellation;
      if (typeof actual === "boolean" && actual !== this.settings.echoCancellationEnabled) return false;
      this.setProcessingStatus({ echoCancellation: this.settings.echoCancellationEnabled ? "active" : "disabled" });
      return true;
    } catch (error) {
      console.warn("Echo cancellation update failed; reopening the microphone", error);
      return false;
    }
  }

  private updateEchoCancellationStatus(stream: MediaStream) {
    if (!this.settings.echoCancellationEnabled) {
      this.setProcessingStatus({ echoCancellation: "disabled" });
      return;
    }
    const track = stream.getAudioTracks?.()[0] ?? stream.getTracks()[0];
    const actual = track?.getSettings?.().echoCancellation;
    this.setProcessingStatus({ echoCancellation: actual === false ? "unavailable" : "active" });
  }

  private chainWanted() {
    if (this.direct) return this.direct.wantsCapture;
    // Without an output route the raw meter has no running context. In that
    // case the processing chain supplies the meters just as it does for recording.
    const metersOnly = this.meterSubscribers.size > 0 && !this.settings.monitorMicToHeadphones &&
      !(this.wantsMicPassthrough() && this.virtualSinkReady);
    return activeMicChainCount(this.settings) > 0 || this.recorderLeases > 0 || metersOnly;
  }

  /**
   * Bring the filter chain and the mic routes in line with the current settings: build the chain
   * the first time a filter is switched on and update it in place afterwards. Once built it stays
   * up while the mic is open, so switching the last filter off and on again (say, noise
   * suppression from a Stream Deck key) never reroutes the mic. It's dropped when the mic closes.
   */
  private async syncMicChain() {
    if (this.micStream && this.chainWanted() && !this.micChain) {
      await this.ensureMicChain();
    }
    if (this.disposed || this.direct) return;
    const chain = this.micChain;
    if (chain && !this.micStream && this.recorderLeases === 0) {
      this.micChain = undefined;
      this.connectMicRoutes();
      chain.dispose();
    } else if (chain) {
      chain.setSource(this.micStream);
      chain.apply(this.settings);
      this.connectMicRoutes();
    } else {
      this.connectMicRoutes();
    }
    this.refreshChainStatus();
  }

  private ensureMicChain() {
    if (this.micChain) return;
    this.micChainCreating ??= this.createMicChain().finally(() => {
      this.micChainCreating = undefined;
    });
    this.refreshChainStatus();
    return this.micChainCreating;
  }

  // A running filter can outlive a change of either the Windows speaker or
  // the mic route. Keep its hardware clock whenever the speaker is usable.
  private async syncMicChainSink() {
    this.syncCableFilterTimers();
    const context = this.micChain?.context;
    if (!context) return;
    // Chromium resolves setSinkId before restarting the clock. Another switch
    // during that gap can leave the filter suspended until the mic is closed.
    if (context.state === "suspended") {
      const deadline = performance.now() + 500;
      while (context.state === "suspended" && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
        if (this.disposed || context !== this.micChain?.context) return;
      }
      if (context.state === "suspended") void context.resume().catch(() => undefined);
    }
    if (needsSilentMicSink(this.settings)) return this.selectSilentSink(context);
    if (typeof (context as { sinkId?: unknown }).sinkId === "object") return this.setSink(context, "", false);
  }

  // Windows can throttle a silent context while minimized. A filter chain
  // stays in the mic path even after the last filter is switched off.
  private syncCableFilterTimers() {
    const active = Boolean(this.settings.cableConflict?.isDefault && this.micChain && this.micStream);
    if (active === this.cableFilterTimers) return;
    this.cableFilterTimers = active;
    void window.sounddeck.setCableFilterTimers(active).catch(() => undefined);
  }

  private async createMicChain() {
    this.micChainFailed = false;
    let chain: MicChain;
    const silentSink = needsSilentMicSink(this.settings);
    try {
      chain = await MicChain.create(() => this.refreshChainStatus(), silentSink);
    } catch (error) {
      console.warn("Microphone filters could not be started", error);
      this.micChainFailed = true;
      return;
    }
    if (this.disposed || this.micChain || (!this.micStream && !this.direct) || !this.chainWanted()) {
      chain.dispose();
      return;
    }
    chain.setMetering(this.meterSubscribers.size > 0);
    this.micChain = chain;
    if (silentSink !== needsSilentMicSink(this.settings)) await this.syncMicChainSink();
  }

  private disposeMicChain() {
    const chain = this.micChain;
    this.micChain = undefined;
    chain?.dispose();
  }

  private refreshChainStatus() {
    this.syncCableFilterTimers();
    const open = Boolean(this.micStream || this.direct?.wantsCapture);
    const chain = this.direct && this.micChainFailed ? undefined : this.micChain;
    const chainState: MicrophoneProcessingStatus["filterChain"] = !open
      ? "standby"
      : chain
        ? "active"
        : this.micChainFailed && !this.micChainCreating
          ? "unavailable"
          : "loading";
    this.setProcessingStatus({
      filterChain: activeMicChainCount(this.settings) > 0 ? chainState : "disabled",
      noiseSuppression: !this.settings.noiseSuppressionEnabled
        ? "disabled"
        : chainState === "active"
          ? chain?.noiseSuppressionState ?? "loading"
          : chainState,
      latencyMs: open && chain ? Math.round(chain.latencyMs * 10) / 10 : 0
    });
  }

  /** Route the processed mic (or the raw mic when no filter is on) to headphones and the virtual mic. */
  private connectMicRoutes() {
    this.micAppliedVirtualSinkReady = this.virtualSinkReady;
    const stream = this.micStream || this.direct?.micReady ? this.micChain?.destination.stream ?? this.micStream : undefined;
    // Microphone routes are independent of the soundboard's output toggles.
    const contexts: AudioContext[] = [];
    if (stream && this.settings.monitorMicToHeadphones) contexts.push(this.monitorContext);
    if (stream && this.wantsMicPassthrough() && this.virtualSinkReady) contexts.push(this.virtualContext);
    const unchanged =
      stream === this.micRoutedStream &&
      contexts.length === this.micNodes.length &&
      this.micNodes.every((route) => contexts.includes(route.context));
    if (unchanged) return;
    // Starting or stopping a cable client must not interrupt a live headphone monitor.
    this.disconnectMicRoutes(stream === this.micRoutedStream ? contexts : []);
    if (!stream) return;
    this.micRoutedStream = stream;
    for (const context of contexts) {
      if (this.micNodes.some((route) => route.context === context)) continue;
      const source = context.createMediaStreamSource(stream);
      const gain = context.createGain();
      gain.gain.value = this.micVolumeFor(context);
      source.connect(gain).connect(context === this.virtualContext && this.linuxBus ? this.linuxBus : context.destination);
      this.micNodes.push({ source, gain, context });
      void this.retainOutput(context).catch((error) => {
        if (!this.disposed) console.warn("Could not resume microphone output", error);
      });
    }
    this.applyMonitorBypass();
  }

  private disconnectMicRoutes(keep: AudioContext[] = []) {
    if (this.meterFallback && !keep.includes(this.meterFallback.route.context)) {
      this.meterFallback.route.source.disconnect(this.meterFallback.analyser);
      this.meterFallback = undefined;
    }
    this.micNodes = this.micNodes.filter((node) => {
      if (keep.includes(node.context)) return true;
      node.source.disconnect();
      node.gain.disconnect();
      node.raw?.source.disconnect();
      node.raw?.gain.disconnect();
      this.releaseOutput(node.context);
      return false;
    });
    if (!this.micNodes.length) this.micRoutedStream = undefined;
  }

  private applyMonitorBypass() {
    const route = this.micNodes.find((node) => node.context === this.monitorContext);
    if (route && this.monitorBypass && !route.raw && this.micChain && (this.micStream || this.direct?.micReady)) {
      const source = this.monitorContext.createMediaStreamSource(this.micStream ?? this.micChain.rawStream);
      const gain = this.monitorContext.createGain();
      gain.gain.value = 0;
      source.connect(gain).connect(this.monitorContext.destination);
      route.raw = { source, gain };
    }
    this.applyMicVolumes();
  }

  private emitMeters() {
    let reading: MicMeterReading | null = null;
    if ((this.micStream || this.direct?.micReady) && this.micChain) reading = this.micChain.readMeters();
    else if (this.micStream && this.micNodes[0]) {
      // Without a chain the mic goes straight to the routes, so in and out are the same signal.
      const route = this.micNodes[0];
      if (this.meterFallback?.route !== route) {
        const analyser = route.context.createAnalyser();
        analyser.fftSize = 2048;
        route.source.connect(analyser);
        this.meterFallback = { analyser, route, buffer: new Float32Array(2048) };
      }
      const level = analyserPeakDb(this.meterFallback.analyser, this.meterFallback.buffer);
      reading = { inputDb: level, outputDb: level, gainReductionDb: {} };
    }
    for (const subscriber of this.meterSubscribers) subscriber(reading);
  }

  private stopMeters() {
    if (this.meterTimer !== undefined) clearInterval(this.meterTimer);
    this.meterTimer = undefined;
    this.meterSubscribers.clear();
  }

  private setProcessingStatus(patch: Partial<MicrophoneProcessingStatus>) {
    const next = { ...this.processingStatus, ...patch };
    const current = this.processingStatus;
    if (
      next.echoCancellation === current.echoCancellation &&
      next.noiseSuppression === current.noiseSuppression &&
      next.filterChain === current.filterChain &&
      next.latencyMs === current.latencyMs
    ) return;
    this.processingStatus = next;
    this.processingStatusCallback(next);
  }

  private setMicrophoneOpenFailure(requestedDeviceId: string, error: unknown) {
    this.setMicrophoneDeviceStatus({
      state: "unavailable",
      requestedDeviceId,
      activeDeviceId: "",
      ...(isMicrophonePermissionError(error) ? { permissionDenied: true } : {})
    });
  }

  private setMicrophoneDeviceStatus(status: AudioDeviceStatus["microphone"]) {
    const current = this.deviceStatus.microphone;
    if (
      status.state === current.state &&
      status.cableLoopback === current.cableLoopback &&
      status.permissionDenied === current.permissionDenied &&
      status.requestedDeviceId === current.requestedDeviceId &&
      status.activeDeviceId === current.activeDeviceId
    ) return;
    this.deviceStatus = { ...this.deviceStatus, microphone: status };
    this.deviceStatusCallback(this.deviceStatus);
  }

  private setMonitorDeviceStatus(status: AudioDeviceStatus["monitor"]) {
    const current = this.deviceStatus.monitor;
    if (
      status.state === current.state &&
      status.cableConflict === current.cableConflict &&
      status.requestedDeviceId === current.requestedDeviceId &&
      status.activeDeviceId === current.activeDeviceId
    ) return;
    this.deviceStatus = { ...this.deviceStatus, monitor: status };
    this.deviceStatusCallback(this.deviceStatus);
  }

  private fadeVoice(voice: ActiveVoice, fadeSeconds: number) {
    for (const chain of voice.effects) {
      if (chain.reverb?.bus) {
        chain.fadeEndsAt = chain.source.context.currentTime + fadeSeconds;
        this.joinableReverbs.delete(chain.reverb.bus);
        if (fadeSeconds > 0.03 && chain.reverb.bus.users.size > 1) this.balanceReverb(chain.reverb.bus, true);
      }
    }
    voice.gains.forEach((gain) => {
      const now = gain.context.currentTime;
      const currentGain = Math.max(0.0001, gain.gain.value);
      gain.gain.cancelScheduledValues(now);
      if (fadeSeconds > 0) {
        gain.gain.setValueAtTime(currentGain, now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + fadeSeconds);
      }
      else gain.gain.setValueAtTime(0.0001, now);
    });
    const delayMs = fadeSeconds * 1000 + 20;
    // A disconnected device can leave the playback timestamp frozen.
    const deadline = performance.now() + delayMs + 250;
    const finish = () => {
      // currentTime is the render position. Suspending drops queued frames,
      // so keep the final copy alive until the sink plays its fade.
      for (const chain of voice.effects) {
        const bus = chain.reverb?.bus;
        if (!bus || bus.users.size !== 1 || chain.fadeEndsAt === undefined) continue;
        const context = chain.source.context as AudioContext;
        if (this.disposed || context.state !== "running" || performance.now() >= deadline) continue;
        const played = context.getOutputTimestamp?.().contextTime;
        if (played !== undefined && played < chain.fadeEndsAt) {
          voice.cleanupHandle = window.setTimeout(finish, 20);
          return;
        }
      }
      voice.cleanupHandle = undefined;
      this.cleanupVoice(voice);
      this.removeTail(voice.soundId, voice.id);
    };
    voice.cleanupHandle = window.setTimeout(finish, delayMs);
  }

  private finishVoice(soundId: string, voice: ActiveVoice, ended?: AudioBufferSourceNode) {
    if (voice.cleanupHandle !== undefined || voice.cleanedUp) return;
    this.removeVoice(soundId, voice.id);
    this.addTail(soundId, voice);
    const cleanup = () => {
      this.cleanupVoice(voice);
      this.removeTail(soundId, voice.id);
    };
    const tailMs = this.effectTailMs(voice.effects);
    const other = ended && voice.sources.find((source) => source !== ended);
    // The devices render independently. Start the effect tail after both
    // sources finish, with a fallback if the other device stops rendering.
    if (!other) return this.scheduleTailCleanup(voice, cleanup);
    const timer = window.setTimeout(cleanup, Math.max(OUTPUT_TIMEOUT_MS, tailMs));
    voice.cleanupHandle = timer;
    other.onended = () => {
      if (voice.cleanupHandle !== timer) return;
      window.clearTimeout(timer);
      this.scheduleTailCleanup(voice, cleanup);
    };
  }

  private addTail(soundId: string, voice: ActiveVoice) {
    this.tails.set(soundId, [...(this.tails.get(soundId) || []), voice]);
  }

  private removeTail(soundId: string, voiceId: string) {
    const remaining = (this.tails.get(soundId) || []).filter((voice) => voice.id !== voiceId);
    if (remaining.length) this.tails.set(soundId, remaining);
    else this.tails.delete(soundId);
  }

  private stopTails(soundId: string, stopFadeSeconds?: number) {
    for (const voice of this.tails.get(soundId) || []) {
      if (!this.disposed && voice.releaseFadeEndsAt !== undefined) {
        // A released voice is still audible during its fade. Stops may
        // shorten that fade, but must neither cut it nor extend its deadline.
        const remaining = Math.max(0, (voice.releaseFadeEndsAt - performance.now()) / 1000);
        // Repeated stops must not postpone cleanup by restarting the timer.
        if (stopFadeSeconds === undefined || remaining <= stopFadeSeconds) continue;
      } else if (this.disposed || stopFadeSeconds === undefined || !voice.effects.some((chain) => chain.reverb)) {
        this.cleanupVoice(voice);
        this.removeTail(soundId, voice.id);
        continue;
      }
      // Fade ringing tails alongside playing copies.
      if (voice.cleanupHandle !== undefined) window.clearTimeout(voice.cleanupHandle);
      voice.releaseFadeEndsAt = performance.now() + stopFadeSeconds * 1000;
      this.fadeVoice(voice, stopFadeSeconds);
    }
  }

  private stopAllTails(stopFadeSeconds?: number) {
    for (const tailId of [...this.tails.keys()]) this.stopTails(tailId, stopFadeSeconds);
  }

  private cleanupVoice(voice: ActiveVoice) {
    if (voice.cleanedUp) return;
    voice.cleanedUp = true;
    // Stop looping sources before cancelling the fade's deferred cleanup.
    for (const source of voice.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Already stopped.
      }
    }
    if (voice.cleanupHandle !== undefined) {
      window.clearTimeout(voice.cleanupHandle);
      voice.cleanupHandle = undefined;
    }
    for (const source of voice.sources) {
      this.releaseSource(source);
    }
    voice.stream?.dispose();
    for (const gain of voice.gains) gain.disconnect();
    for (const chain of voice.effects) this.disconnectEffects(chain);
  }

  private releaseSource(source: ClipSource) {
    source.disconnect();
    // A suspended context keeps its last sources alive, and their decoded audio with them.
    if (!(source instanceof ClipStreamNode)) {
      const buffer = source.buffer;
      source.buffer = null;
      if (buffer) this.cache.release(buffer);
    }
    this.releaseOutput(source.context as AudioContext);
  }

  private finishPreviewVoice(voice: PreviewVoice) {
    if (voice.cleanupHandle !== undefined || voice.cleanedUp) return;
    this.scheduleTailCleanup(voice, () => {
      this.cleanupPreviewVoice(voice, false);
      if (this.previewVoice === voice) this.previewVoice = null;
    });
  }

  private cleanupPreviewVoice(voice: PreviewVoice, stopSources: boolean) {
    if (voice.cleanedUp) return;
    voice.cleanedUp = true;
    if (voice.cleanupHandle !== undefined) {
      window.clearTimeout(voice.cleanupHandle);
      voice.cleanupHandle = undefined;
    }
    for (const source of voice.sources) {
      source.onended = null;
      if (stopSources) {
        try {
          source.stop();
        } catch {
          // Already stopped.
        }
      }
      this.releaseSource(source);
    }
    voice.stream?.dispose();
    for (const gain of voice.gains) gain.disconnect();
    for (const chain of voice.effects) this.disconnectEffects(chain);
  }

  private removeVoice(soundId: string, voiceId: string) {
    const remaining = (this.active.get(soundId) || []).filter((voice) => voice.id !== voiceId);
    if (remaining.length) this.active.set(soundId, remaining);
    else this.active.delete(soundId);
    this.emitStatus();
  }

  private emitStatus() {
    const playback = [...this.active.values()].flat().map((voice) => ({
      soundId: voice.soundId,
      startedAt: voice.epochStartedAt,
      duration: voice.clipDuration / voice.rate,
      loop: voice.loop
    }));
    this.statusCallback(this.active.size ? "playing" : "idle", [...this.active.keys()], playback);
    for (const subscriber of this.playbackSubscribers) subscriber();
  }
}
