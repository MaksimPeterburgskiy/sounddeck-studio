import type { NoiseSuppressionModelId } from "./lib/noiseSuppressionModels";
import type { ControlLiveState, ControlSettingsPatch, ControlStatus, RendererControlCommand, RendererControlResult } from "./lib/controlProtocol";
export type { NoiseSuppressionModelId } from "./lib/noiseSuppressionModels";

export type OutputTarget = "monitor" | "virtual" | "both";
export type RetriggerMode = "restart" | "overlap" | "stop";
export type SoundDeckPlatform = "win32" | "darwin" | "linux" | "unknown";
export type VirtualOutputMode = "managed" | "manual";
export type WindowsBackend = "windows-apo" | "windows-vbcable";
export type VirtualBackend = WindowsBackend | "macos-bundled-blackhole" | "linux-managed-pactl" | "linux-managed-pipewire" | "manual";

export interface DirectMicConfig {
  endpointId: string;
  referenceId: string;
  active: boolean;
  capture: boolean;
  voice: boolean;
  clips: boolean;
  echoCancellation: boolean;
  lease: boolean;
}

export interface DirectMicStatus {
  serial?: number;
  muted?: boolean;
  effectUnverified?: boolean;
  state: "off" | "waiting" | "active" | "reconnecting" | "unavailable";
  endpointId: string;
  listening: boolean;
  echoCancellation: "disabled" | "active" | "unavailable";
  message?: string;
}

// 480 interleaved stereo frames at 48 kHz per lane. Only the current
// document can reply to a pending generation/sequence pair.
export interface DirectMicInput {
  generation: number;
  sequence: number;
  /** Host send time, for rejecting queued audio after either Electron process stalls. */
  receivedAtMs?: number;
  samples: Float32Array;
}

export interface DirectMicOutput {
  generation: number;
  sequence: number;
  voice: Float32Array;
  clips: Float32Array;
}

export interface WindowsEndpoint {
  id: string;
  label: string;
  communications: boolean;
}

export type LinuxAudioAction = "check" | "enable" | "disable" | "repair";

export interface LinuxAudioState {
  token?: string;
  disabled?: boolean;
  message?: string;
  defaultInput?: string;
  defaultOutput?: string;
}

export interface WindowsAudioState {
  backend: WindowsBackend;
  endpointId: string;
  placement?: "EFX" | "GFX" | "MFX";
  otherEffects?: "legacy" | "shared";
  microphones: WindowsEndpoint[];
  references: WindowsEndpoint[];
  setupAvailable: boolean;
  cableInstalled: boolean;
  cableReady?: boolean;
  /** Windows identity and friendly name of the base cable's preferred playback device. */
  cableInputId?: string;
  cableInputLabel?: string;
  cableAmbiguous?: boolean;
  cableOpenFailed?: boolean;
  standaloneCable?: boolean;
  armed: boolean;
  otherUser: boolean;
  restart?: boolean;
  restartMessage?: string;
  cableRestart?: boolean;
  audioUnavailable?: boolean;
  scanFailed?: boolean;
  message?: string;
}

export type WindowsAudioAction = "Attach" | "Detach" | "Repair" | "Recover" | "InstallCable" | "RemoveCable" | "UseDirect";
export interface WindowsAudioResult {
  ok: boolean;
  message: string;
  reportId?: number;
  offerCable?: boolean;
  restart?: boolean;
  state?: WindowsAudioState;
}

export interface DirectReport {
  text: string;
  status: "local" | "ready" | "sent" | "failed";
}

export interface SoundEffects {
  pitchEnabled: boolean;
  pitchSemitones: number;
  eq: {
    enabled: boolean;
    lowGainDb: number;
    midGainDb: number;
    highGainDb: number;
  };
  compressor: {
    enabled: boolean;
    thresholdDb: number;
    ratio: number;
    attackMs: number;
    releaseMs: number;
  };
  limiter: {
    enabled: boolean;
    ceilingDb: number;
  };
  reverb: {
    enabled: boolean;
    mix: number;
    decaySec: number;
  };
}

export interface SoundSlot {
  id: string;
  title: string;
  mediaPath: string;
  storedName: string;
  mime: string;
  ext: string;
  size: number;
  duration?: number;
  trimStartSec?: number;
  trimEndSec?: number;
  playbackRate?: number;
  effects?: SoundEffects;
  color: string;
  icon: string;
  /** A file URL in the library's images folder, or a data URL. */
  image?: string;
  volume: number;
  fadeInMs: number;
  fadeOutMs: number;
  loop: boolean;
  soloPlay: boolean;
  retriggerMode: RetriggerMode;
  triggerMode: "tap" | "hold";
  hotkey: string;
  outputTarget: OutputTarget;
  waveform?: number[];
  createdAt: string;
  updatedAt: string;
}

export type SoundDefaults = Pick<SoundSlot,
  "volume" | "fadeInMs" | "fadeOutMs" | "outputTarget" | "triggerMode" | "retriggerMode" | "loop" | "soloPlay"
>;

export interface SoundBoard {
  id: string;
  name: string;
  color: string;
  icon: string;
  switchHotkey?: string;
  createdAt: string;
  updatedAt: string;
  sounds: SoundSlot[];
}

export interface MicHighPassParams {
  frequencyHz: number;
  slope: 12 | 24;
}

export interface MicExpanderParams {
  thresholdDb: number;
  ratio: number;
  attackMs: number;
  holdMs: number;
  releaseMs: number;
  rangeDb: number;
  hysteresisDb: number;
}

export interface MicDeEsserParams {
  frequencyHz: number;
  thresholdDb: number;
  maxReductionDb: number;
  mode: "split" | "wide";
}

export interface MicEqBand {
  enabled: boolean;
  frequencyHz: number;
  gainDb: number;
  q: number;
}

/** Five fixed bands: low shelf, three peaks, high shelf. */
export interface MicEqParams {
  bands: MicEqBand[];
}

export interface MicCompressorParams {
  thresholdDb: number;
  ratio: number;
  kneeDb: number;
  attackMs: number;
  releaseMs: number;
  makeupDb: number;
}

export interface MicLimiterParams {
  ceilingDb: number;
  releaseMs: number;
  lookaheadMs: number;
}

export interface MicGainParams {
  gainDb: number;
}

export interface MicFilterParamsByType {
  highPass: MicHighPassParams;
  expander: MicExpanderParams;
  deEsser: MicDeEsserParams;
  eq: MicEqParams;
  compressor: MicCompressorParams;
  limiter: MicLimiterParams;
  gain: MicGainParams;
}

export type MicFilterType = keyof MicFilterParamsByType;

export type MicFilter = {
  [Type in MicFilterType]: { id: string; type: Type; enabled: boolean; params: MicFilterParamsByType[Type] };
}[MicFilterType];

/**
 * Noise suppression keeps its on/off and attenuation in the top-level settings (the Control API
 * and Stream Deck toggle them), so its chain entry only records where it sits.
 */
export interface MicNoiseSuppressionSlot {
  id: "noise-suppression";
  type: "noiseSuppression";
}

export type MicChainEntry = MicFilter | MicNoiseSuppressionSlot;

export interface AudioSettings {
  micPassthrough: boolean;
  micPassthroughAlwaysOn: boolean;
  echoCancellationEnabled: boolean;
  noiseSuppressionModel: NoiseSuppressionModelId;
  noiseSuppressionEnabled: boolean;
  noiseSuppressionAttenuationDb: number;
  /** Mic filters in processing order. Echo cancellation always runs first, during capture. */
  micChain: MicChainEntry[];
  soundboardToVirtualMic: boolean;
  monitorToHeadphones: boolean;
  monitorMicToHeadphones: boolean;
  micVirtualVolume: number;
  micMonitorVolume: number;
  soundboardVirtualVolume: number;
  soundboardMonitorVolume: number;
  micVirtualMuted: boolean;
  micMonitorMuted: boolean;
  soundboardVirtualMuted: boolean;
  soundboardMonitorMuted: boolean;
  monitorDeviceId: string;
  monitorDeviceLabel: string;
  virtualOutputDeviceId: string;
  virtualOutputMode: VirtualOutputMode;
  virtualBackend: VirtualBackend;
  /** Windows MMDevice IDs. Chromium MediaDeviceInfo IDs are a different namespace. */
  directMicEndpointId?: string;
  directMicReferenceId?: string;
  /** Stable Windows identity of the browser mic used with VB-CABLE. */
  microphoneEndpointId?: string;
  microphoneDeviceId: string;
  microphoneDeviceLabel: string;
  stopAllHotkey: string;
  cycleBoardsHotkey: string;
  /** Master switch for global hotkeys; when off only the toggle hotkey stays live. */
  hotkeysEnabled: boolean;
  toggleHotkeysHotkey: string;
  /** Playback settings assigned to newly imported or recorded sounds. */
  soundDefaults: SoundDefaults;
}

export interface SoundLibrary {
  version: number;
  activeBoardId: string;
  settings: AudioSettings;
  boards: SoundBoard[];
}

export type PreloadSkipReason = "playback" | "direct-mic";

export interface MediaImportResult {
  ok: boolean;
  id?: string;
  title?: string;
  sourcePath: string;
  sourceUrl?: string;
  mediaPath?: string;
  storedName?: string;
  ext?: string;
  mime?: string;
  size?: number;
  reason?: string;
  canceled?: boolean;
}

export interface MediaCropResult {
  ok: boolean;
  reason?: string;
  mediaPath?: string;
  storedName?: string;
  ext?: string;
  mime?: string;
  size?: number;
}

export interface HotkeyBinding {
  inactive?: boolean;
  type: "sound" | "stop-all" | "board" | "cycle-board" | "toggle-hotkeys";
  soundId?: string;
  boardId?: string;
  accelerator: string;
}

export interface HotkeyResult extends HotkeyBinding {
  desktopTrigger?: string;
  ok: boolean;
  reason: string;
}

export interface HotkeyTrigger extends HotkeyBinding {
  pressId?: string;
  /** Set for Control API / Stream Deck commands relayed through the hotkey channel. */
  external?: boolean;
}

export interface HotkeyRelease extends HotkeyBinding {
  pressId: string;
}

export type CorsairState = "unavailable" | "idle" | "connecting" | "connected" | "disconnected";

export interface AppCapabilities {
  platform: SoundDeckPlatform;
  managedVirtualBackend: VirtualBackend;
  managedVirtualMicAvailable: boolean;
  runAtStartupSupported: boolean;
  hotkeys: {
    desktopPortal?: boolean;
    advancedHookAvailable: boolean;
    globalShortcutFallbackAvailable: boolean;
    lastFailureReason: string;
    permissionHelpUrl?: string;
  };
  updateChecksSupported: boolean;
  corsairAvailable: boolean;
}

export type UpdateChannel = "stable" | "beta";

export interface UpdateChannelState {
  /** Explicit user preference; null means the installed version decides. */
  preference: UpdateChannel | null;
  /** Channel implied by the installed version's semver prerelease tag. */
  installedChannel: UpdateChannel;
}

export type UpdateStatus =
  | { state: "checking" }
  | { state: "up-to-date" }
  | { state: "error"; message?: string }
  | { state: "downloading"; version?: string; percent?: number }
  | { state: "ready"; version: string };

export interface StartupSettings {
  supported: boolean;
  enabled: boolean;
  hideOnStartup?: boolean;
  wasOpenedAtLogin?: boolean;
  wasOpenedAsHidden?: boolean;
  status?: string;
  reason?: string;
}

export type WindowState = {
  maximized: boolean;
  fullscreen: boolean;
};

export interface StreamDeckStatus {
  bundledVersion: string;
  installed: boolean;
  installedVersion?: string;
  source: "client" | "manifest" | "unknown";
  updateAvailable: boolean;
}

declare global {
  interface Window {
    sounddeck: {
      loadLibrary: () => Promise<SoundLibrary>;
      onLibraryFlush: (callback: () => void) => () => void;
      saveLibrary: (library: SoundLibrary) => Promise<{ ok: boolean }>;
      exportBoard: (board: SoundBoard) => Promise<{ ok: boolean; canceled?: boolean; reason?: string; filePath?: string; missing?: number }>;
      importBoard: () => Promise<{ ok: boolean; canceled?: boolean; reason?: string; board?: SoundBoard; missing?: number }>;
      revealLibrary: () => Promise<{ ok: boolean }>;
      storeImage: (image: string) => Promise<string>;
      importMedia: (paths: string[]) => Promise<MediaImportResult[]>;
      downloadMedia: (urls: string[], jobId?: string) => Promise<MediaImportResult[]>;
      cancelDownload: (jobId: string) => Promise<{ ok: boolean }>;
      readMedia: {
        (mediaPath: string): Promise<ArrayBuffer>;
        (mediaPath: string, speculative: boolean): Promise<ArrayBuffer | PreloadSkipReason>;
      };
      getMediaSize: (mediaPath: string) => Promise<number>;
      /** Bytes [start, end) of a media file. */
      readMediaRange: (mediaPath: string, start: number, end: number) => Promise<ArrayBuffer>;
      onCableCaptureDemand: (outputLabel: string, callback: (demand: boolean | null) => void) => () => void;
      syncLinuxAudio: (action: LinuxAudioAction) => Promise<LinuxAudioState>;
      onLinuxAudioChange: (callback: () => void) => () => void;
      selectLinuxMonitor: (label: string) => Promise<string | undefined>;
      sendLinuxMix: (token: string, samples: Float32Array) => Promise<void>;
      getWindowsAudio: () => Promise<WindowsAudioState>;
      changeWindowsAudio: (action: WindowsAudioAction, endpointId?: string) => Promise<WindowsAudioResult>;
      directReport: (id: number, send?: boolean) => Promise<DirectReport | null>;
      directReporting: (enabled?: boolean) => Promise<boolean | null>;
      onEffectsChoice: (callback: (endpointId: string) => void) => () => void;
      cancelEffectsChoice: (endpointId: string) => Promise<boolean>;
      configureDirectMic: (config: DirectMicConfig) => Promise<DirectMicStatus>;
      setCableFilterTimers: (active: boolean) => Promise<void>;
      onDirectMicStatus: (callback: (status: DirectMicStatus) => void) => () => void;
      onDirectMicAudio: (callback: (packet: DirectMicInput) => void) => () => void;
      sendDirectMicAudio: (packet: DirectMicOutput) => void;
      getNoiseSuppressionAssets: (model: NoiseSuppressionModelId) => Promise<{ wasm: ArrayBuffer; model: ArrayBuffer }>;
      deleteMedia: (mediaPath: string) => Promise<{ ok: boolean; reason?: string }>;
      cropMedia: (payload: { mediaPath: string; ext: string; startSec: number; endSec: number; rate: number; sampleRate?: number }) => Promise<MediaCropResult>;
      saveRecording: (payload: { title: string; ext: string; bytes: ArrayBuffer }) => Promise<MediaImportResult>;
      registerHotkeys: (bindings: HotkeyBinding[], restart?: boolean) => Promise<HotkeyResult[]>;
      setHotkeyCapture: (active: boolean) => Promise<{ ok: boolean }>;
      openExternal: (url: string) => Promise<{ ok: boolean }>;
      getVersion: () => Promise<string>;
      hasPreloadMemory: () => boolean;
      getPlatformSync: () => SoundDeckPlatform;
      minimizeWindow: () => Promise<void>;
      toggleMaximizeWindow: () => Promise<void>;
      closeWindow: () => Promise<void>;
      getWindowState: () => Promise<WindowState>;
      onWindowState: (callback: (state: WindowState) => void) => () => void;
      getCapabilities: () => Promise<AppCapabilities>;
      getStartupSettings: () => Promise<StartupSettings>;
      setRunAtStartup: (enabled: boolean, options?: { hideOnStartup?: boolean }) => Promise<StartupSettings & { ok: boolean }>;
      getPathForFile: (file: File) => string;
      onHotkeyResults: (callback: (results: HotkeyResult[]) => void) => () => void;
      onHotkeyTrigger: (callback: (binding: HotkeyTrigger) => void) => () => void;
      onHotkeyRelease: (callback: (binding: HotkeyRelease) => void) => () => void;
      getControlSettings: () => Promise<ControlStatus>;
      installStreamDeckPlugin: () => Promise<{ ok: boolean; reason?: "missing-file" | "no-handler" }>;
      getStreamDeckStatus: () => Promise<StreamDeckStatus>;
      setControlSettings: (patch: ControlSettingsPatch) => Promise<ControlStatus>;
      regenerateControlToken: () => Promise<ControlStatus>;
      pushControlAudio: (settings: AudioSettings) => Promise<{ ok: boolean }>;
      pushControlState: (state: Pick<ControlLiveState, "playback">) => Promise<{ ok: boolean }>;
      controlReady: () => Promise<{ ok: boolean }>;
      onControlStatus: (callback: (status: ControlStatus) => void) => () => void;
      onControlCommand: (callback: (command: RendererControlCommand) => RendererControlResult | void | Promise<RendererControlResult | void>) => () => void;
      cancelPendingControlPlayback: (soundId?: string) => void;
      getCorsairStatus: () => Promise<CorsairState>;
      onCorsairStatus: (callback: (state: CorsairState) => void) => () => void;
      onCapturedHotkey: (callback: (key: string) => void) => () => void;
      checkForUpdates: () => Promise<void>;
      installUpdate: () => Promise<void>;
      getUpdateChannel: () => Promise<UpdateChannelState>;
      setUpdateChannel: (channel: UpdateChannel) => Promise<UpdateChannelState>;
      onUpdateStatus: (callback: (status: UpdateStatus) => void) => () => void;
    };
  }
}
