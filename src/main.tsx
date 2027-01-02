import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  AlertCircle,
  ArrowRightLeft,
  AudioLines,
  Download,
  Ear,
  Eye,
  EyeOff,
  FlaskConical,
  FolderOpen,
  Gamepad2,
  GripVertical,
  Headphones,
  Image as ImageIcon,
  Keyboard,
  Link,
  Lock,
  Mic,
  OctagonX,
  Pause,
  Pencil,
  Play,
  Plus,
  Power,
  Radio,
  RefreshCcw,
  RefreshCw,
  RotateCcw,
  Save,
  Scissors,
  Settings,
  ShieldCheck,
  Sparkles,
  Speaker,
  Square,
  Trash2,
  Upload,
  Volume2,
  X,
  Zap
} from "lucide-react";
import { NOISE_SUPPRESSION_LIMIT_STOPS, NOISE_SUPPRESSION_MODELS, NOISE_SUPPRESSION_UNLIMITED_DB, formatNoiseSuppressionLimit, noiseSuppressionSummary } from "./lib/noiseSuppressionModels";
import { analyzeImport, type ApplyAnalysis } from "./lib/importAnalysis";
import { createLibraryPersistence, soundEditMode, type LibraryEdit } from "./lib/libraryPersistence";
import { createAudioControlQueue } from "./lib/audioControlQueue";
import { AudioEngine, disabledMicrophoneProcessingStatus } from "./lib/audioEngine";
import { boardImportError, boardImportedMessage } from "./lib/boardFiles";
import { CONTROL_DEFAULT_PORT } from "./lib/controlProtocol";
import { audioDevicesChanged, beginAudioConfiguration, scheduleCableRetries, soundOutputsUnchanged, trackAudioConfiguration, waitForAudioConfiguration, watchAudioDeviceChanges } from "./lib/controlReadiness";
import { createControlCancellation } from "./lib/controlCancellation";
import { createBoardTriggers, SoundTriggers } from "./lib/soundTriggers";
import type { ControlPlaybackResult, ControlPlaybackVoice, ControlSettingsPatch, ControlStatus } from "./lib/controlProtocol";
import type { AudioDeviceStatus, MicrophoneProcessingStatus, ProcessedMicLease } from "./lib/audioEngine";
import { enumerateAudioDevices, findVirtualAudioCandidates, isSoundDeckInput, linuxDevice, linuxVirtualOutput, getDefaultDeviceLabel, isSelectableMediaDevice, normalizeMonitorDeviceId, normalizeSelectableDeviceId, vbCableCaptureName } from "./lib/devices";
import type { VirtualAudioCandidate } from "./lib/devices";
import { acceleratorLooksReserved, applySoundDefault, formatBytes, formatDuration, getDefaultSoundEffects, makeBoard, nextBoard, normalizeLibrary, normalizeSoundEffects, now, soundEffectsAreActive, soundEffectsAreDefault, soundFromImport } from "./lib/model";
import { hotkeyFallsBackToTap, claimCaptureSlot, eventToToken, formatAccelerator, MODIFIER_TOKENS, getHotkeyBindings, orderTokens, GKEY_PATTERN, sameHotkeyBindings, shouldRetryHotkeys } from "./lib/hotkeys";
import { addSparePadRow, FULL_GRID_PADS, keepPadRows, mountedPads, padAnchorAt, padAnchorTop, padIndexAt, padPosition, padRowCount, samePadLayout, sparePadRows, visiblePadRows } from "./lib/padGrid";
import type { PadLayout, PadRows } from "./lib/padGrid";
import { fitPeaks, makeWaveform } from "./lib/waveform";
import { isMicrophonePermissionError, watchMicrophonePermission } from "./lib/devices";
import { playheadKeyframes } from "./lib/playhead";
import { compressorCurveDb, eqResponseDb, expanderCurveDb, highPassResponseDb, limiterCurveDb } from "./lib/micCurves";
import { activeMicChainCount, addMicFilter, EQ_BAND_FIELDS, EQ_BAND_KINDS, EQ_BAND_LABELS, formatDb, formatParamValue, MIC_FILTER_TYPES, micChainEntryEnabled, micFilterDefinition, micFilterSummary, moveMicChainEntry, removeMicFilter, updateMicFilter } from "./lib/micFilters";
import type { MicParamField } from "./lib/micFilters";
import { installDevBridge } from "./lib/devBridge";
import { dismissPluginUpdate, isPluginUpdateDismissed, pluginInstallError } from "./lib/streamdeckPrompts";
import { TitleBar } from "./titleBar";
import { deleteUnusedMedia, replaceMedia } from "./lib/replaceMedia";
import { cancelTopLevelDrag } from "./lib/drop";
import type { AppCapabilities, AudioSettings, CorsairState, HotkeyBinding, HotkeyResult, MediaImportResult, MicChainEntry, MicEqBand, MicFilter, SoundBoard, SoundDefaults, SoundDeckPlatform, SoundEffects, SoundLibrary, SoundSlot, StartupSettings, StreamDeckStatus, UpdateChannel, UpdateChannelState, UpdateStatus, VirtualBackend } from "./types";
import { SoundPlaybackFields, VolumeControl } from "./soundPlaybackFields";
import { SettingsCard, SettingsNotice, SettingsRow, SettingsRowList, Switch } from "./settingsControls";
import { DirectMicPicker, WindowsAudioSettings, EchoReference, openMicSettings, type WindowsRoute } from "./windowsAudioSettings";
import { applyWindowsAudioState, conflictingCableOutput, createWindowsCableMatcher, isCableCapture, isDirectMic, managedBackendForPlatform, microphoneEndpointId, windowsCableCandidate, windowsCableStatus, type CableOutputConflict, type WindowsAudioScan } from "./lib/windowsAudio";
import type { LinuxAudioAction, LinuxAudioState, WindowsAudioState, WindowsAudioAction, DirectMicStatus } from "./types";
import "./fonts";
import "./styles.css";

installDevBridge();

type View = "board" | "devices" | "settings" | "hotkeys" | "recorder";
type EngineStatus = "idle" | "playing" | "paused";
type UpdateCheckStatus = "idle" | "checking" | "up-to-date" | "error";
type StartupUpdateStatus = "idle" | "saving" | "error";
const defaultAudioDeviceStatus: AudioDeviceStatus = {
  virtualOutput: null,
  microphone: { state: "closed", requestedDeviceId: "", activeDeviceId: "" },
  monitor: { state: "selected", requestedDeviceId: "", activeDeviceId: "" }
};

function getPreferredMicrophoneLabel(inputDevices: MediaDeviceInfo[], requestedDeviceId: string, savedLabel: string) {
  return inputDevices.find((device) => device.deviceId === requestedDeviceId)?.label || savedLabel || "your selected microphone";
}

function getActiveMicrophoneLabel(devices: MediaDeviceInfo[], activeDeviceId: string, defaultInputLabel: string) {
  return devices.find((device) => device.kind === "audioinput" && device.deviceId === activeDeviceId)?.label || defaultInputLabel || "the system default microphone";
}

function getPreferredMonitorLabel(outputDevices: MediaDeviceInfo[], requestedDeviceId: string, savedLabel: string) {
  return outputDevices.find((device) => device.deviceId === requestedDeviceId)?.label || savedLabel || "your selected headphones";
}

function getActiveMonitorLabel(devices: MediaDeviceInfo[], activeDeviceId: string, defaultOutputLabel: string) {
  return devices.find((device) => device.kind === "audiooutput" && device.deviceId === activeDeviceId)?.label || defaultOutputLabel || "the system default output";
}

// The grid previews the drop, but saves and external clients keep the committed order.
function reorderPad(board: SoundBoard, soundId: string, index: number) {
  const from = board.sounds.findIndex((sound) => sound.id === soundId);
  const dest = Math.max(0, Math.min(index, board.sounds.length - 1));
  if (from < 0 || from === dest) return board;
  const sounds = [...board.sounds];
  const [moved] = sounds.splice(from, 1);
  sounds.splice(dest, 0, moved);
  return { ...board, sounds };
}

// Keep the handler stable for memoized pads, but dispatch to the latest committed state.
function useEventCallback<Args extends unknown[]>(handler: (...args: Args) => void) {
  const ref = useRef(handler);
  useLayoutEffect(() => { ref.current = handler; }, [handler]);
  return useCallback((...args: Args) => ref.current(...args), []);
}

function App() {
  const [library, setLibrary] = useState<SoundLibrary | null>(null);
  const libraryRef = useRef<SoundLibrary | null>(null);
  const [view, setView] = useState<View>("board");
  const [selectedSoundId, setSelectedSoundId] = useState<string>("");
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [cableCaptureDemand, setCableCaptureDemand] = useState<boolean | null>(null);
  const [reconnectCall, setReconnectCall] = useState(false);
  const [hotkeyResults, setHotkeyResults] = useState<HotkeyResult[]>([]);
  const [engineStatus, setEngineStatus] = useState<EngineStatus>("idle");
  const [playingIds, setPlayingIds] = useState<string[]>([]);
  const [controlPlayback, setControlPlayback] = useState<ControlPlaybackVoice[]>([]);
  const [microphoneProcessingStatus, setMicrophoneProcessingStatus] = useState<MicrophoneProcessingStatus>(disabledMicrophoneProcessingStatus);
  const [deviceStatus, setDeviceStatus] = useState<AudioDeviceStatus>(defaultAudioDeviceStatus);
  const [systemMicrophoneDenied, setSystemMicrophoneDenied] = useState(false);
  const microphonePermissionRefresh = useRef<(() => Promise<void>) | null>(null);
  const [editingClipId, setEditingClipId] = useState<string>("");
  const [urlImportOpen, setUrlImportOpen] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [draggingSoundId, setDraggingSoundId] = useState<string>("");
  const [dragIndex, setDragIndex] = useState<number>();
  const [dragOverBoardId, setDragOverBoardId] = useState<string>("");
  const [lastMessage, setMessage] = useState<string | { audio: string }>("");
  const persistence = useMemo(() => createLibraryPersistence(
    () => libraryRef.current, window.sounddeck.saveLibrary, () => setMessage("Couldn't save the library. Check available disk space.")
  ), []);
  const gridRef = useRef<HTMLDivElement>(null);
  const padLayoutRef = useRef<PadLayout | null>(null);
  // Tears down an in-flight pad drag (listeners, ghost, capture) if the
  // component unmounts mid-drag so global listeners never leak.
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [corsairState, setCorsairState] = useState<CorsairState>("unavailable");
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [updateCheckStatus, setUpdateCheckStatus] = useState<UpdateCheckStatus>("idle");
  const manualUpdateCheckActiveRef = useRef(false);
  const updateCheckFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const updateCheckResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const updateCheckTokenRef = useRef(0);
  const [appVersion, setAppVersion] = useState("");
  const platform = window.sounddeck.getPlatformSync();
  const [linuxAudio, setLinuxAudio] = useState<LinuxAudioState>();
  const linuxAudioRef = useRef<LinuxAudioState | undefined>(undefined);
  const [linuxBusy, setLinuxBusy] = useState(false);
  const [windowsAudio, setWindowsAudio] = useState<WindowsAudioScan | null>(null);
  const matchWindowsCable = useMemo(createWindowsCableMatcher, []);
  const [audioSetup, setAudioSetup] = useState<WindowsAudioAction | null>(null);
  const [effectsChoice, setEffectsChoice] = useState("");
  const [audioNotice, setAudioNotice] = useState<WindowsRoute["notice"]>(null);
  const [directStatus, setDirectStatus] = useState<DirectMicStatus | null>(null);
  const audioScan = useRef(0);
  const scannedDevicesRef = useRef<{ list: MediaDeviceInfo[]; scanFailed: boolean; cableInputLabel?: string }>({ list: [], scanFailed: false });
  const audioSetupPending = useRef(false);
  const scanDelay = useRef(1000);
  const [capabilities, setCapabilities] = useState<AppCapabilities | null>(null);
  const [startupSettings, setStartupSettings] = useState<StartupSettings>({ supported: false, enabled: false, hideOnStartup: true });
  const [updateChannel, setUpdateChannelState] = useState<UpdateChannelState | null>(null);
  const [startupUpdateStatus, setStartupUpdateStatus] = useState<StartupUpdateStatus>("idle");
  const startupSettingsRequestTokenRef = useRef(0);
  const engineRef = useRef<AudioEngine | null>(null);
  const audioConfigurationRef = useRef<Promise<void> | null>(null);
  const pendingAudioSettingsRef = useRef<ReturnType<typeof beginAudioConfiguration>[]>([]);
  const controlRequests = useRef(new Map<string, ReturnType<typeof createControlCancellation>>());
  const configuredSettingsRef = useRef<{ settings: AudioSettings; conflict?: CableOutputConflict } | null>(null);
  const audioControlQueue = useMemo(() => createAudioControlQueue({
    getSettings: () => libraryRef.current?.settings ?? null,
    writeSettings: (settings) => updateLibrary((current) => ({ ...current, settings }), "burst"),
    waitForConfiguration: () => waitForAudioConfiguration(() => audioConfigurationRef.current)
  }), []);
  const soundTriggers = useMemo(() => new SoundTriggers(() => engineRef.current, () => audioConfigurationRef.current), []);
  const stopSound = useCallback((soundId: string) => {
    window.sounddeck.cancelPendingControlPlayback(soundId);
    soundTriggers.stop(soundId);
  }, [soundTriggers]);
  const stopAllSounds = useCallback(() => {
    window.sounddeck.cancelPendingControlPlayback();
    soundTriggers.stopAll();
  }, [soundTriggers]);
  const deviceStatusRef = useRef<AudioDeviceStatus>(defaultAudioDeviceStatus);
  const previousMicrophoneDeviceStatusRef = useRef<AudioDeviceStatus["microphone"] | null>(null);
  const previousMonitorDeviceStatusRef = useRef<AudioDeviceStatus["monitor"] | null>(null);

  // Keep feedback on the screen where the action happened.
  useEffect(() => setMessage(""), [view]);

  useEffect(() => {
    if (platform !== "linux" || !navigator.permissions) return;
    const permission = watchMicrophonePermission(navigator.permissions, setSystemMicrophoneDenied);
    microphonePermissionRefresh.current = permission.refresh;
    return () => {
      permission.dispose();
      microphonePermissionRefresh.current = null;
    };
  }, [platform]);

  useEffect(() => {
    void window.sounddeck.getVersion().then(setAppVersion).catch(() => undefined);
    void window.sounddeck.getCapabilities().then(setCapabilities).catch(() => undefined);
    void window.sounddeck.getUpdateChannel().then(setUpdateChannelState).catch(() => undefined);
    const requestToken = ++startupSettingsRequestTokenRef.current;
    void window.sounddeck.getStartupSettings().then((settings) => {
      if (requestToken === startupSettingsRequestTokenRef.current) setStartupSettings(settings);
    }).catch(() => {
      if (requestToken !== startupSettingsRequestTokenRef.current) return;
      setStartupSettings({ supported: false, enabled: false, hideOnStartup: true, reason: "Startup settings are unavailable." });
    });
  }, []);

  useEffect(() => () => dragCleanupRef.current?.(), []);

  const clearUpdateCheckTimers = useCallback(() => {
    if (updateCheckFallbackTimerRef.current !== null) {
      clearTimeout(updateCheckFallbackTimerRef.current);
      updateCheckFallbackTimerRef.current = null;
    }
    if (updateCheckResetTimerRef.current !== null) {
      clearTimeout(updateCheckResetTimerRef.current);
      updateCheckResetTimerRef.current = null;
    }
  }, []);

  const scheduleUpdateCheckReset = useCallback((token: number) => {
    if (updateCheckResetTimerRef.current !== null) clearTimeout(updateCheckResetTimerRef.current);
    updateCheckResetTimerRef.current = setTimeout(() => {
      updateCheckResetTimerRef.current = null;
      if (token === updateCheckTokenRef.current) setUpdateCheckStatus("idle");
    }, 4000);
  }, []);

  const finishManualUpdateCheck = useCallback((status: Exclude<UpdateCheckStatus, "checking">) => {
    const token = updateCheckTokenRef.current;
    clearUpdateCheckTimers();
    manualUpdateCheckActiveRef.current = false;
    setUpdateCheckStatus(status);
    if (status === "up-to-date" || status === "error") scheduleUpdateCheckReset(token);
  }, [clearUpdateCheckTimers, scheduleUpdateCheckReset]);

  useEffect(() => {
    return window.sounddeck.onUpdateStatus((status) => {
      setUpdateStatus((current) => {
        // Once an update is downloaded and ready to install, transient
        // statuses (checking / error) don't displace it: the downloaded
        // update is still available, so the restart prompt should stay. A
        // definitive up-to-date does displace it — that only arrives when the
        // readied payload no longer applies (e.g. after a channel switch).
        if (current?.state === "ready" && (status.state === "checking" || status.state === "error")) return current;
        return status;
      });
      // A hidden download toast should still resurface once the update is ready.
      if (status.state === "ready") setUpdateDismissed(false);
      if (!manualUpdateCheckActiveRef.current) {
        if (status.state === "downloading" || status.state === "ready" || status.state === "error") {
          setUpdateCheckStatus("idle");
        }
        return;
      }
      if (status.state === "checking") setUpdateCheckStatus("checking");
      else if (status.state === "up-to-date") {
        finishManualUpdateCheck("up-to-date");
      } else if (status.state === "downloading" || status.state === "ready") {
        finishManualUpdateCheck("idle");
      } else if (status.state === "error") {
        finishManualUpdateCheck("error");
      }
    });
  }, [finishManualUpdateCheck]);

  const checkForUpdates = useCallback(async () => {
    if (updateCheckStatus === "checking" || !capabilities?.updateChecksSupported) return;
    clearUpdateCheckTimers();
    const token = updateCheckTokenRef.current + 1;
    updateCheckTokenRef.current = token;
    manualUpdateCheckActiveRef.current = true;
    setUpdateCheckStatus("checking");
    try {
      await window.sounddeck.checkForUpdates();
      // A skipped check can resolve without consulting an update feed.
      if (token !== updateCheckTokenRef.current || !manualUpdateCheckActiveRef.current) return;
      updateCheckFallbackTimerRef.current = setTimeout(() => {
        updateCheckFallbackTimerRef.current = null;
        if (token === updateCheckTokenRef.current && manualUpdateCheckActiveRef.current) finishManualUpdateCheck("error");
      }, 4000);
    } catch {
      if (token === updateCheckTokenRef.current) finishManualUpdateCheck("error");
    }
  }, [capabilities?.updateChecksSupported, clearUpdateCheckTimers, finishManualUpdateCheck, updateCheckStatus]);

  useEffect(() => () => clearUpdateCheckTimers(), [clearUpdateCheckTimers]);

  useEffect(() => {
    void window.sounddeck.getCorsairStatus().then(setCorsairState);
    return window.sounddeck.onCorsairStatus(setCorsairState);
  }, []);

  async function scanLinuxAudio(action: LinuxAudioAction) {
    const state = await window.sounddeck.syncLinuxAudio(action).catch((): LinuxAudioState => ({
      message: "Can't check Linux audio. Restart SoundDeck and try again."
    }));
    const list = await enumerateAudioDevices(false) ?? [];
    const id = state.token ? linuxVirtualOutput(list)?.outputDeviceId ?? "" : "";
    return { state, list, id };
  }

  function applyLinuxScan(scan: Awaited<ReturnType<typeof scanLinuxAudio>>) {
    linuxAudioRef.current = scan.state;
    setLinuxAudio(scan.state);
    scannedDevicesRef.current.list = scan.list;
    setDevices(scan.list);
    configuredSettingsRef.current = null;
  }

  useEffect(() => {
    let active = true;
    void Promise.all([
      window.sounddeck.loadLibrary(),
      platform === "win32" ? window.sounddeck.getWindowsAudio().catch((): WindowsAudioState => ({
        backend: "windows-apo", endpointId: "", microphones: [], references: [], armed: false,
        otherUser: false, cableInstalled: false, setupAvailable: false, scanFailed: true,
        message: "Unable to read Windows audio settings. SoundDeck will retry automatically."
      })) : null
    ]).then(async ([loaded, audio]) => {
      if (!active) return;
      const library = normalizeLibrary(loaded);
      // Start the engine with the verified backup sink already selected.
      // Otherwise controlReady can race the first browser enumeration.
      const backup = library.settings.virtualOutputMode === "managed" && !audio?.scanFailed &&
        audio?.backend === "windows-vbcable";
      const initialDevices = backup ? await enumerateAudioDevices(false) : undefined;
      if (!active) return;
      if (initialDevices) {
        scannedDevicesRef.current.list = initialDevices;
        setDevices(initialDevices);
      }
      if (audio) {
        if (initialDevices) audio = matchWindowsCable(audio, initialDevices);
        library.settings = applyWindowsAudioState(library.settings, audio, "startup", initialDevices);
        scannedDevicesRef.current.cableInputLabel = audio.cableInputLabel;
        setWindowsAudio(audio);
      } else if (library.settings.virtualOutputMode === "managed") {
        library.settings.virtualBackend = managedBackendForPlatform(platform);
        library.settings.directMicEndpointId = "";
      }
      const linux = platform === "linux" && library.settings.virtualOutputMode === "managed";
      if (linux) {
        // A saved browser output may have disappeared or been reassigned.
        const scan = await scanLinuxAudio("check");
        if (!active) return;
        applyLinuxScan(scan);
        library.settings.virtualOutputDeviceId = scan.id;
      }
      libraryRef.current = library;
      persistence.initialize(loaded);
      setLibrary(library);
      if (!backup && !linux) {
        const scan = audioScan.current;
        const list = await enumerateAudioDevices(isDirectMic(library.settings));
        if (active && scan === audioScan.current && list) {
          if (audio) matchWindowsCable(audio, list);
          setDevices(list);
        }
      }
    });
    const unsubscribe = platform === "win32" ? window.sounddeck.onDirectMicStatus(setDirectStatus) : null;
    const choice = platform === "win32" ? window.sounddeck.onEffectsChoice((id) => {
      if (!active || !audioSetupPending.current) return;
      setEffectsChoice(id);
      if (id) void openMicSettings(id);
    }) : null;
    return () => { active = false; unsubscribe?.(); choice?.(); };
  }, [platform, matchWindowsCable]);

  useEffect(() => {
    const finishInput = () => {
      if (!dragCleanupRef.current) void persistence.flush();
    };
    window.addEventListener("pointerup", persistence.release, true);
    window.addEventListener("pointercancel", persistence.release, true);
    window.addEventListener("blur", finishInput, true);
    window.addEventListener("beforeunload", persistence.flush);
    const unsubscribe = window.sounddeck.onLibraryFlush(() => { void persistence.flush(); });
    return () => {
      window.removeEventListener("pointerup", persistence.release, true);
      window.removeEventListener("pointercancel", persistence.release, true);
      window.removeEventListener("blur", finishInput, true);
      unsubscribe();
      window.removeEventListener("beforeunload", persistence.flush);
      void persistence.flush();
    };
  }, [persistence]);

  const { virtualOutputMode, virtualOutputDeviceId, virtualBackend } = library?.settings || {};
  const managedBackup = platform === "win32" && virtualOutputMode === "managed" && virtualBackend === "windows-vbcable";
  const recommendedVirtualAudio = useMemo(() => {
    if (platform === "linux") return linuxAudio?.token ? linuxVirtualOutput(devices) : null;
    if (managedBackup && windowsAudio) return windowsCableCandidate(devices, windowsAudio);
    return findVirtualAudioCandidates(devices, platform).find(candidate => candidate.recommended) ?? null;
  }, [devices, platform, managedBackup, windowsAudio, linuxAudio]);
  const direct = isDirectMic(library?.settings);
  const virtualSinkDeviceId = direct ? "" : library?.settings.virtualOutputDeviceId || "";
  // The virtual cable is never a valid headphones choice: it would feed the soundboard into the virtual mic twice.
  const outputDevices = devices.filter((device) =>
    device.kind === "audiooutput" &&
    isSelectableMediaDevice(device) &&
    (!linuxAudio || !isSoundDeckInput(device.label)) &&
    device.deviceId !== virtualSinkDeviceId && (!direct || !vbCableCaptureName(device.label))
  );
  const inputDevices = devices.filter((device) => device.kind === "audioinput" && isSelectableMediaDevice(device));
  const defaultInputLabel = linuxAudio ? linuxAudio.defaultInput || "" : getDefaultDeviceLabel(devices, "audioinput");
  const defaultOutputLabel = linuxAudio ? linuxAudio.defaultOutput || "" : getDefaultDeviceLabel(devices, "audiooutput");
  const virtualOutputLabel = devices.find((device) => device.kind === "audiooutput" && device.deviceId === virtualSinkDeviceId)?.label || "";
  const cableStatus = managedBackup && windowsAudio && library
    ? windowsCableStatus(windowsAudio, recommendedVirtualAudio, devices, library.settings, deviceStatus, reconnectCall)
    : null;
  // Windows can already be using a new name while Chromium caches the old one.
  const watchedCableLabel = platform === "win32" && !direct && library?.settings.micPassthrough &&
    !library.settings.micPassthroughAlwaysOn && vbCableCaptureName(virtualOutputLabel)
    ? ((managedBackup && windowsAudio?.cableInputLabel) || virtualOutputLabel).trim() : "";
  const microphoneDeviceStatus = deviceStatus.microphone;
  const microphoneDenied = platform === "linux" && (systemMicrophoneDenied || microphoneDeviceStatus.permissionDenied === true);
  const monitorDeviceStatus = deviceStatus.monitor;
  const preferredMicrophoneLabel = getPreferredMicrophoneLabel(
    inputDevices,
    microphoneDeviceStatus.requestedDeviceId,
    library?.settings.microphoneDeviceLabel || ""
  );
  const activeMicrophoneLabel = getActiveMicrophoneLabel(devices, microphoneDeviceStatus.activeDeviceId, defaultInputLabel);
  const preferredMonitorLabel = getPreferredMonitorLabel(
    outputDevices,
    monitorDeviceStatus.requestedDeviceId,
    library?.settings.monitorDeviceLabel || ""
  );
  const activeMonitorLabel = getActiveMonitorLabel(devices, monitorDeviceStatus.activeDeviceId, defaultOutputLabel);
  const recorderMicrophoneLabel = direct && windowsAudio?.endpointId
    ? windowsAudio.microphones.find((mic) => mic.id === windowsAudio.endpointId)?.label || "your selected microphone"
    : getPreferredMicrophoneLabel(
    inputDevices,
    normalizeSelectableDeviceId(library?.settings.microphoneDeviceId),
    library?.settings.microphoneDeviceLabel || ""
  );
  const hasLibrary = Boolean(library);

  useEffect(() => {
    const disposeAudio = () => {
      for (const cancellation of controlRequests.current.values()) cancellation.abort();
      controlRequests.current.clear();
      soundTriggers.stopAll();
      for (const complete of pendingAudioSettingsRef.current.splice(0)) complete(Promise.resolve());
      const engine = engineRef.current;
      engineRef.current = null;
      void engine?.dispose();
    };
    window.addEventListener("beforeunload", disposeAudio, { once: true });
    return () => {
      window.removeEventListener("beforeunload", disposeAudio);
      disposeAudio();
    };
  }, []);

  useEffect(() => {
    function applyDemand(demand: boolean | null) {
      setCableCaptureDemand(demand);
      if (demand) setReconnectCall(false);
      void engineRef.current?.setCableCaptureDemand(demand);
    }
    applyDemand(null);
    if (watchedCableLabel) return window.sounddeck.onCableCaptureDemand(watchedCableLabel, applyDemand);
  }, [watchedCableLabel, virtualSinkDeviceId]);

  function configureAudio(settings: AudioSettings) {
    const { list, cableInputLabel } = scannedDevicesRef.current;
    const conflict = conflictingCableOutput(settings, list, cableInputLabel);
    const previous = configuredSettingsRef.current;
    if (previous?.settings === settings && previous.conflict?.deviceId === conflict?.deviceId &&
        previous.conflict?.isDefault === conflict?.isDefault) return;
    configuredSettingsRef.current = { settings, conflict };
    const linux = linuxAudioRef.current;
    const monitorOutput = linux ? linuxDevice(list, "audiooutput", settings.monitorDeviceId, linux.defaultOutput) : "";
    const engineSettings = {
      ...settings,
      linux: linux && {
        token: linux.token,
        defaultInput: linux.defaultInput,
        output: monitorOutput,
        outputLabel: monitorOutput ? list.find(d => d.kind === "audiooutput" && d.deviceId === monitorOutput)?.label : undefined,
        input: linuxDevice(list, "audioinput", settings.microphoneDeviceId, linux.defaultInput)
      },
      cableConflict: conflict,
      echoCancellationEnabled: settings.echoCancellationEnabled && !conflict?.isDefault,
      monitorDeviceId: normalizeMonitorDeviceId(settings.monitorDeviceId, settings.virtualOutputDeviceId)
    };
    if (!engineRef.current) engineRef.current = new AudioEngine(
      engineSettings,
      (status, activeIds, playback) => {
        setEngineStatus(status);
        setPlayingIds(activeIds);
        setControlPlayback(playback);
      },
      setMicrophoneProcessingStatus,
      (status) => {
        deviceStatusRef.current = status;
        setDeviceStatus(status);
      }
    );
    const output = list.find(d => d.kind === "audiooutput" && d.deviceId === settings.virtualOutputDeviceId);
    const work = engineRef.current.configure(engineSettings, settings.virtualOutputDeviceId, vbCableCaptureName(output?.label || "") ?? undefined);
    for (const complete of pendingAudioSettingsRef.current.splice(0)) complete(work);
    // Retain overlapping device retries and keep failures observable to commands.
    void trackAudioConfiguration(audioConfigurationRef, work).catch(() => undefined);
    // A device refresh is itself tracked. Await only the engine work here.
    return work;
  }

  const echoPaused = library?.settings.echoCancellationEnabled &&
    conflictingCableOutput(library.settings, devices, windowsAudio?.cableInputLabel)?.isDefault;
  useLayoutEffect(() => {
    if (library && library === libraryRef.current) void configureAudio(library.settings);
  }, [library?.settings]);

  useEffect(() => {
    if (direct && windowsAudio?.endpointId) {
      previousMicrophoneDeviceStatusRef.current = null;
      return;
    }
    const previous = previousMicrophoneDeviceStatusRef.current;
    if (!previous) {
      previousMicrophoneDeviceStatusRef.current = microphoneDeviceStatus;
      return;
    }

    const wasRecoverable = previous.state === "fallback" || previous.state === "unavailable";
    if (
      microphoneDeviceStatus.state === "fallback" &&
      (previous.state !== "fallback" || previous.requestedDeviceId !== microphoneDeviceStatus.requestedDeviceId)
    ) {
      setMessage(`Couldn't open ${preferredMicrophoneLabel}. Using ${activeMicrophoneLabel}.`);
    } else if (
      microphoneDeviceStatus.state === "selected" &&
      wasRecoverable &&
      microphoneDeviceStatus.requestedDeviceId !== "" &&
      previous.requestedDeviceId === microphoneDeviceStatus.requestedDeviceId
    ) {
      setMessage(`Switched back to ${preferredMicrophoneLabel}.`);
    } else if (platform === "linux" && microphoneDeviceStatus.permissionDenied && !previous.permissionDenied) {
      setMessage("Microphone access denied. Check Devices for help.");
    } else if (
      microphoneDeviceStatus.state === "unavailable" &&
      !linuxAudioRef.current && !microphoneDeviceStatus.cableLoopback &&
      (previous.state !== "unavailable" || previous.requestedDeviceId !== microphoneDeviceStatus.requestedDeviceId)
    ) {
      setMessage("Can't open the microphone. Check Devices.");
    }

    if (microphoneDeviceStatus.state !== "closed" || !wasRecoverable) {
      previousMicrophoneDeviceStatusRef.current = microphoneDeviceStatus;
    }
  }, [activeMicrophoneLabel, microphoneDeviceStatus, platform, preferredMicrophoneLabel, direct, windowsAudio?.endpointId]);

  useEffect(() => {
    const previous = previousMonitorDeviceStatusRef.current;
    if (!previous) {
      previousMonitorDeviceStatusRef.current = monitorDeviceStatus;
      return;
    }

    const wasRecoverable = previous.state === "fallback" || previous.state === "unavailable";
    if (
      monitorDeviceStatus.state === "fallback" &&
      (previous.state !== "fallback" || previous.requestedDeviceId !== monitorDeviceStatus.requestedDeviceId)
    ) {
      setMessage(`Couldn't use ${preferredMonitorLabel}. Playing through ${activeMonitorLabel}.`);
    } else if (
      monitorDeviceStatus.state === "selected" &&
      wasRecoverable &&
      monitorDeviceStatus.requestedDeviceId !== "" &&
      previous.requestedDeviceId === monitorDeviceStatus.requestedDeviceId
    ) {
      setMessage(`Switched back to ${preferredMonitorLabel}.`);
    } else if (
      monitorDeviceStatus.state === "unavailable" && !linuxAudioRef.current && !monitorDeviceStatus.cableConflict &&
      (previous.state !== "unavailable" || previous.requestedDeviceId !== monitorDeviceStatus.requestedDeviceId)
    ) {
      setMessage("Can't switch outputs. Check Devices.");
    }

    previousMonitorDeviceStatusRef.current = monitorDeviceStatus;
  }, [activeMonitorLabel, monitorDeviceStatus, preferredMonitorLabel]);

  useEffect(() => {
    if (platform === "linux" || direct || managedBackup || !hasLibrary || virtualOutputMode !== "managed" || !recommendedVirtualAudio) return;
    if (virtualOutputDeviceId === recommendedVirtualAudio.outputDeviceId && virtualBackend === recommendedVirtualAudio.backend) return;
    changeSettings({
      virtualOutputDeviceId: recommendedVirtualAudio.outputDeviceId,
      virtualBackend: recommendedVirtualAudio.backend as VirtualBackend
    });
  }, [platform, direct, hasLibrary, managedBackup, virtualOutputMode, virtualOutputDeviceId, virtualBackend, recommendedVirtualAudio]);

  useEffect(() => {
    if (!hasLibrary || platform === "unknown" || platform === "win32" || recommendedVirtualAudio) return;
    if (virtualOutputMode !== "managed") return;
    const backend = managedBackendForPlatform(platform);
    if (virtualBackend === backend) return;
    changeSettings({ virtualBackend: backend });
  }, [hasLibrary, virtualOutputMode, virtualBackend, platform, recommendedVirtualAudio]);

  const activeBoard = useMemo(() => {
    if (!library) return null;
    const board = library.boards.find((board) => board.id === library.activeBoardId) || library.boards[0];
    return dragIndex === undefined ? board : reorderPad(board, draggingSoundId, dragIndex);
  }, [library, draggingSoundId, dragIndex]);

  useEffect(() => {
    engineRef.current?.preloadHotkeys(library?.settings.hotkeysEnabled && activeBoard ? activeBoard.sounds : []);
  }, [activeBoard, library?.settings.hotkeysEnabled]);

  const previousBoardRef = useRef<{ id: string; soundIds: string[] } | null>(null);

  useEffect(() => {
    const previous = previousBoardRef.current;
    if (activeBoard) previousBoardRef.current = { id: activeBoard.id, soundIds: activeBoard.sounds.map((sound) => sound.id) };
    if (!previous || !activeBoard || previous.id === activeBoard.id) return;
    for (const soundId of previous.soundIds) {
      stopSound(soundId);
    }
  }, [activeBoard, stopSound]);

  useEffect(() => {
    void window.sounddeck.pushControlState({ playback: controlPlayback }).catch(() => undefined);
  }, [controlPlayback]);

  const selectedSound = useMemo(() => activeBoard?.sounds.find((sound) => sound.id === selectedSoundId) || null, [activeBoard, selectedSoundId]);
  const editingClipSound = useMemo(() => activeBoard?.sounds.find((sound) => sound.id === editingClipId) || null, [activeBoard, editingClipId]);

  const refreshDevicesAndRetryPreferredDevices = useCallback(async (manual = false, action: LinuxAudioAction = "check") => {
    if (audioSetupPending.current || !libraryRef.current) return;
    const scan = ++audioScan.current;
    if (linuxAudioRef.current) {
      const result = await scanLinuxAudio(action);
      if (scan !== audioScan.current) return;
      applyLinuxScan(result);
      const settings = libraryRef.current.settings;
      if (settings.virtualOutputDeviceId !== result.id) changeSettings({ virtualOutputDeviceId: result.id });
      else await configureAudio(settings);
      return;
    }
    const win = platform === "win32";
    const audio = win ? await window.sounddeck.getWindowsAudio().catch(() => null) : null;
    if (scan !== audioScan.current) return;
    const previousDefault = getDefaultDeviceLabel(scannedDevicesRef.current.list, "audioinput");
    const list = await syncAudioDevices(audio, "refresh", scan);
    if (scan !== audioScan.current) return;
    if (audio) {
      // Delayed devicechange events from restarting AudioSrv must not erase
      // the compatibility result before the user can act on it.
      if (manual && !audio.scanFailed && list) setAudioNotice(null);
    } else if (win) {
      setWindowsAudio(previous => previous && { ...previous, scanFailed: true, setupAvailable: false,
        message: "Unable to read Windows audio settings. SoundDeck will retry automatically." });
    }
    if (!list) return;
    // Without permission to list devices their IDs are blank, so none is known to be missing.
    const isAvailable = (deviceId: string) => list.some((device) => device.kind === "audiooutput" && (device.deviceId === deviceId || !device.deviceId));
    await engineRef.current?.syncOutputDevices(isAvailable);
    if (scan !== audioScan.current) return;
    const currentDeviceStatus = deviceStatusRef.current;
    const micNeedsRetry = currentDeviceStatus.microphone.state === "fallback" || currentDeviceStatus.microphone.state === "unavailable";
    const monitorNeedsRetry = currentDeviceStatus.monitor.state === "fallback" || currentDeviceStatus.monitor.state === "unavailable";
    const monitorMissing = currentDeviceStatus.monitor.requestedDeviceId !== "" && !isAvailable(currentDeviceStatus.monitor.requestedDeviceId);
    const defaultMicChanged = win && audio?.backend === "windows-vbcable" &&
      libraryRef.current.settings.virtualOutputMode === "managed" && previousDefault !== getDefaultDeviceLabel(list, "audioinput");
    if (defaultMicChanged || micNeedsRetry || monitorNeedsRetry || monitorMissing) {
      // An unrelated device change doesn't hold up control plays, but switching sinks must.
      const work = engineRef.current?.retryPreferredDevices({ recheckMonitor: monitorMissing, defaultMicChanged });
      if (work) void trackAudioConfiguration(audioConfigurationRef, work).catch(() => undefined);
      await work;
    }
  }, [platform]);

  async function changeLinuxAudio(action: LinuxAudioAction) {
    if (linuxBusy) return;
    setLinuxBusy(true);
    try {
      await trackAudioConfiguration(audioConfigurationRef, refreshDevicesAndRetryPreferredDevices(true, action));
    } finally {
      setLinuxBusy(false);
    }
  }

  const pendingLinuxChange = useRef(false);
  const refreshLinux = useCallback(() => {
    if (!linuxAudioRef.current) {
      pendingLinuxChange.current = true;
      return;
    }
    void trackAudioConfiguration(audioConfigurationRef, refreshDevicesAndRetryPreferredDevices()).catch(() => {});
  }, [refreshDevicesAndRetryPreferredDevices]);

  useEffect(() => {
    if (platform === "linux") return window.sounddeck.onLinuxAudioChange(refreshLinux);
  }, [platform, refreshLinux]);

  useEffect(() => {
    if (!linuxAudio || linuxBusy) return;
    if (pendingLinuxChange.current) {
      pendingLinuxChange.current = false;
      refreshLinux();
      return;
    }
    // Device changes can be missed while the audio service itself is down.
    if ((!linuxAudio.disabled && (!recommendedVirtualAudio || deviceStatus.virtualOutput?.state === "unavailable")) ||
        (linuxAudio.message && !linuxAudio.defaultOutput)) {
      const timer = setTimeout(refreshLinux, 5000);
      return () => clearTimeout(timer);
    }
  }, [linuxAudio, linuxBusy, recommendedVirtualAudio, deviceStatus.virtualOutput?.state, refreshLinux]);

  // A failed Windows probe can clear the sink ID during the same outage.
  // Keep the retry schedule until the route recovers or setup takes over.
  const needsCableRetry = cableStatus?.state === "retry";
  useEffect(() => {
    if (audioSetup || !needsCableRetry) return;
    return scheduleCableRetries(audioConfigurationRef, refreshDevicesAndRetryPreferredDevices);
  }, [audioSetup, needsCableRetry, refreshDevicesAndRetryPreferredDevices]);

  useEffect(() => {
    if (!windowsAudio?.scanFailed) {
      scanDelay.current = 1000;
      return;
    }
    if (audioSetup) return;
    const timer = setTimeout(() => {
      scanDelay.current = Math.min(30000, scanDelay.current * 2);
      void trackAudioConfiguration(audioConfigurationRef, refreshDevicesAndRetryPreferredDevices()).catch(() => undefined);
    }, scanDelay.current);
    return () => clearTimeout(timer);
  }, [audioSetup, windowsAudio, refreshDevicesAndRetryPreferredDevices]);

  useEffect(() => {
    // After a failed Windows scan the next one can still move the route.
    scannedDevicesRef.current = { list: devices, scanFailed: Boolean(windowsAudio?.scanFailed), cableInputLabel: windowsAudio?.cableInputLabel };
  }, [devices, windowsAudio]);

  useEffect(() => {
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return;
    let attemptedMicrophone = "";
    let attemptedMonitor = "";
    return watchAudioDeviceChanges(mediaDevices, audioConfigurationRef, refreshDevicesAndRetryPreferredDevices, {
      outputsReady: () => engineRef.current?.hasPreferredOutputs() ?? false,
      outputsUnchanged: async () => {
        const settings = libraryRef.current?.settings;
        if (!settings || scannedDevicesRef.current.scanFailed) return false;
        return soundOutputsUnchanged(scannedDevicesRef.current.list, await mediaDevices.enumerateDevices(), settings);
      }
    }, platform === "linux" ? async () => {
      if (!libraryRef.current) return false;
      const current = await mediaDevices.enumerateDevices();
      // A fast replug can restore the same list after an active route fell back.
      const { microphone, monitor } = deviceStatusRef.current;
      const recoveryAttempt = (kind: MediaDeviceKind, route: typeof microphone | typeof monitor, attempted: string) => {
        const id = route.requestedDeviceId;
        if (!id || route.state === "selected" || !current.some(device => device.kind === kind && device.deviceId === id)) return "";
        // The mic can report "closed" while its existing retry is opening it.
        return route.state === "fallback" || route.state === "unavailable" || attempted === id ? id : "";
      };
      const nextMicrophone = recoveryAttempt("audioinput", microphone, attemptedMicrophone);
      const nextMonitor = recoveryAttempt("audiooutput", monitor, attemptedMonitor);
      const retry = (nextMicrophone !== "" && nextMicrophone !== attemptedMicrophone) ||
        (nextMonitor !== "" && nextMonitor !== attemptedMonitor);
      attemptedMicrophone = nextMicrophone;
      attemptedMonitor = nextMonitor;
      return retry || audioDevicesChanged(scannedDevicesRef.current.list, current);
    } : undefined);
  }, [platform, refreshDevicesAndRetryPreferredDevices]);

  const corsairConnected = corsairState === "connected";
  const [hotkeyAttempt, setHotkeyAttempt] = useState(0);
  const desktopPortal = capabilities?.hotkeys.desktopPortal;
  // Explicit shortcut edits clear this so re-entering a key can retry a failed registration.
  const registrationRef = useRef<{ bindings: HotkeyBinding[]; corsairConnected: boolean; retry: boolean; attempt: number } | null>(null);
  useEffect(() => {
    if (!library || draggingSoundId) return;
    const bindings = getHotkeyBindings(library, desktopPortal);
    const previous = registrationRef.current;
    const restart = previous != null && previous.attempt !== hotkeyAttempt;
    if (!restart && previous?.corsairConnected === corsairConnected && !previous.retry && sameHotkeyBindings(previous.bindings, bindings)) return;

    const registration = { bindings, corsairConnected, retry: false, attempt: hotkeyAttempt };
    registrationRef.current = registration;
    void window.sounddeck.registerHotkeys(bindings, restart).then(async (results) => {
      if (registrationRef.current !== registration) return;
      // A visible failure can be retried while the separate hook status is in flight.
      registration.retry = shouldRetryHotkeys(results);
      setHotkeyResults(results);
      const next = await window.sounddeck.getCapabilities();
      if (registrationRef.current !== registration) return;
      setCapabilities(next);
      if (next.hotkeys.lastFailureReason) registration.retry = shouldRetryHotkeys(results, next.hotkeys);
    }).catch(() => {
      if (registrationRef.current === registration) registrationRef.current = null;
    });
  }, [library, draggingSoundId, corsairConnected, hotkeyAttempt, desktopPortal]);

  useEffect(() => window.sounddeck.onHotkeyResults((results) => {
    const registration = registrationRef.current;
    if (!registration || !sameHotkeyBindings(registration.bindings.filter((item) => !GKEY_PATTERN.test(item.accelerator)), results)) return;
    registration.retry = shouldRetryHotkeys(results);
    setHotkeyResults((previous) => [...previous.filter((item) => GKEY_PATTERN.test(item.accelerator)), ...results]);
    void window.sounddeck.getCapabilities().then((next) => {
      if (registrationRef.current === registration) setCapabilities(next);
    });
  }), []);

  const failedHotkeys = useMemo(() => {
    const ids = new Set<string>();
    for (const result of hotkeyResults) {
      if (!result.ok && !result.reason.endsWith("-pending") && result.soundId) ids.add(result.soundId);
    }
    return ids;
  }, [hotkeyResults]);

  const playSound = useCallback(async (sound: SoundSlot, pressId?: string, external = false, cancellation?: AbortSignal, deadlineSignal?: AbortSignal): Promise<ControlPlaybackResult> => {
    try {
      const started = await soundTriggers.trigger(sound, pressId, external, cancellation, deadlineSignal);
      if (cancellation?.aborted) return { ok: false, code: "unavailable" };
      if (started === null) return { ok: true };
      if (!started) {
        setMessage(`No output for ${sound.title}. Check Devices.`);
        return { ok: false, code: "unavailable" };
      }
      setMessage(started === true ? `Stopped ${sound.title}` : `Played ${sound.title}`);
      if (started === true) return { ok: true };
      if (!sound.duration || !sound.waveform) {
        void engineRef.current?.preload(sound).then((buffer) => {
          updateSound(sound.id, { duration: buffer.duration, waveform: makeWaveform(buffer), updatedAt: now() });
        }).catch(() => undefined);
      }
      return { ok: true };
    } catch (error) {
      if (cancellation?.aborted) return { ok: false, code: "unavailable" };
      setMessage(`Couldn't play ${sound.title}`);
      console.error(error);
      return { ok: false, code: "internal-error" };
    }
  }, [soundTriggers]);

  const { triggerSound, triggerHotkey } = useMemo(() => createBoardTriggers(() => libraryRef.current, playSound), [playSound]);

  useEffect(() => window.sounddeck.onHotkeyRelease(({ pressId }) => soundTriggers.release(pressId)), [soundTriggers]);

  useEffect(() => {
    return window.sounddeck.onHotkeyTrigger((binding) => {
      if (binding.type === "toggle-hotkeys") {
        changeSettings({ hotkeysEnabled: !libraryRef.current?.settings.hotkeysEnabled });
        return;
      }
      // Registration already drops these while hotkeys are off; this guards a press racing the re-register.
      // External control commands share this channel and stay live regardless.
      if (!binding.external && !libraryRef.current?.settings.hotkeysEnabled) return;
      if (binding.type === "stop-all") {
        stopAllSounds();
        setMessage("Stopped all sounds");
        return;
      }
      if (binding.type === "board") {
        updateLibrary((current) => {
          const board = current.boards.find((candidate) => candidate.id === binding.boardId);
          if (!board) return current;
          setMessage(`Switched to ${board.name}`);
          return { ...current, activeBoardId: board.id };
        });
        return;
      }
      if (binding.type === "cycle-board") {
        cycleBoard();
        return;
      }
      triggerHotkey(binding);
    });
  }, [triggerHotkey, stopAllSounds]);

  useEffect(() => window.sounddeck.onControlCommand((request) => {
    if (request.command === "control.cancel") {
      controlRequests.current.get(request.requestId)?.abort(request.reason);
      return;
    }
    const { command, args } = request;
    if (request.command === "setting.set" || request.command === "setting.toggle" || request.command === "volume.set" || request.command === "volume.adjust" || request.command === "volume.mute") {
      const cancellation = createControlCancellation();
      controlRequests.current.set(request.requestId, cancellation);
      return audioControlQueue.enqueue(request, cancellation.signal, cancellation.deadlineSignal).finally(() => controlRequests.current.delete(request.requestId));
    }
    if (command === "sound.play" || command === "sound.press") {
      const sound = libraryRef.current?.boards.flatMap((board) => board.sounds).find((candidate) => candidate.id === args.soundId);
      const cancellation = createControlCancellation();
      controlRequests.current.set(request.requestId, cancellation);
      const result = sound ? playSound(sound, command === "sound.press" ? args.pressId : undefined, true, cancellation.signal, cancellation.deadlineSignal) : Promise.resolve<ControlPlaybackResult>({ ok: false, code: "not-found" });
      return result.finally(() => controlRequests.current.delete(request.requestId));
    }
    if (command === "sound.release") {
      soundTriggers.release(args.pressId);
      return;
    }
    if (command === "sound.stop") {
      // Preload already cancelled requests before this stop's arrival. Do not
      // cancel later requests waiting for acceptance behind this callback.
      soundTriggers.stop(args.soundId);
      return;
    }
    if (command === "board.cycle") {
      cycleBoard(args.direction);
    }
  }), [library, playSound, stopSound, soundTriggers]);

  // Command subscriptions are installed, but initial audio routing may still
  // be pending when the library first becomes available.
  useEffect(() => {
    if (!hasLibrary) return;
    let cancelled = false;
    void waitForAudioConfiguration(() => audioConfigurationRef.current).then(() => {
      if (!cancelled) return window.sounddeck.controlReady();
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [hasLibrary]);

  function cycleBoard(direction: 1 | -1 = 1) {
    updateLibrary((current) => {
      const next = nextBoard(current, direction);
      if (!next) return current;
      setMessage(`Switched to ${next.name}`);
      return { ...current, activeBoardId: next.id };
    });
  }

  function updateLibrary(
    updater: (current: SoundLibrary) => SoundLibrary,
    save: LibraryEdit = "prompt"
  ) {
    const current = libraryRef.current;
    if (!current) return;
    const next = updater(current);
    libraryRef.current = next;
    if (next.settings !== current.settings) {
      void configureAudio(next.settings);
      void window.sounddeck.pushControlAudio(next.settings).catch(() => undefined);
    }
    setLibrary(next);
    if (next !== current) {
      persistence.changed(next.activeBoardId !== current.activeBoardId ? "board" : save);
    }
  }

  function updateBoard(boardId: string, patch: Partial<SoundBoard>) {
    if ("switchHotkey" in patch) registrationRef.current = null;
    updateLibrary((current) => ({
      ...current,
      boards: current.boards.map((board) => board.id === boardId ? { ...board, ...patch, updatedAt: now() } : board)
    }));
  }

  function updateSound(soundId: string, patch: Partial<SoundSlot>) {
    if ("hotkey" in patch) registrationRef.current = null;
    if (patch.volume !== undefined) engineRef.current?.setSoundVolume(soundId, patch.volume);
    if (patch.effects !== undefined) engineRef.current?.setSoundEffects(soundId, patch.effects);
    updateLibrary((current) => ({
      ...current,
      boards: current.boards.map((board) => ({
        ...board,
        sounds: board.sounds.map((sound) => sound.id === soundId ? { ...sound, ...patch, updatedAt: now() } : sound)
      }))
    }), soundEditMode(patch, editingClipSound?.effects));
  }

  const mediaStore = {
    save: async () => { if (!(await persistence.flush()).ok) throw new Error("Library save failed"); },
    getLibrary: () => libraryRef.current,
    deleteMedia: async (mediaPath: string) => {
      if (engineRef.current) return engineRef.current.deleteAfterCut(mediaPath);
      return window.sounddeck.deleteMedia(mediaPath);
    }
  };

  function replaceSoundMedia(sound: SoundSlot, patch: Partial<SoundSlot>) {
    replaceMedia(sound.mediaPath, { ...mediaStore, update: () => updateSound(sound.id, patch) })
      .catch(() => setMessage("Couldn't save the library"));
  }

  function addImportedSounds(results: MediaImportResult[]) {
    if (!activeBoard) return;
    const successful = results.filter((result) => result.ok);
    const defaults = libraryRef.current?.settings.soundDefaults;
    // A URL batch adds sounds one job at a time, so count from the live board.
    const soundCount = libraryRef.current?.boards.find((board) => board.id === activeBoard.id)?.sounds.length ?? 0;
    const imported = successful.map((result, index) => soundFromImport(result, soundCount + index, defaults)).filter(Boolean) as SoundSlot[];
    if (!imported.length) return;
    updateLibrary((current) => ({
      ...current,
      boards: current.boards.map((board) => board.id === activeBoard.id ? { ...board, sounds: [...board.sounds, ...imported], updatedAt: now() } : board)
    }), "import");
    const engine = engineRef.current;
    if (!engine) return;
    const commit = (apply: ApplyAnalysis) => {
      updateLibrary(apply, "import");
      void persistence.flush();
    };
    void analyzeImport(imported, (sound) => engine.preloadImport(sound, imported.length), commit).then(commit);
  }

  async function importFiles(files: File[]) {
    const paths = files.map((file) => window.sounddeck.getPathForFile(file)).filter(Boolean);
    if (!paths.length) return;
    const results = await window.sounddeck.importMedia(paths);
    addImportedSounds(results);
    const skipped = results.filter(result => !result.ok);
    if (!skipped.length) setMessage(results.length ? "" : "No audio files found");
    else if (skipped.every(result => result.reason === "unsupported-format")) {
      setMessage(`Skipped ${skipped.length} unsupported file${skipped.length === 1 ? "" : "s"}`);
    } else {
      setMessage(`Couldn't import ${skipped.length} file${skipped.length === 1 ? "" : "s"}`);
    }
  }

  async function importUrl(url: string, jobId: string) {
    const results = await window.sounddeck.downloadMedia([url], jobId);
    // The dialog lists any failed URLs.
    setMessage("");
    addImportedSounds(results);
    return results;
  }

  function selectBoard(boardId: string) {
    setMessage("");
    updateLibrary((current) => ({ ...current, activeBoardId: boardId }));
    setView("board");
  }

  function addBoard() {
    setMessage("");
    updateLibrary((current) => {
      const board = makeBoard(current.boards.length + 1);
      return { ...current, activeBoardId: board.id, boards: [...current.boards, board] };
    });
    setView("board");
  }

  // Call this after removing the sounds from the library.
  function deleteMediaFiles(removedSounds: SoundSlot[]) {
    deleteUnusedMedia(removedSounds.map((sound) => sound.mediaPath).filter(Boolean), mediaStore)
      .catch(() => setMessage("Couldn't save the library"));
  }

  function closeSoundEditors(soundId: string) {
    setSelectedSoundId((id) => id === soundId ? "" : id);
    setEditingClipId((id) => id === soundId ? "" : id);
  }

  function deleteSound(soundId: string) {
    const current = libraryRef.current;
    const board = current?.boards.find((candidate) => candidate.id === current.activeBoardId);
    const removed = board?.sounds.find((sound) => sound.id === soundId);
    if (!board || !removed) return;
    stopSound(soundId);
    updateLibrary((library) => ({
      ...library,
      boards: library.boards.map((candidate) => candidate === board
        ? { ...board, sounds: board.sounds.filter((sound) => sound.id !== soundId), updatedAt: now() }
        : candidate)
    }));
    deleteMediaFiles([removed]);
    closeSoundEditors(soundId);
  }

  function moveSound(soundId: string, targetBoardId: string) {
    stopSound(soundId);
    updateLibrary((current) => {
      const sourceBoard = current.boards.find((board) => board.sounds.some((sound) => sound.id === soundId));
      const targetBoard = current.boards.find((board) => board.id === targetBoardId);
      if (!sourceBoard || !targetBoard || sourceBoard.id === targetBoard.id) return current;
      const sound = sourceBoard.sounds.find((candidate) => candidate.id === soundId)!;
      setMessage(`Moved ${sound.title} to ${targetBoard.name}`);
      closeSoundEditors(soundId);
      return {
        ...current,
        boards: current.boards.map((board) => {
          if (board.id === sourceBoard.id) return { ...board, sounds: board.sounds.filter((candidate) => candidate.id !== soundId), updatedAt: now() };
          if (board.id === targetBoard.id) return { ...board, sounds: [...board.sounds, { ...sound, updatedAt: now() }], updatedAt: now() };
          return board;
        })
      };
    });
  }

  // Pointer-driven drag (not native HTML5 DnD, which fires too coarsely to
  // follow the cursor smoothly). A clone floats under the pointer at 60fps,
  // the grid reorders live, and dropping on a sidebar board moves the sound.
  function startPadDrag(soundId: string, event: React.PointerEvent) {
    if (event.button !== 0) return;
    const grid = gridRef.current;
    const pad = grid?.querySelector(`.pad[data-sound-id="${CSS.escape(soundId)}"]`) as HTMLElement | null;
    if (!pad || !library) return;
    void persistence.flush();
    event.preventDefault();
    const pointerId = event.pointerId;
    const startBoardId = library.activeBoardId;
    const rect = pad.getBoundingClientRect();
    const offsetX = event.clientX - rect.left;
    const offsetY = event.clientY - rect.top;

    // Cache sidebar board rects instead of hit-testing via elementFromPoint
    // each frame (which would force a synchronous layout after the ghost
    // transform write). The board list is a 300px scroller, so capture its
    // viewport, drop buttons scrolled out of view, and re-read on scroll so a
    // board revealed mid-drag becomes targetable and stale rects never match.
    const boardsEl = document.querySelector<HTMLElement>(".boards");
    let boardsViewport = boardsEl?.getBoundingClientRect() ?? null;
    let boardRects: { id: string; rect: DOMRect }[] = [];
    const refreshBoardRects = () => {
      boardsViewport = boardsEl?.getBoundingClientRect() ?? null;
      boardRects = Array.from(document.querySelectorAll<HTMLElement>(".boardButton[data-board-id]"))
        .map((button) => ({ id: button.dataset.boardId as string, rect: button.getBoundingClientRect() }))
        .filter(({ rect }) => !boardsViewport || (rect.bottom > boardsViewport.top && rect.top < boardsViewport.bottom));
    };
    refreshBoardRects();
    boardsEl?.addEventListener("scroll", refreshBoardRects, { passive: true });

    const ghost = pad.cloneNode(true) as HTMLElement;
    ghost.className = "pad padDragImage";
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    ghost.style.transform = `translate(${rect.left}px, ${rect.top}px)`;
    document.body.appendChild(ghost);
    // The ghost holds pointer capture, and the browser takes the cursor from
    // the capture target, so its own `cursor: grabbing` shows everywhere. A
    // page-wide cursor rule would restyle every element on grab and drop, and
    // the grip can't hold capture: reordering moves its pad in the DOM, which
    // drops capture.
    ghost.setPointerCapture?.(pointerId);
    setDraggingSoundId(soundId);

    let lastX = event.clientX;
    let lastY = event.clientY;
    let frame = 0;
    let lastReorder = 0;

    const boardUnderPointer = () => {
      // Only inside the visible scroller — keeps clipped/off-screen rows out.
      if (boardsViewport && (lastY < boardsViewport.top || lastY > boardsViewport.bottom)) return "";
      const hit = boardRects.find(({ rect: box }) => lastX >= box.left && lastX <= box.right && lastY >= box.top && lastY <= box.bottom);
      return hit && hit.id !== startBoardId ? hit.id : "";
    };

    // The same hit test drives the preview and the final drop.
    const placeAtPointer = (movePadToIndex: (boardId: string, sourceId: string, index: number) => void) => {
      const grid = gridRef.current;
      if (!grid) return;
      // Resolve placement from the dragged card's centre (not the grab point,
      // which sits in a corner) — it tracks where the card visually sits.
      const pointX = lastX - offsetX + rect.width / 2;
      const pointY = lastY - offsetY + rect.height / 2;
      // A windowed grid has no boxes to read for its off-screen pads.
      const layout = padLayoutRef.current;
      if (layout) {
        const count = libraryRef.current?.boards.find((board) => board.id === startBoardId)?.sounds.length || 1;
        const { left, top } = grid.getBoundingClientRect();
        movePadToIndex(startBoardId, soundId, padIndexAt(layout, count, pointX - left, pointY - top));
        return;
      }
      // Treat the whole grid (including the dragged pad's own cell) as a
      // uniform row x column matrix and resolve the card to a target cell,
      // then move the pad there. Including the dragged cell keeps the grid
      // hole-free, so "end of a row" is a real cell and the corners are stable.
      // Layout coords (offset*) are used so in-flight slide animations don't
      // skew the boxes.
      const pads = Array.from(grid.querySelectorAll<HTMLElement>(".pad[data-sound-id]"));
      if (!pads.length) return;
      const origin = (pads[0].offsetParent ?? document.body).getBoundingClientRect();
      const boxes = pads.map((padEl) => ({
        top: origin.top + padEl.offsetTop,
        bottom: origin.top + padEl.offsetTop + padEl.offsetHeight,
        right: origin.left + padEl.offsetLeft + padEl.offsetWidth
      }));
      const total = boxes.length;
      // Column count = pads sharing the first row's top.
      let cols = 0;
      while (cols < total && boxes[cols].top <= boxes[0].top + 4) cols += 1;
      cols = Math.max(1, cols);
      const colRights = boxes.slice(0, cols).map((box) => box.right);
      // Distinct rows, top to bottom.
      const rows: { top: number; bottom: number }[] = [];
      for (const box of boxes) {
        const last = rows[rows.length - 1];
        if (!last || box.top > last.top + 4) rows.push({ top: box.top, bottom: box.bottom });
        else last.bottom = Math.max(last.bottom, box.bottom);
      }
      let target: number;
      if (pointY > rows[rows.length - 1].bottom) {
        target = total - 1; // below everything → end of the list
      } else {
        // Both axes use the cell's far edge (bottom / right) so the card's
        // centre maps into whichever cell it visually overlaps.
        let rowIdx = rows.findIndex((row) => pointY <= row.bottom);
        if (rowIdx < 0) rowIdx = 0; // above the grid → first row
        let col = colRights.findIndex((right) => pointX <= right);
        if (col < 0) col = cols - 1; // right of the last column
        target = Math.min(rowIdx * cols + col, total - 1);
      }
      movePadToIndex(startBoardId, soundId, target);
    };

    const apply = () => {
      frame = 0;
      ghost.style.transform = `translate(${lastX - offsetX}px, ${lastY - offsetY}px)`;
      const boardId = boardUnderPointer();
      if (boardId) {
        setDragOverBoardId(boardId);
        return;
      }
      setDragOverBoardId("");
      // Throttle reorders so a fast sweep resolves in calm steps.
      const stamp = performance.now();
      if (stamp - lastReorder < 70) return;
      lastReorder = stamp;
      placeAtPointer((_boardId, _sourceId, index) => setDragIndex(index));
    };

    const onMove = (moveEvent: PointerEvent) => {
      lastX = moveEvent.clientX;
      lastY = moveEvent.clientY;
      if (!frame) frame = requestAnimationFrame(apply);
    };

    const teardown = () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("selectstart", preventSelection);
      boardsEl?.removeEventListener("scroll", refreshBoardRects);
      // Removing the ghost also releases its pointer capture.
      ghost.remove();
      dragCleanupRef.current = null;
    };

    const commitPadMove = (boardId: string, sourceId: string, index: number) => {
      updateLibrary((current) => {
        const board = current.boards.find((candidate) => candidate.id === boardId);
        if (!board) return current;
        const next = reorderPad(board, sourceId, index);
        if (next === board) return current;
        return { ...current, boards: current.boards.map((item) => item === board ? { ...next, updatedAt: now() } : item) };
      });
    };

    const finish = () => {
      teardown();
      setDraggingSoundId("");
      setDragIndex(undefined);
      setDragOverBoardId("");
      void persistence.flush();
    };

    const onUp = (upEvent: PointerEvent) => {
      lastX = upEvent.clientX;
      lastY = upEvent.clientY;
      const boardId = boardUnderPointer();
      // A quick release can land before the next throttled preview.
      if (boardId) moveSound(soundId, boardId);
      else placeAtPointer(commitPadMove);
      finish();
    };
    const onCancel = () => finish();
    const onKey = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === "Escape") finish();
    };
    const preventSelection = (selectEvent: Event) => selectEvent.preventDefault();

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
    document.addEventListener("selectstart", preventSelection);
    dragCleanupRef.current = teardown;
  }

  function deleteBoard(boardId: string) {
    let removed: SoundSlot[] = [];
    updateLibrary((current) => {
      if (current.boards.length <= 1) {
        setMessage("Keep at least one board");
        return current;
      }

      const boardToDelete = current.boards.find((board) => board.id === boardId);
      boardToDelete?.sounds.forEach((sound) => stopSound(sound.id));
      removed = boardToDelete?.sounds ?? [];
      const remaining = current.boards.filter((board) => board.id !== boardId);
      const deletedIndex = current.boards.findIndex((board) => board.id === boardId);
      const fallback = remaining[Math.max(0, Math.min(deletedIndex, remaining.length - 1))];
      setMessage(`Deleted ${boardToDelete?.name || "board"}`);
      return {
        ...current,
        activeBoardId: current.activeBoardId === boardId ? fallback.id : current.activeBoardId,
        boards: remaining
      };
    });
    deleteMediaFiles(removed);
  }

  async function exportBoard(board: SoundBoard) {
    await persistence.flush();
    await window.sounddeck.exportBoard(board);
  }

  async function restoreBoard() {
    // A large import takes a while, so the user can edit or switch boards before it finishes.
    const boardId = libraryRef.current?.activeBoardId;
    const result = await window.sounddeck.importBoard();
    if (!result.ok || !result.board) {
      if (!result.canceled) setMessage(boardImportError(result.reason));
      return;
    }
    const library = libraryRef.current!;
    const imported = normalizeLibrary({ ...library, boards: [result.board], activeBoardId: result.board.id }).boards[0];
    const replaced = library.boards.find((board) => board.id === boardId);
    if (!replaced) {
      deleteMediaFiles(imported.sounds);
      setMessage("The board was deleted before the import finished");
      return;
    }
    replaced.sounds.forEach((sound) => stopSound(sound.id));
    const boards = library.boards.map((board) => board.id === boardId ? { ...imported, id: board.id, createdAt: board.createdAt, updatedAt: now() } : board);
    const replacement = { ...library, boards };
    updateLibrary(() => replacement);
    if (library.activeBoardId === boardId) {
      setSelectedSoundId("");
      setEditingClipId("");
    }
    // Extraction can fill the disk. Keep the previous board's audio until the
    // library on disk no longer depends on it.
    try {
      await mediaStore.save();
    } catch {
      // Undo only our own change. Later edits may already use the new files.
      if (libraryRef.current === replacement) {
        updateLibrary(() => ({ ...library }));
        deleteMediaFiles(imported.sounds);
      }
      setMessage("Couldn't save the library");
      return;
    }
    deleteMediaFiles(replaced.sounds);
    setMessage(boardImportedMessage(replaced.name, imported.name, result.missing));
  }

  function changeSettings(patch: Partial<SoundLibrary["settings"]>, save?: "continuous") {
    if (!libraryRef.current) return;
    if ("stopAllHotkey" in patch || "cycleBoardsHotkey" in patch || "toggleHotkeysHotkey" in patch) registrationRef.current = null;
    pendingAudioSettingsRef.current.push(beginAudioConfiguration(audioConfigurationRef));
    const normalizedPatch = { ...patch };
    if ("microphoneDeviceId" in normalizedPatch) {
      normalizedPatch.microphoneDeviceId = normalizeSelectableDeviceId(normalizedPatch.microphoneDeviceId);
      if (!normalizedPatch.microphoneDeviceId) normalizedPatch.microphoneDeviceLabel = "";
    }
    if ("monitorDeviceId" in normalizedPatch) {
      normalizedPatch.monitorDeviceId = normalizeSelectableDeviceId(normalizedPatch.monitorDeviceId);
      if (!normalizedPatch.monitorDeviceId) normalizedPatch.monitorDeviceLabel = "";
    }
    if ("virtualOutputDeviceId" in normalizedPatch) normalizedPatch.virtualOutputDeviceId = normalizeSelectableDeviceId(normalizedPatch.virtualOutputDeviceId);
    updateLibrary((current) => {
      const settings = { ...current.settings, ...normalizedPatch };
      settings.monitorDeviceId = normalizeMonitorDeviceId(settings.monitorDeviceId, settings.virtualOutputDeviceId);
      if (!settings.monitorDeviceId) settings.monitorDeviceLabel = "";
      return { ...current, settings };
    }, save);
  }

  async function syncAudioDevices(state: WindowsAudioState | null, source: "refresh" | WindowsAudioAction, scan: number) {
    const settings = libraryRef.current?.settings;
    if (!settings) return;
    const target = state ? applyWindowsAudioState(settings, state, source) : settings;
    const list = await enumerateAudioDevices(isDirectMic(target));
    if (scan !== audioScan.current) return;
    if (list) {
      scannedDevicesRef.current.list = list;
      setDevices(list);
    }
    if (!state) return list;
    if (list) state = matchWindowsCable(state, list);
    scannedDevicesRef.current.cableInputLabel = state.cableInputLabel;
    setWindowsAudio(state);
    const previous = libraryRef.current?.settings;
    if (!previous) return list;
    const next = applyWindowsAudioState(previous, state, source, list);
    const routeChanged = next.virtualBackend !== previous.virtualBackend || next.virtualOutputMode !== previous.virtualOutputMode ||
      next.directMicEndpointId !== previous.directMicEndpointId || next.virtualOutputDeviceId !== previous.virtualOutputDeviceId;
    if (!routeChanged && next.microphoneDeviceId === previous.microphoneDeviceId &&
        next.microphoneDeviceLabel === previous.microphoneDeviceLabel && next.microphoneEndpointId === previous.microphoneEndpointId) {
      // A Windows speaker change can pause or restore monitoring and echo
      // cancellation without changing the saved microphone or cable.
      await configureAudio(previous);
      return list;
    }
    if (routeChanged) stopAllSounds();
    changeSettings({
      virtualBackend: next.virtualBackend, virtualOutputMode: next.virtualOutputMode,
      microphoneDeviceId: next.microphoneDeviceId, microphoneDeviceLabel: next.microphoneDeviceLabel,
      microphoneEndpointId: next.microphoneEndpointId,
      directMicEndpointId: next.directMicEndpointId, virtualOutputDeviceId: next.virtualOutputDeviceId
    });
    return list;
  }

  async function changeWindowsAudio(action: WindowsAudioAction, id = "") {
    if (audioSetupPending.current) return;
    audioSetupPending.current = true;
    ++audioScan.current;
    setAudioSetup(action);
    setAudioNotice(null);
    // An earlier route's success message must not outlive a new setup attempt.
    setMessage("");
    const finish = beginAudioConfiguration(audioConfigurationRef);
    try {
      const result = await window.sounddeck.changeWindowsAudio(action, id);
      // Removing an attached Direct effect restarts Windows Audio. An open
      // call can lose its recording stream even when the new output works.
      if (result.ok) setReconnectCall(action === "InstallCable" && Boolean(windowsAudio?.endpointId));
      // Leaving the backup offer available after cancelled elevation lets
      // the user retry from the same screen. An explicit refresh clears it.
      const retryCable = !result.ok && action === "InstallCable" && audioNotice?.offerCable &&
        result.state?.backend === "windows-apo";
      if (result.state?.audioUnavailable) {
        // This notice belongs to the live service state, not the last action.
        setAudioNotice(null);
      } else if (!result.ok || result.offerCable) {
        setAudioNotice({ message: result.message, offerCable: result.offerCable || retryCable, reportId: result.reportId });
      } else if (action !== "InstallCable") {
        setMessage({ audio: result.message });
      }
      if (result.state) {
        const state = result.restart ? { ...result.state, restart: true } : result.state;
        await syncAudioDevices(state, result.ok ? action : "refresh", audioScan.current);
      }
    } catch {
      setAudioNotice({ message: "Windows audio setup failed. Refresh devices and try again." });
    } finally {
      audioSetupPending.current = false;
      setEffectsChoice("");
      setAudioSetup(null);
      finish(Promise.resolve());
    }
  }

  const windowsRoute: WindowsRoute | null = platform === "win32" && windowsAudio ? {
    state: windowsAudio, manual: virtualOutputMode === "manual", status: directStatus, cableStatus, busy: audioSetup, notice: audioNotice, effectsChoice,
    change: changeWindowsAudio,
    goToDevices: () => {
      setView("devices");
      window.scrollTo(0, 0);
    },
    goToSettings: () => {
      setView("settings");
      requestAnimationFrame(() => document.getElementById("microphone-mode")?.scrollIntoView({ block: "center" }));
    }
  } : null;

  function applyToCurrentSounds(key: keyof SoundDefaults) {
    if (!library) return;
    if (key === "volume" && playingIds.length) {
      const volume = library.settings.soundDefaults.volume;
      for (const board of library.boards) {
        for (const sound of board.sounds) {
          if (sound.volume !== volume && engineRef.current?.isPlaying(sound.id)) engineRef.current.setSoundVolume(sound.id, volume);
        }
      }
    }
    updateLibrary((current) => applySoundDefault(current, key));
    const total = library.boards.reduce((count, board) => count + board.sounds.length, 0);
    setMessage(`Applied to ${total} sound${total === 1 ? "" : "s"}`);
  }

  async function changeUpdateChannel(channel: UpdateChannel) {
    if (!updateChannel) return;
    const effective = updateChannel.preference ?? updateChannel.installedChannel;
    if (channel === effective) return;
    if (channel === "stable" && effective === "beta") {
      const confirmed = window.confirm(
        "Switch back to stable updates?\n\n" +
        "SoundDeck may install an older version that can't read boards or settings saved in the beta."
      );
      if (!confirmed) return;
    }
    try {
      setUpdateChannelState(await window.sounddeck.setUpdateChannel(channel));
    } catch {
      // Preference didn't stick; leave the selector on the persisted state.
    }
  }

  async function updateRunAtStartup(enabled: boolean, hideOnStartup = startupSettings.hideOnStartup ?? true) {
    const requestToken = ++startupSettingsRequestTokenRef.current;
    const previous = startupSettings;
    setStartupSettings({ ...startupSettings, enabled, hideOnStartup, reason: undefined });
    setStartupUpdateStatus("saving");
    try {
      const next = await window.sounddeck.setRunAtStartup(enabled, { hideOnStartup });
      if (requestToken !== startupSettingsRequestTokenRef.current) return;
      setStartupSettings(next);
      setStartupUpdateStatus(next.ok ? "idle" : "error");
    } catch {
      if (requestToken !== startupSettingsRequestTokenRef.current) return;
      setStartupSettings(previous);
      setStartupUpdateStatus("error");
    }
  }

  const onPadChange = useEventCallback(updateSound);
  const onPadDelete = useEventCallback(deleteSound);
  const onPadGrab = useEventCallback(startPadDrag);
  const onPadRelease = useCallback((pressId: string) => soundTriggers.release(pressId), [soundTriggers]);

  if (!library || !activeBoard) {
    return (
      <main className="app">
        <TitleBar status={engineStatus} />
        <div className="boot">Loading…</div>
      </main>
    );
  }

  const canCheckForUpdates = capabilities?.updateChecksSupported === true;
  const sendOutput = direct ? "Direct mic" : virtualOutputMode === "manual" ? "saved output" : "virtual mic";
  const soundOutputs = {
    monitor: "Headphones",
    virtual: sendOutput[0].toUpperCase() + sendOutput.slice(1),
    both: `Headphones + ${sendOutput}`
  };
  const directIssue = direct && (windowsAudio?.otherUser || windowsAudio?.message ||
    (windowsAudio?.endpointId && directStatus?.endpointId === windowsAudio.endpointId &&
      (directStatus.message || directStatus.state === "unavailable" || directStatus.state === "reconnecting")));
  const cableIssue = cableStatus && cableStatus.state !== "ready" && cableStatus.state !== "connecting";
  const micHint = directIssue || cableIssue ? "Check mic" : direct && !windowsAudio?.endpointId ? "Set up mic" : "";
  const message = typeof lastMessage === "string" ? lastMessage : directIssue ? "Check microphone" : lastMessage.audio;
  const isGlobalView = view === "devices" || view === "settings" || view === "hotkeys";
  const globalViewTitle = view === "devices" ? "Devices" : view === "settings" ? "Settings" : "Hotkeys";
  return (
    <main
      className="app"
      onDragOver={(event) => {
        if (!cancelTopLevelDrag(event)) return;
        setDropActive(true);
      }}
      onDragLeave={() => setDropActive(false)}
      onDrop={(event) => {
        if (!cancelTopLevelDrag(event)) return;
        setDropActive(false);
        void importFiles(Array.from(event.dataTransfer.files));
      }}
    >
      <TitleBar status={engineStatus} />

      <aside className="sidebar">
        <div className="sideLabel">Boards</div>
        <nav className="boards" aria-label="Boards">
          {library.boards.map((board) => (
            <div
              key={board.id}
              data-board-id={board.id}
              className={`${board.id === activeBoard.id ? "boardButton active" : "boardButton"}${dragOverBoardId === board.id && board.id !== activeBoard.id ? " dropTarget" : ""}`}
              role="button"
              aria-current={view === "board" && board.id === activeBoard.id ? "page" : undefined}
              aria-label={board.name}
              tabIndex={0}
              onClick={() => selectBoard(board.id)}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
                event.preventDefault();
                selectBoard(board.id);
              }}
            >
              <span className="dot" style={{ background: board.color }} />
              <span className="boardName">{board.name}</span>
              {board.switchHotkey && <kbd className="boardHotkey" title={`Switch with ${board.switchHotkey}`}>{formatAccelerator(board.switchHotkey)}</kbd>}
              <button
                className="deleteBoardButton"
                title={library.boards.length <= 1 ? "Keep at least one board" : `Delete ${board.name}`}
                aria-label={library.boards.length <= 1 ? "Keep at least one board" : `Delete ${board.name}`}
                disabled={library.boards.length <= 1}
                onClick={(event) => {
                  event.stopPropagation();
                  deleteBoard(board.id);
                }}
              >
                <X size={15} />
              </button>
            </div>
          ))}
        </nav>
        <button className="wideButton" onClick={addBoard}><Plus size={16} /> New board</button>
        <div className="sideNav">
          <button className={view === "recorder" ? "active" : ""} onClick={() => setView("recorder")}><Mic size={18} /> Recorder</button>
          <div className="sideNavDivider" />
          <button className={view === "devices" ? "active" : ""} onClick={() => setView("devices")}
            aria-label="Devices" title={micHint ? directStatus?.message || micHint : undefined}>
            <Headphones size={18} /> Devices
            {micHint && <span className="micHint" data-warning={Boolean(directIssue || cableIssue)}>{micHint}</span>}
          </button>
          <button className={view === "settings" ? "active" : ""} onClick={() => setView("settings")}><Settings size={18} /> Settings</button>
          <div className="sideNavItem">
            <button className={view === "hotkeys" ? "active" : ""} onClick={() => setView("hotkeys")}><Keyboard size={18} /> Hotkeys</button>
            <Switch
              label="All hotkeys"
              title={`${library.settings.hotkeysEnabled ? "Hotkeys on" : "Hotkeys off"}${library.settings.toggleHotkeysHotkey ? ` · ${formatAccelerator(library.settings.toggleHotkeysHotkey)}` : ""}`}
              checked={library.settings.hotkeysEnabled}
              onChange={(hotkeysEnabled) => changeSettings({ hotkeysEnabled })}
            />
          </div>
        </div>
        {appVersion && (
          <div className="appVersionRow">
            <span className="appVersion">v{appVersion}</span>
            {canCheckForUpdates && (
              <>
                <button
                  className="checkUpdatesButton" type="button"
                  title={updateCheckStatus === "checking" ? "Checking for updates…" : updateCheckStatus === "up-to-date" ? "You're up to date" : updateCheckStatus === "error" ? "Couldn't check for updates" : "Check for updates"}
                  aria-label="Check for updates"
                  disabled={updateCheckStatus === "checking"}
                  onClick={() => void checkForUpdates()}
                >
                  <RefreshCw size={12} className={updateCheckStatus === "checking" ? "spin" : ""} />
                </button>
                {updateCheckStatus === "up-to-date" && <span className="checkUpdatesResult">Up to date</span>}
                {updateCheckStatus === "error" && <span className="checkUpdatesResult checkUpdatesResult-error">Check failed</span>}
              </>
            )}
          </div>
        )}
      </aside>

      <section className="workspace">
        <header className="topbar">
          {isGlobalView ? (
            <>
              <h1>{globalViewTitle}</h1>
              {message && <p className="topbarMeta" role="status">{message}</p>}
            </>
          ) : (
            <>
              <div className="topbarTitleBlock">
                <BoardTitle key={activeBoard.id} name={activeBoard.name} onRename={(name) => updateBoard(activeBoard.id, { name })} />
                <p className="topbarMeta" title={message || undefined}>
                  {activeBoard.sounds.length} {activeBoard.sounds.length === 1 ? "sound" : "sounds"}
                  {message && <span role="status"> · {message}</span>}
                </p>
              </div>
              {view === "board" && (
                <div className="boardHotkeyControl" title="Switch to this board from any app">
                  <Keyboard size={15} />
                  <HotkeyCapture action={`Switch to ${activeBoard.name}`} placeholder="Set board hotkey" value={activeBoard.switchHotkey || ""} onChange={(switchHotkey) => updateBoard(activeBoard.id, { switchHotkey })} />
                </div>
              )}
            </>
          )}
          {view === "board" && (
            <div className="topActions">
              <button title="Open the library folder" onClick={async () => { await persistence.flush(); await window.sounddeck.revealLibrary(); }}><FolderOpen size={16} /> Library</button>
              <button onClick={() => setUrlImportOpen(true)}><Link size={16} /> Import from URL</button>
              <button title={`Save ${activeBoard.name} and its sounds to a .sdboard file`} onClick={() => void exportBoard(activeBoard)}><Upload size={16} /> Export board</button>
              <button title={`Import a .sdboard file to replace ${activeBoard.name} and its sounds`} onClick={() => void restoreBoard()}><Download size={16} /> Import board</button>
            </div>
          )}
        </header>

        {view === "board" && (
          <div className={library.settings.hotkeysEnabled ? "boardView" : "boardView hotkeysPaused"}>
            <div className={dropActive ? "dropZone active" : "dropZone"} data-empty={!activeBoard.sounds.length || undefined}>
              <Upload size={19} />
              <span>Drop audio files here</span>
              <label>
                Browse files
                <input type="file" multiple accept=".wav,.mp3,.ogg,.flac,.m4a,.aac,.webm,audio/*" onChange={(event) => void importFiles(Array.from(event.currentTarget.files || []))} />
              </label>
            </div>
            <PadGrid
              gridRef={gridRef}
              layoutRef={padLayoutRef}
              boardId={activeBoard.id}
              sounds={activeBoard.sounds}
              outputLabels={soundOutputs}
              engine={engineRef.current}
              selectedId={selectedSoundId}
              playingIds={playingIds}
              failedHotkeys={failedHotkeys}
              draggingId={draggingSoundId}
              onPlay={triggerSound}
              onStop={stopSound}
              onRelease={onPadRelease}
              onEditClip={setEditingClipId}
              onSelect={setSelectedSoundId}
              onDelete={onPadDelete}
              onChange={onPadChange}
              onGrabStart={onPadGrab}
            />
            {selectedSound && <SoundEditor sound={selectedSound} outputLabels={soundOutputs} hotkeyTapFallback={hotkeyFallsBackToTap(selectedSound.hotkey, hotkeyResults, capabilities?.hotkeys)} onChange={(patch) => updateSound(selectedSound.id, patch)} onClose={() => setSelectedSoundId("")} />}
            {editingClipSound && (
              <ClipEditor
                key={editingClipSound.id}
                sound={editingClipSound}
                engine={engineRef.current}
                onChange={(patch) => updateSound(editingClipSound.id, patch)}
                onReplaceMedia={(patch) => replaceSoundMedia(editingClipSound, patch)}
                onClose={() => setEditingClipId("")}
              />
            )}
          </div>
        )}

        {view === "devices" && (
          <DevicePanel
            windowsRoute={windowsRoute}
            linux={linuxAudio && { ...linuxAudio, busy: linuxBusy, change: changeLinuxAudio }}
            library={library}
            engine={engineRef.current}
            inputDevices={inputDevices}
            outputDevices={outputDevices}
            defaultInputLabel={defaultInputLabel}
            defaultOutputLabel={defaultOutputLabel}
            virtualOutputLabel={virtualOutputLabel}
            waitingForRecorder={Boolean(watchedCableLabel) && cableCaptureDemand === false}
            platform={platform}
            candidate={recommendedVirtualAudio}
            processingStatus={echoPaused ? { ...microphoneProcessingStatus, echoCancellation: "paused" } : microphoneProcessingStatus}
            deviceStatus={microphoneDenied ? {
              ...deviceStatus, microphone: { ...microphoneDeviceStatus, permissionDenied: true }
            } : deviceStatus}
            preferredMicrophoneLabel={preferredMicrophoneLabel}
            activeMicrophoneLabel={activeMicrophoneLabel}
            preferredMonitorLabel={preferredMonitorLabel}
            activeMonitorLabel={activeMonitorLabel}
            onRefresh={() => {
              void microphonePermissionRefresh.current?.();
              return trackAudioConfiguration(audioConfigurationRef, refreshDevicesAndRetryPreferredDevices(true));
            }}
            onChange={changeSettings}
          />
        )}

        {view === "settings" && (
          <SettingsPanel
            windowsRoute={windowsRoute}
            settings={library.settings}
            soundCount={library.boards.reduce((count, board) => count + board.sounds.length, 0)}
            startupSettings={startupSettings}
            startupUpdateStatus={startupUpdateStatus}
            capabilities={capabilities}
            updateChannel={updateChannel}
            onChangeSettings={changeSettings}
            outputLabels={soundOutputs}
            onApplyDefault={applyToCurrentSounds}
            onChangeStartup={(enabled, hideOnStartup) => void updateRunAtStartup(enabled, hideOnStartup)}
            onChangeUpdateChannel={(channel) => void changeUpdateChannel(channel)}
          />
        )}

        {view === "hotkeys" && (
          <HotkeyPanel
            library={library}
            results={hotkeyResults}
            onRetry={() => setHotkeyAttempt((attempt) => attempt + 1)}
            corsairState={corsairState}
            capabilities={capabilities}
            onChangeSettings={changeSettings}
            onChangeSound={updateSound}
            onChangeBoard={updateBoard}
          />
        )}

        {view === "recorder" && (
          <RecorderPanel
            engine={engineRef.current}
            platform={platform}
            permissionDenied={microphoneDenied}
            direct={Boolean(direct && library.settings.directMicEndpointId)}
            inputDevices={inputDevices}
            preferredMicrophoneLabel={recorderMicrophoneLabel}
            onNotice={setMessage}
            onImport={async (result) => {
              const sound = soundFromImport(result, activeBoard.sounds.length, libraryRef.current?.settings.soundDefaults);
              if (!sound) return;
              updateLibrary((current) => ({
                ...current,
                boards: current.boards.map((board) => board.id === activeBoard.id ? { ...board, sounds: [...board.sounds, sound], updatedAt: now() } : board)
              }), "burst");
              engineRef.current?.preload(sound).then((buffer) => updateSound(sound.id, { duration: buffer.duration, waveform: makeWaveform(buffer) })).catch(() => undefined);
              setView("board");
            }}
          />
        )}
      </section>

      {updateStatus && (updateStatus.state === "downloading" || updateStatus.state === "ready") && !updateDismissed && (
        <UpdateToast
          status={updateStatus}
          onInstall={() => void window.sounddeck.installUpdate()}
          onDismiss={() => setUpdateDismissed(true)}
        />
      )}

      {urlImportOpen && (
        <UrlImportModal
          onClose={() => setUrlImportOpen(false)}
          onImport={importUrl}
        />
      )}
    </main>
  );
}

type UrlImportState = "waiting" | "importing" | "canceling" | "imported" | "failed" | "canceled";
type UrlImportJob = { id: string; url: string; state: UrlImportState };

const urlImportLabels: Record<UrlImportState, string> = {
  waiting: "Waiting",
  importing: "Importing…",
  canceling: "Canceling…",
  imported: "Imported",
  failed: "Failed",
  canceled: "Canceled"
};

function UrlImportModal({ onClose, onImport }: { onClose: () => void; onImport: (url: string, jobId: string) => Promise<MediaImportResult[]> }) {
  const [urls, setUrls] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [jobs, setJobs] = useState<UrlImportJob[]>([]);
  const [failures, setFailures] = useState<MediaImportResult[]>([]);
  const canceledJobs = useRef(new Set<string>());
  const parsedUrls = urls.split(/\r?\n/).map((url) => url.trim()).filter(Boolean);

  function setJobState(id: string, state: UrlImportState) {
    setJobs((current) => current.map((job) => job.id === id ? { ...job, state } : job));
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!parsedUrls.length || busy) return;
    const batch = parsedUrls.map((url): UrlImportJob => ({ id: crypto.randomUUID(), url, state: "waiting" }));
    const failed: MediaImportResult[] = [];
    const remaining: string[] = [];
    const counts = { imported: 0, failed: 0, canceled: 0 };
    canceledJobs.current.clear();
    setJobs(batch);
    setBusy(true);
    setStatus("");
    setFailures([]);
    // One request per URL: each can be canceled on its own, and finished
    // sounds reach the board without waiting for the rest of the batch.
    for (const { id, url } of batch) {
      let results: MediaImportResult[] = [];
      let canceled = canceledJobs.current.has(id);
      if (!canceled) {
        setJobState(id, "importing");
        try {
          results = await onImport(url, id);
          if (!results.length) results = [{ ok: false, sourcePath: url, reason: "No audio found." }];
        } catch (error) {
          console.error("URL import failed", error);
          results = [{ ok: false, sourcePath: url, reason: "Couldn't download audio. Try again." }];
        }
        canceled = results.some((result) => result.canceled);
      }
      const importedCount = results.filter((result) => result.ok).length;
      const errors = results.filter((result) => !result.ok && !result.canceled);
      counts.imported += importedCount;
      counts.failed += errors.length;
      if (canceled) counts.canceled += 1;
      failed.push(...errors);
      if (!importedCount) remaining.push(url);
      setJobState(id, canceled ? "canceled" : importedCount ? "imported" : "failed");
    }
    setBusy(false);
    setFailures(failed);
    if (!counts.failed && !counts.canceled) {
      onClose();
      return;
    }
    // Keep only what is left to retry so it can't import a sound twice.
    setUrls(remaining.join("\n"));
    setStatus(`${(["imported", "failed", "canceled"] as const).filter((key) => counts[key]).map((key) => `${counts[key]} ${key}`).join(", ")}.`);
  }

  function cancelJobs(targets: UrlImportJob[]) {
    for (const { id } of targets) {
      canceledJobs.current.add(id);
      void window.sounddeck.cancelDownload(id).catch(() => undefined);
    }
    const ids = new Set(targets.map((job) => job.id));
    setJobs((current) => current.map((job) => !ids.has(job.id) ? job
      : job.state === "importing" ? { ...job, state: "canceling" }
      : job.state === "waiting" ? { ...job, state: "canceled" } : job));
  }

  const cancelable = jobs.filter((job) => job.state === "waiting" || job.state === "importing");
  const currentJob = jobs.findIndex((job) => job.state === "importing" || job.state === "canceling") + 1;

  return (
    <div className="modalOverlay" role="presentation">
      <form className="urlImportDialog" onSubmit={submit}>
        <header>
          <strong>Import from URL</strong>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close URL import"><X size={16} /></button>
        </header>
        {busy ? (
          <ul className="urlImportJobs" aria-label="URL imports">
            {jobs.map((job) => (
              <li key={job.id} data-state={job.state}>
                <span title={job.url}>{job.url}</span>
                <small>{urlImportLabels[job.state]}</small>
                {cancelable.includes(job) && (
                  <button type="button" onClick={() => cancelJobs([job])} aria-label={`Cancel ${job.url}`}><X size={14} /> Cancel</button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <label>
            One URL per line
            <textarea
              value={urls}
              placeholder="https://..."
              onChange={(event) => setUrls(event.target.value)}
              autoFocus
            />
          </label>
        )}
        <div className="urlImportFooter">
          <span role="status">{busy ? (currentJob ? `Importing ${currentJob} of ${jobs.length}` : "") : status}</span>
          {busy
            ? <button key="cancel" type="button" className="urlImportCancelAll" disabled={!cancelable.length} onClick={() => cancelJobs(cancelable)}><X size={16} /> Cancel all</button>
            : <button
                key="import"
                type="submit"
                disabled={!parsedUrls.length}
                onClick={(event) => {
                  // A fast cancel can put Import under the second click of a double-click.
                  if (event.detail > 1) event.preventDefault();
                }}
              ><Download size={16} /> Import</button>}
        </div>
        {failures.length > 0 && (
          <div className="urlImportErrors" role="alert">
            {failures.map((result) => (
              <p key={`${result.sourceUrl || result.sourcePath}-${result.reason}`}>{result.sourceUrl || result.sourcePath}: {result.reason}</p>
            ))}
          </div>
        )}
      </form>
    </div>
  );
}

function UpdateToast({ status, onInstall, onDismiss }: { status: Extract<UpdateStatus, { state: "downloading" } | { state: "ready" }>; onInstall: () => void; onDismiss: () => void }) {
  const percent = Math.max(0, Math.min(100, Math.round(status.state === "downloading" ? status.percent ?? 0 : 100)));
  return (
    <aside className="updateToast" role="status" data-state={status.state}>
      <div className="updateToastIcon">
        {status.state === "downloading" ? <Download size={17} /> : <RotateCcw size={17} />}
      </div>
      <div className="updateToastBody">
        {status.state === "downloading" ? (
          <>
            <strong>Downloading update{status.version ? ` ${status.version}` : ""}</strong>
            <div className="updateProgress"><span style={{ width: `${percent}%` }} /></div>
            <small>{percent}%</small>
          </>
        ) : (
          <>
            <strong>Update {status.version} ready</strong>
            <div className="updateToastActions">
              <button className="updatePrimary" onClick={onInstall}>Restart to update</button>
              <button className="updateLater" onClick={onDismiss}>Later</button>
            </div>
          </>
        )}
      </div>
      {status.state === "downloading" && (
        <button className="updateToastClose" title="Hide" aria-label="Hide update notification" onClick={onDismiss}><X size={14} /></button>
      )}
    </aside>
  );
}

function BoardTitle({ name, onRename }: { name: string; onRename: (name: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  function commit() {
    const trimmed = draft.trim();
    if (trimmed && trimmed !== name) onRename(trimmed);
    setEditing(false);
  }

  if (editing) {
    return (
      <input
        ref={inputRef}
        className="boardTitleInput"
        aria-label="Board name"
        style={{ width: `${Math.min(Math.max(draft.length + 3, 12), 42)}ch` }}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
          if (event.key === "Escape") {
            setDraft(name);
            setEditing(false);
          }
        }}
      />
    );
  }

  return (
    <div className="boardTitle">
      <h1>{name}</h1>
      <button
        className="boardTitleEdit"
        title="Rename board"
        aria-label="Rename board"
        onClick={() => {
          setDraft(name);
          setEditing(true);
        }}
      >
        <Pencil size={15} />
      </button>
    </div>
  );
}

type PadActions = {
  onPlay: (sound: SoundSlot, pressId?: string) => void;
  onStop: (soundId: string) => void;
  onRelease: (pressId: string) => void;
  onEditClip: (soundId: string) => void;
  onSelect: (soundId: string) => void;
  onDelete: (soundId: string) => void;
  onChange: (soundId: string, patch: Partial<SoundSlot>) => void;
  onGrabStart: (soundId: string, event: React.PointerEvent) => void;
};

function measurePadLayout(ruler: HTMLElement, grid: HTMLElement): PadLayout | null {
  const pads = Array.from(grid.querySelectorAll(".pad"));
  if (!pads.length) return null;
  const { gridTemplateColumns, columnGap, rowGap } = getComputedStyle(ruler);
  const columns = gridTemplateColumns.split(" ");
  // Rows stretch their pads, so read the heights unstretched. The tallest wins.
  grid.style.alignItems = "start";
  const rowHeight = Math.max(...pads.map((pad) => parseFloat(getComputedStyle(pad).height)));
  grid.style.alignItems = "";
  return { columns: columns.length, columnWidth: parseFloat(columns[0]), columnGap: parseFloat(columnGap), rowHeight, rowGap: parseFloat(rowGap) };
}

// Boards of up to FULL_GRID_PADS mount every pad in a plain CSS grid. Larger ones
// are windowed: only the rows near the viewport are mounted. A windowed grid keeps
// a track for every row, so mounted pads sit in their real cells and the page
// keeps its full height.
function PadGrid({ gridRef, layoutRef, boardId, sounds, outputLabels, engine, selectedId, playingIds, failedHotkeys, draggingId, onPlay, onRelease, ...actions }: PadActions & {
  gridRef: React.RefObject<HTMLDivElement | null>;
  layoutRef: React.RefObject<PadLayout | null>;
  boardId: string;
  sounds: SoundSlot[];
  outputLabels: Record<SoundSlot["outputTarget"], string>;
  engine: AudioEngine | null;
  selectedId: string;
  playingIds: string[];
  failedHotkeys: Set<string>;
  draggingId: string;
}) {
  // Empty until the first pad has been measured.
  const [view, setView] = useState<{ layout: PadLayout; rows: PadRows } | null>(null);
  const [focusedId, setFocusedId] = useState("");
  const [heldPresses, setHeldPresses] = useState<ReadonlyMap<string, string>>(new Map());
  const rulerRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<{ index: number; offset: number } | null>(null);
  const anchoredScrollRef = useRef(-1);
  const pendingTopRef = useRef<number | null>(null);
  const lastTopRef = useRef(0);
  const neededRowsRef = useRef<PadRows>({ first: 0, last: 0 });
  const scrollingDownRef = useRef(true);
  const spareTimerRef = useRef(0);
  const spareIdleRef = useRef(0);
  const orderRef = useRef<SoundSlot[]>([]);
  const slidesRef = useRef(new WeakMap<Element, Animation>());

  const windowed = sounds.length > FULL_GRID_PADS;

  // Another board's pads are all new, so mount only the rows it needs.
  const [shownBoardId, setShownBoardId] = useState(boardId);
  if (boardId !== shownBoardId) {
    setShownBoardId(boardId);
    if (view) setView({ layout: view.layout, rows: neededRowsRef.current });
  }

  const showRows = (layout: PadLayout, top: number) => {
    const travel = top - lastTopRef.current;
    const needed = visiblePadRows(layout, sounds.length, top, window.innerHeight, travel);
    lastTopRef.current = top;
    neededRowsRef.current = needed;
    if (travel) scrollingDownRef.current = travel > 0;
    setView((current) => {
      if (current?.layout !== layout) return { layout, rows: needed };
      const rows = keepPadRows(current.rows, needed, sparePadRows(layout, needed, window.innerHeight));
      return current.rows.first === rows.first && current.rows.last === rows.last ? current : { layout, rows };
    });
    queueSpareRows();
  };

  // Once scrolling pauses, mount spare rows one at a time while the app is idle.
  // The next short scroll then has nothing to mount.
  const queueSpareRows = () => {
    window.clearTimeout(spareTimerRef.current);
    window.cancelIdleCallback(spareIdleRef.current);
    if (windowed) spareTimerRef.current = window.setTimeout(() => { spareIdleRef.current = window.requestIdleCallback(addSpareRow); }, 120);
  };
  const addSpareRow = useEventCallback(() => {
    if (!windowed || !view) return;
    const needed = neededRowsRef.current;
    const rows = addSparePadRow(view.rows, needed, sparePadRows(view.layout, needed, window.innerHeight), padRowCount(view.layout, sounds.length), scrollingDownRef.current);
    if (!rows) return;
    flushSync(() => setView({ layout: view.layout, rows }));
    spareIdleRef.current = window.requestIdleCallback(addSpareRow);
  });
  useEffect(() => () => {
    window.clearTimeout(spareTimerRef.current);
    window.cancelIdleCallback(spareIdleRef.current);
  }, []);

  const updateRows = useEventCallback(() => {
    const grid = gridRef.current;
    const layout = view?.layout ?? (grid && rulerRef.current && measurePadLayout(rulerRef.current, grid));
    if (!grid || !layout) return;
    const top = -grid.getBoundingClientRect().top;
    // Remember the current row before resizing can wrap the header and move the grid.
    if (windowed && top > 0) anchorRef.current ??= padAnchorAt(layout, top);
    showRows(layout, top);
  });

  // A new layout moves every pad. Scroll with the pad that was at the top, and
  // keep it until the user scrolls so that resizing back and forth returns to
  // the same place. The browser's scroll anchoring covers a fully mounted grid.
  const changeLayout = (layout: PadLayout) => {
    const top = -gridRef.current!.getBoundingClientRect().top;
    const nextTop = windowed && anchorRef.current ? padAnchorTop(layout, anchorRef.current) : top;
    if (nextTop !== top) pendingTopRef.current = nextTop;
    showRows(layout, nextTop);
  };

  const updateLayout = useEventCallback(() => {
    const grid = gridRef.current;
    const previous = view?.layout;
    const layout = grid && rulerRef.current && measurePadLayout(rulerRef.current, grid);
    if (!previous) return;
    // An empty board has nothing to measure, so measure again once it has a pad.
    if (!layout) setView(null);
    else if (!samePadLayout(previous, layout)) flushSync(() => changeLayout(layout));
  });

  useLayoutEffect(() => {
    // Scrolls on a plain or empty board don't reach the windowed scroll listener.
    // Start from the new board's actual position, including at the 100-pad cutoff.
    anchorRef.current = null;
    anchoredScrollRef.current = -1;
    updateRows();
  }, [sounds.length, boardId, updateRows]);

  const layout = view?.layout;
  useLayoutEffect(() => {
    layoutRef.current = windowed && layout ? layout : null;
  }, [windowed, layout, layoutRef]);

  useLayoutEffect(() => {
    if (pendingTopRef.current === null) return;
    window.scrollBy(0, gridRef.current!.getBoundingClientRect().top + pendingTopRef.current);
    anchoredScrollRef.current = window.scrollY;
    pendingTopRef.current = null;
  }, [layout, gridRef]);

  // Windowed rows must all be one height. A pad that needs more grows its row
  // and pushes the last pad down, so give every row that height instead.
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!windowed || !layout || !grid) return;
    const pads = grid.querySelectorAll<HTMLElement>(".pad");
    const drift = pads[pads.length - 1].offsetTop - pads[0].offsetTop - padPosition(layout, sounds.length - 1).y;
    if (Math.abs(drift) <= 1) return;
    const measured = rulerRef.current && measurePadLayout(rulerRef.current, grid);
    if (measured && measured.rowHeight > layout.rowHeight) changeLayout({ ...layout, rowHeight: measured.rowHeight });
  }, [windowed, view, sounds]);

  useEffect(() => {
    const observer = new ResizeObserver(updateLayout);
    observer.observe(rulerRef.current!);
    return () => observer.disconnect();
  }, [updateLayout]);

  useEffect(() => {
    if (!windowed) return;
    // Render in the same frame as the scroll so fast scrolling doesn't outrun the pads.
    const onScroll = () => {
      if (Math.abs(window.scrollY - anchoredScrollRef.current) >= 1) anchorRef.current = null;
      // Only the scroll from changeLayout should keep the previous anchor.
      anchoredScrollRef.current = -1;
      flushSync(updateRows);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", updateRows);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", updateRows);
    };
  }, [windowed, updateRows]);

  // Fade in pads that are new to a windowed board (CSS does it on others), and
  // slide the rest to their new slots whenever the order changes. Pads that only
  // scroll into view do neither.
  // Slides start from the previous slot rather than the on-screen position, so
  // rapid reorders don't compound into jumpy deltas.
  useLayoutEffect(() => {
    const previous = orderRef.current;
    if (!layout || (previous.length === sounds.length && previous.every((sound, index) => sound.id === sounds[index].id))) return;
    orderRef.current = sounds;
    const previousIndexes = new Map(previous.map((sound, index) => [sound.id, index]));
    const indexes = new Map(sounds.map((sound, index) => [sound.id, index]));
    gridRef.current?.querySelectorAll<HTMLElement>(".pad").forEach((pad, order) => {
      const from = previousIndexes.get(pad.dataset.soundId!);
      const to = indexes.get(pad.dataset.soundId!)!;
      if (from === to) return;
      if (from === undefined) {
        if (windowed) pad.animate(
          { opacity: [0, 1], transform: ["translateY(14px) scale(0.97)", "none"] },
          { duration: 400, delay: Math.min(order, 6) * 40, easing: "cubic-bezier(0.2, 0.9, 0.3, 1)", fill: "backwards" }
        );
        return;
      }
      const start = padPosition(layout, from);
      const end = padPosition(layout, to);
      slidesRef.current.get(pad)?.cancel();
      slidesRef.current.set(pad, pad.animate(
        [{ transform: `translate(${start.x - end.x}px, ${start.y - end.y}px)` }, { transform: "translate(0px, 0px)" }],
        { duration: 260, easing: "cubic-bezier(0.25, 0.8, 0.25, 1)" }
      ));
    });
  }, [sounds, layout, gridRef]);

  const playPad = useEventCallback((sound: SoundSlot, pressId?: string) => {
    if (pressId) setHeldPresses((current) => new Map(current).set(pressId, sound.id));
    onPlay(sound, pressId);
  });
  const releasePad = useEventCallback((pressId: string) => {
    setHeldPresses((current) => {
      const next = new Map(current);
      return next.delete(pressId) ? next : current;
    });
    onRelease(pressId);
  });

  // Unmounting a held, dragged or focused pad would end the hold, the pointer
  // capture or the focus. The focused pad's neighbours and both ends of the
  // board stay too, so Tab reaches the same pads as if all were mounted.
  const pinned = [0, sounds.length - 1];
  if (draggingId || focusedId || heldPresses.size) {
    const kept = new Set([draggingId, ...heldPresses.values()]);
    sounds.forEach((sound, index) => {
      if (kept.has(sound.id)) pinned.push(index);
      if (sound.id === focusedId) pinned.push(index - 1, index, index + 1);
    });
  }
  const columns = view?.layout.columns ?? 1;
  const mounted = !windowed ? sounds.map((_, index) => index)
    : view ? mountedPads(view.layout, sounds.length, view.rows, pinned) : [0];
  // On return from another page, keep the document tall enough for the current
  // scroll position until the first measured pad supplies the grid's row tracks.
  const measuringStyle = windowed && !view ? { minHeight: window.scrollY + window.innerHeight } : undefined;

  return (
    <>
      <div className="soundGrid padRuler" ref={rulerRef} aria-hidden="true" />
      <div
        className={windowed ? "soundGrid windowed" : "soundGrid"}
        ref={gridRef}
        role={windowed ? "feed" : undefined}
        aria-label={windowed ? "Sounds" : undefined}
        style={windowed && view ? {
          gridTemplateRows: `repeat(${padRowCount(view.layout, sounds.length)}, minmax(${view.layout.rowHeight}px, auto))`,
          "--pad-w": `${view.layout.columnWidth}px`,
          "--pad-h": `${view.layout.rowHeight}px`
        } as React.CSSProperties : measuringStyle}
        onFocus={(event) => setFocusedId(event.target.closest<HTMLElement>(".pad")?.dataset.soundId ?? "")}
        onBlur={(event) => {
          // Moving to another pad is handled by its focus event. Unpinning here
          // would unmount that pad first. The element also stays active when the
          // whole window loses focus.
          if (event.currentTarget.contains(event.relatedTarget) || document.activeElement === event.target) return;
          setFocusedId("");
        }}
      >
        {windowed && view && <div className="padPlaceholders" style={{ gridRow: `1 / ${Math.floor(sounds.length / columns) + 1}` }} aria-hidden="true" />}
        {mounted.map((index) => {
          const sound = sounds[index];
          return (
            <SoundPad
              key={sound.id}
              {...actions}
              sound={sound}
              row={windowed ? Math.floor(index / columns) + 1 : undefined}
              column={windowed ? index % columns + 1 : undefined}
              position={windowed ? index + 1 : undefined}
              boardSize={windowed ? sounds.length : undefined}
              outputLabel={outputLabels[sound.outputTarget]}
              engine={engine}
              selected={selectedId === sound.id}
              playing={playingIds.includes(sound.id)}
              hotkeyProblem={failedHotkeys.has(sound.id)}
              dragging={draggingId === sound.id}
              onPlay={playPad}
              onRelease={releasePad}
            />
          );
        })}
      </div>
    </>
  );
}

const SoundPad = React.memo(function SoundPad(props: PadActions & {
  sound: SoundSlot;
  // Set when only part of the board is mounted.
  row?: number;
  column?: number;
  position?: number;
  boardSize?: number;
  outputLabel: string;
  engine: AudioEngine | null;
  selected: boolean;
  playing: boolean;
  hotkeyProblem: boolean;
  dragging: boolean;
}) {
  const { sound } = props;
  // Decided on mount, so crossing FULL_GRID_PADS doesn't fade the whole board again.
  const [fadeIn] = useState(!props.position);
  const heldPointers = useRef(new Map<number, string>());
  const heldKeys = useRef(new Map<string, string>());
  const onReleaseRef = useRef(props.onRelease);
  onReleaseRef.current = props.onRelease;

  const releasePointer = (event: React.PointerEvent) => {
    const pressId = heldPointers.current.get(event.pointerId);
    if (!pressId) return;
    heldPointers.current.delete(event.pointerId);
    props.onRelease(pressId);
  };
  const releaseKeys = () => {
    for (const pressId of heldKeys.current.values()) onReleaseRef.current(pressId);
    heldKeys.current.clear();
  };
  useEffect(() => () => {
    for (const pressId of heldPointers.current.values()) onReleaseRef.current(pressId);
    heldPointers.current.clear();
    releaseKeys();
  }, [sound.triggerMode]);
  // Switching apps mid-hold can deliver the key up elsewhere without blurring the pad.
  useEffect(() => {
    const releaseHidden = () => { if (document.visibilityState === "hidden") releaseKeys(); };
    window.addEventListener("blur", releaseKeys);
    document.addEventListener("visibilitychange", releaseHidden);
    return () => {
      window.removeEventListener("blur", releaseKeys);
      document.removeEventListener("visibilitychange", releaseHidden);
    };
  }, []);

  const clipDuration = Number.isFinite(sound.duration)
    ? Math.max(0, Math.min(sound.trimEndSec ?? sound.duration!, sound.duration!) - Math.max(0, sound.trimStartSec ?? 0))
    : sound.duration;
  return (
    <article
      className={`pad${fadeIn ? " fadeIn" : ""}${props.selected ? " selected" : ""}${props.playing ? " playing" : ""}${props.dragging ? " dragging" : ""}`}
      data-sound-id={sound.id}
      aria-label={props.position ? sound.title : undefined}
      aria-posinset={props.position}
      aria-setsize={props.boardSize}
      style={{ "--pad": sound.color, gridRow: props.row, gridColumn: props.column } as React.CSSProperties}
    >
      <div
        className="padDrag"
        title="Drag to reorder or move to another board"
        aria-label="Drag to reorder or move to another board"
        onPointerDown={(event) => props.onGrabStart(sound.id, event)}
      >
        <GripVertical size={15} />
      </div>
      <button className="padMain" onClick={() => props.onSelect(sound.id)}>
        <PadIcon sound={sound} />
        <strong>{sound.title}</strong>
        <span>{formatDuration(clipDuration)} · {formatBytes(sound.size)}</span>
        <div className="waveWrap">
          {/* Mount the measured bars once instead of animating thousands of placeholder heights at import. */}
          <Wave key={sound.waveform?.length ? "measured" : "placeholder"} peaks={sound.waveform} color={sound.color} />
          <Playhead engine={props.engine} soundId={sound.id} duration={sound.duration} active={props.playing} />
        </div>
      </button>
      <div className="padControls">
        {sound.triggerMode === "hold" ? (
          <button
            title="Hold to play"
            aria-label="Hold to play"
            style={{ touchAction: "none" }}
            onPointerDown={(event) => {
              if (event.button !== 0 || heldPointers.current.has(event.pointerId)) return;
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.setPointerCapture(event.pointerId);
              const pressId = crypto.randomUUID();
              heldPointers.current.set(event.pointerId, pressId);
              props.onPlay(sound, pressId);
            }}
            onPointerUp={releasePointer}
            onPointerCancel={releasePointer}
            onLostPointerCapture={releasePointer}
            onKeyDown={(event) => {
              if (event.key !== " " && event.key !== "Enter") return;
              event.preventDefault();
              if (event.repeat || heldKeys.current.has(event.key)) return;
              const pressId = crypto.randomUUID();
              heldKeys.current.set(event.key, pressId);
              props.onPlay(sound, pressId);
            }}
            onKeyUp={(event) => {
              const pressId = heldKeys.current.get(event.key);
              if (!pressId) return;
              event.preventDefault();
              heldKeys.current.delete(event.key);
              props.onRelease(pressId);
            }}
            onBlur={releaseKeys}
          >
            <Play size={15} />
          </button>
        ) : (
          <button title={props.playing ? "Stop" : "Play"} onClick={() => props.playing ? props.onStop(sound.id) : props.onPlay(sound)}>
            {props.playing ? <Square size={15} /> : <Play size={15} />}
          </button>
        )}
        <button title="Edit clip" onClick={() => props.onEditClip(sound.id)}><Scissors size={15} /></button>
        <button title="Loop" aria-label="Loop" aria-pressed={sound.loop} className={sound.loop ? "toggled" : ""} onClick={() => props.onChange(sound.id, { loop: !sound.loop })}>∞</button>
        <button title="Edit sound" onClick={() => props.onSelect(sound.id)}><Settings size={15} /></button>
        <button title="Delete sound" onClick={() => props.onDelete(sound.id)}><Trash2 size={15} /></button>
      </div>
      <div className="padMeta">
        <PadHotkey value={sound.hotkey} problem={props.hotkeyProblem} onChange={(hotkey) => props.onChange(sound.id, { hotkey })} />
        <span className="padVolume"><Volume2 size={11} /> {Math.round(sound.volume * 100)}%</span>
        <span className="padOutput" title={props.outputLabel}>{sound.outputTarget === "both" ? "Both" : props.outputLabel}</span>
      </div>
      {props.playing && <div className="padGlow" />}
    </article>
  );
});

// Captures a key combo: keys accumulate while held and the combo commits once
// everything is released, so any combination of keys can be bound. Only one
// capture can be active app-wide (starting a new one cancels the previous),
// and the global hotkey engine is suspended while capturing.
function useHotkeyCapture(onChange: (value: string) => void) {
  const [capturing, setCapturing] = useState(false);
  const [preview, setPreview] = useState("");
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    if (!capturing) return;
    const stop = () => setCapturing(false);
    const release = claimCaptureSlot(stop);
    void window.sounddeck.setHotkeyCapture(true);
    const held = new Set<string>();
    const combo: string[] = [];
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        stop();
        return;
      }
      const token = eventToToken(event);
      if (!token) return;
      held.add(event.code);
      if (!combo.includes(token)) combo.push(token);
      setPreview(orderTokens(combo).join("+"));
    };
    const onKeyUp = (event: KeyboardEvent) => {
      held.delete(event.code);
      if (held.size || !combo.length) return;
      // A lone modifier is almost always a mistake; reset and keep listening.
      if (combo.length === 1 && MODIFIER_TOKENS.includes(combo[0])) {
        combo.length = 0;
        setPreview("");
        return;
      }
      onChangeRef.current(orderTokens(combo).join("+"));
      stop();
    };
    const onPointerDown = () => stop();
    const onBlur = () => stop();
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("blur", onBlur);
    const offCapturedHotkey = window.sounddeck.onCapturedHotkey((key) => {
      onChangeRef.current(key);
      stop();
    });
    return () => {
      // If a newer capture claimed the slot it has already re-enabled
      // suspension; sending false here would resume global hotkeys under it.
      if (release()) void window.sounddeck.setHotkeyCapture(false);
      setPreview("");
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("blur", onBlur);
      offCapturedHotkey();
    };
  }, [capturing]);

  return { capturing, preview, start: () => setCapturing(true) };
}

function PadHotkey({ value, problem, onChange }: { value: string; problem: boolean; onChange: (value: string) => void }) {
  const { capturing, preview, start } = useHotkeyCapture(onChange);

  return (
    <button
      className={`padHotkey${capturing ? " capturing" : ""}${problem ? " problem" : ""}`}
      title={capturing ? "Press Esc to cancel" : value ? "Change hotkey" : "Set hotkey"}
      aria-label={!capturing && !value ? "Set hotkey" : undefined}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={start}
    >
      {capturing ? (preview ? formatAccelerator(preview) : "Press keys…") : value ? formatAccelerator(value) : "Hotkey"}
    </button>
  );
}

function PadIcon({ sound }: { sound: SoundSlot }) {
  // Picking the same picture can repair a missing file without changing its URL.
  const [failedSound, setFailedSound] = useState<SoundSlot>();
  return (
    <span className="padIcon" style={{ background: sound.color }}>
      {sound.image && sound !== failedSound ? <img src={sound.image} alt="" draggable={false} onError={() => setFailedSound(sound)} /> : sound.title.slice(0, 1).toUpperCase()}
    </span>
  );
}

const PAD_ICON_IMAGE_SIZE = 96;

async function fileToIconDataUrl(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.max(PAD_ICON_IMAGE_SIZE / bitmap.width, PAD_ICON_IMAGE_SIZE / bitmap.height);
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);
  const canvas = document.createElement("canvas");
  canvas.width = PAD_ICON_IMAGE_SIZE;
  canvas.height = PAD_ICON_IMAGE_SIZE;
  const context = canvas.getContext("2d")!;
  context.drawImage(bitmap, (PAD_ICON_IMAGE_SIZE - width) / 2, (PAD_ICON_IMAGE_SIZE - height) / 2, width, height);
  bitmap.close();
  return canvas.toDataURL("image/png");
}

// The bars bob in three phases. Grouping them by phase takes three animations per pad instead of one per bar.
const wavePhase = (index: number) => index % 3 === 2 ? 2 : index % 2 === 0 ? 1 : 0;

const Wave = React.memo(function Wave({ peaks, color }: { peaks?: number[]; color: string }) {
  const bars = peaks?.length ? fitPeaks(peaks) : Array.from({ length: 36 }, (_, index) => (index % 5) / 5 + 0.15);
  return (
    <div className="wave">
      {[0, 1, 2].map((phase) => (
        <div key={phase} style={{ gridTemplateColumns: `repeat(${bars.length}, minmax(1px, 1fr))` }}>
          {bars.map((peak, index) => wavePhase(index) === phase && <i key={index} style={{ gridColumn: index + 1, height: `${Math.max(10, peak * 100)}%`, background: color }} />)}
        </div>
      ))}
    </div>
  );
});

function Playhead({ engine, soundId, duration, active }: { engine: AudioEngine | null; soundId: string; duration?: number; active: boolean }) {
  const lineRef = useRef<HTMLDivElement>(null);

  // The compositor moves the line between playback changes, so it costs no work per frame here.
  useLayoutEffect(() => {
    if (!active || !engine || !duration) return;
    let animation: Animation | undefined;
    const sync = () => {
      animation?.cancel();
      const line = lineRef.current;
      const playhead = engine.getPlayhead(soundId);
      if (!line) return;
      line.style.opacity = playhead ? "1" : "0";
      if (!playhead) return;
      const { position, start, end, rate, loop } = playhead;
      animation = line.animate(playheadKeyframes(start, end, duration), {
        duration: ((end - start) / rate) * 1000,
        iterations: loop ? Infinity : 1,
        // A retrigger can start just after this frame's timestamp. Hold the trim start until then.
        fill: "both"
      });
      animation.startTime = performance.now() - ((position - start) / rate) * 1000;
    };
    sync();
    const unsubscribe = engine.subscribePlayback(sync);
    return () => {
      unsubscribe();
      animation?.cancel();
    };
  }, [engine, soundId, duration, active]);

  if (!active || !duration) return null;
  return <div className="playhead" ref={lineRef} />;
}

function SoundEditor({ sound, outputLabels, hotkeyTapFallback, onChange, onClose }: {
  sound: SoundSlot;
  outputLabels: Record<SoundSlot["outputTarget"], string>;
  hotkeyTapFallback: boolean;
  onChange: (patch: Partial<SoundSlot>) => void;
  onClose: () => void;
}) {
  const imageInputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (!panelRef.current?.contains(event.target as Node)) onClose();
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [onClose]);

  async function pickImage(file: File | undefined) {
    if (!file) return;
    try {
      onChange({ image: await window.sounddeck.storeImage(await fileToIconDataUrl(file)) });
    } catch (error) {
      console.error("Could not load icon image", error);
    }
  }

  return (
    <aside className="inspector" ref={panelRef}>
      <header><strong>Edit sound</strong><button onClick={onClose} aria-label="Close sound editor"><X size={16} /></button></header>
      <label>Title<input value={sound.title} onChange={(event) => onChange({ title: event.target.value })} /></label>
      <label>Color<input type="color" value={sound.color} onChange={(event) => onChange({ color: event.target.value })} /></label>
      <div className="inspectorField">
        <span>Icon</span>
        <div className="iconImageRow">
          <PadIcon sound={sound} />
          <button onClick={() => imageInputRef.current?.click()}><ImageIcon size={15} /> {sound.image ? "Replace" : "Choose image"}</button>
          {sound.image && <button onClick={() => onChange({ image: undefined })}><X size={15} /> Remove</button>}
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            hidden
            onChange={(event) => {
              void pickImage(event.currentTarget.files?.[0]);
              event.currentTarget.value = "";
            }}
          />
        </div>
      </div>
      <SoundPlaybackFields value={sound} outputLabels={outputLabels} onChange={onChange} />
      <div className="inspectorField">
        <span>Hotkey</span>
        <HotkeyCapture action={sound.title} value={sound.hotkey} placeholder="Assign hotkey" onChange={(hotkey) => onChange({ hotkey })} />
      </div>
      {sound.triggerMode === "hold" && hotkeyTapFallback && <p className="inspectorHint">This hotkey plays on tap. Releasing it won't stop the sound.</p>}
    </aside>
  );
}

function TrimInput({ label, value, min, max, onChange }: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
}) {
  const [text, setText] = useState(value.toFixed(2));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setText(value.toFixed(2));
  }, [value, focused]);

  const commit = () => {
    const trimmed = text.trim();
    if (trimmed === "") {
      setText(value.toFixed(2));
      return;
    }
    const v = Number(trimmed);
    if (Number.isFinite(v)) onChange(Math.min(Math.max(min, v), max));
    else setText(value.toFixed(2));
  };

  return (
    <label>{label}
      <input
        type="number"
        min={min}
        max={max}
        step={0.01}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => { setFocused(false); commit(); }}
        onKeyDown={(e) => { if (e.key === "Enter") { e.currentTarget.blur(); } }}
      />
      <span className="clipTimeUnit">s</span>
    </label>
  );
}

function SpeedInput({ value, min, max, onChange }: { value: number; min: number; max: number; onChange: (v: number) => void }) {
  const [text, setText] = useState(value.toFixed(2));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setText(value.toFixed(2));
  }, [value, focused]);

  const commit = () => {
    const trimmed = text.trim();
    if (trimmed === "") {
      setText(value.toFixed(2));
      return;
    }
    const v = Number(trimmed);
    if (Number.isFinite(v) && v > 0) onChange(Math.min(Math.max(min, v), max));
    else setText(value.toFixed(2));
  };

  return (
    <label>Speed
      <input
        type="number"
        min={min}
        max={max}
        step={0.25}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => { setFocused(false); commit(); }}
        onKeyDown={(e) => { if (e.key === "Enter") { e.currentTarget.blur(); } }}
      />
      <span className="clipTimeUnit">×</span>
    </label>
  );
}

function EffectSlider({ label, value, min, max, step, unit = "", onChange }: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  onChange: (value: number) => void;
}) {
  const display = unit === "%" ? Math.round(value * 100) : Math.round(value * 100) / 100;
  const numberValue = unit === "%" ? Math.round(value * 100) : value;
  const numberMin = unit === "%" ? min * 100 : min;
  const numberMax = unit === "%" ? max * 100 : max;
  const numberStep = unit === "%" ? step * 100 : step;
  const fromNumber = (raw: number) => unit === "%" ? raw / 100 : raw;
  const [text, setText] = useState(String(numberValue));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setText(String(numberValue));
  }, [focused, numberValue]);

  const commit = () => {
    const trimmed = text.trim();
    if (trimmed === "") {
      setText(String(numberValue));
      return;
    }
    const next = Number(trimmed);
    if (Number.isFinite(next)) {
      const clamped = Math.min(numberMax, Math.max(numberMin, next));
      onChange(fromNumber(clamped));
      setText(String(clamped));
    } else {
      setText(String(numberValue));
    }
  };

  return (
    <label className="effectSlider">
      <span>{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} />
      <input
        type="number"
        min={numberMin}
        max={numberMax}
        step={numberStep}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => { setFocused(false); commit(); }}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
      />
      <em>{unit || display}</em>
    </label>
  );
}

function LiveEffectsEditor({ effects, onChange }: { effects?: SoundEffects; onChange: (effects: SoundEffects) => void }) {
  const normalized = normalizeSoundEffects(effects);
  const [resetting, spinReset] = useIconSpin();
  const [openRows, setOpenRows] = useState(() => ({
    pitch: normalized.pitchEnabled,
    eq: normalized.eq.enabled,
    compressor: normalized.compressor.enabled,
    limiter: normalized.limiter.enabled,
    reverb: normalized.reverb.enabled
  }));
  const effectsActive = soundEffectsAreActive(normalized);
  const effectsChanged = !soundEffectsAreDefault(normalized);
  const toggleRow = (row: keyof typeof openRows) => (event: React.SyntheticEvent<HTMLDetailsElement>) => {
    const open = event.currentTarget.open;
    setOpenRows((current) => current[row] === open ? current : { ...current, [row]: open });
  };
  const update = (patch: Partial<SoundEffects>) => onChange(normalizeSoundEffects({ ...normalized, ...patch }));
  const pitchSummary = normalized.pitchEnabled ? `${normalized.pitchSemitones > 0 ? "+" : ""}${normalized.pitchSemitones} st` : "Off";
  const updateEq = (patch: Partial<SoundEffects["eq"]>) => update({ eq: { ...normalized.eq, ...patch } });
  const updateCompressor = (patch: Partial<SoundEffects["compressor"]>) => update({ compressor: { ...normalized.compressor, ...patch } });
  const updateLimiter = (patch: Partial<SoundEffects["limiter"]>) => update({ limiter: { ...normalized.limiter, ...patch } });
  const updateReverb = (patch: Partial<SoundEffects["reverb"]>) => update({ reverb: { ...normalized.reverb, ...patch } });
  const chips = [
    normalized.pitchEnabled ? `Pitch ${normalized.pitchSemitones > 0 ? "+" : ""}${normalized.pitchSemitones} st` : "",
    normalized.eq.enabled ? `EQ ${normalized.eq.lowGainDb}/${normalized.eq.midGainDb}/${normalized.eq.highGainDb} dB` : "",
    normalized.compressor.enabled ? `Comp ${normalized.compressor.ratio}:1` : "",
    normalized.limiter.enabled ? `Limit ${normalized.limiter.ceilingDb} dB` : "",
    normalized.reverb.enabled ? `Reverb ${Math.round(normalized.reverb.mix * 100)}%` : ""
  ].filter(Boolean);

  return (
    <section className="liveEffects">
      <header>
        <div>
          <strong>Live effects</strong>
          {effectsActive && <span>{chips.join(" · ")}</span>}
        </div>
        <button onClick={() => void spinReset(() => onChange(getDefaultSoundEffects()))} disabled={!effectsChanged}><RefreshCcw size={14} className={resetting ? "spinCcw" : ""} /> Reset effects</button>
      </header>
      <div className="effectRows">
        <details className="effectRow" open={openRows.pitch} onToggle={toggleRow("pitch")}>
          <summary>
            <span className="effectToggle"><input aria-label="Enable pitch" type="checkbox" checked={normalized.pitchEnabled} onClick={(event) => event.stopPropagation()} onChange={(event) => update({ pitchEnabled: event.target.checked })} /> Pitch</span>
            <em>{pitchSummary}</em>
          </summary>
          <EffectSlider label="Semitones" value={normalized.pitchSemitones} min={-24} max={24} step={1} unit="st" onChange={(pitchSemitones) => update({ pitchSemitones })} />
        </details>
        <details className="effectRow" open={openRows.eq} onToggle={toggleRow("eq")}>
          <summary>
            <span className="effectToggle"><input aria-label="Enable EQ" type="checkbox" checked={normalized.eq.enabled} onClick={(event) => event.stopPropagation()} onChange={(event) => updateEq({ enabled: event.target.checked })} /> EQ</span>
            <em>{normalized.eq.enabled ? `${normalized.eq.lowGainDb}/${normalized.eq.midGainDb}/${normalized.eq.highGainDb} dB` : "Off"}</em>
          </summary>
          <EffectSlider label="Low" value={normalized.eq.lowGainDb} min={-12} max={12} step={1} unit="dB" onChange={(lowGainDb) => updateEq({ lowGainDb })} />
          <EffectSlider label="Mid" value={normalized.eq.midGainDb} min={-12} max={12} step={1} unit="dB" onChange={(midGainDb) => updateEq({ midGainDb })} />
          <EffectSlider label="High" value={normalized.eq.highGainDb} min={-12} max={12} step={1} unit="dB" onChange={(highGainDb) => updateEq({ highGainDb })} />
        </details>
        <details className="effectRow" open={openRows.compressor} onToggle={toggleRow("compressor")}>
          <summary>
            <span className="effectToggle"><input aria-label="Enable compressor" type="checkbox" checked={normalized.compressor.enabled} onClick={(event) => event.stopPropagation()} onChange={(event) => updateCompressor({ enabled: event.target.checked })} /> Compressor</span>
            <em>{normalized.compressor.enabled ? `${normalized.compressor.thresholdDb} dB · ${normalized.compressor.ratio}:1` : "Off"}</em>
          </summary>
          <EffectSlider label="Threshold" value={normalized.compressor.thresholdDb} min={-60} max={0} step={1} unit="dB" onChange={(thresholdDb) => updateCompressor({ thresholdDb })} />
          <EffectSlider label="Ratio" value={normalized.compressor.ratio} min={1} max={20} step={1} unit=":1" onChange={(ratio) => updateCompressor({ ratio })} />
          <EffectSlider label="Attack" value={normalized.compressor.attackMs} min={0} max={1000} step={1} unit="ms" onChange={(attackMs) => updateCompressor({ attackMs })} />
          <EffectSlider label="Release" value={normalized.compressor.releaseMs} min={10} max={1000} step={10} unit="ms" onChange={(releaseMs) => updateCompressor({ releaseMs })} />
        </details>
        <details className="effectRow" open={openRows.limiter} onToggle={toggleRow("limiter")}>
          <summary>
            <span className="effectToggle"><input aria-label="Enable limiter" type="checkbox" checked={normalized.limiter.enabled} onClick={(event) => event.stopPropagation()} onChange={(event) => updateLimiter({ enabled: event.target.checked })} /> Limiter</span>
            <em>{normalized.limiter.enabled ? `${normalized.limiter.ceilingDb} dB` : "Off"}</em>
          </summary>
          <EffectSlider label="Ceiling" value={normalized.limiter.ceilingDb} min={-12} max={0} step={1} unit="dB" onChange={(ceilingDb) => updateLimiter({ ceilingDb })} />
        </details>
        <details className="effectRow" open={openRows.reverb} onToggle={toggleRow("reverb")}>
          <summary>
            <span className="effectToggle"><input aria-label="Enable reverb" type="checkbox" checked={normalized.reverb.enabled} onClick={(event) => event.stopPropagation()} onChange={(event) => updateReverb({ enabled: event.target.checked })} /> Reverb</span>
            <em>{normalized.reverb.enabled ? `${Math.round(normalized.reverb.mix * 100)}% · ${normalized.reverb.decaySec}s` : "Off"}</em>
          </summary>
          <EffectSlider label="Mix" value={normalized.reverb.mix} min={0} max={1} step={0.01} unit="%" onChange={(mix) => updateReverb({ mix })} />
          <EffectSlider label="Decay" value={normalized.reverb.decaySec} min={0.1} max={6} step={0.1} unit="s" onChange={(decaySec) => updateReverb({ decaySec })} />
        </details>
      </div>
    </section>
  );
}

function clipCutError(reason?: string) {
  switch (reason) {
    case "app-is-shutting-down": return "SoundDeck is closing. Try again after reopening it.";
    case "outside-media-root": return "You can only cut files in the SoundDeck library.";
    case "ffmpeg-unavailable": return "SoundDeck needs FFmpeg to cut clips. Try reinstalling SoundDeck.";
    case "unsupported-extension": return "SoundDeck can't cut this file type.";
    default: return reason || "Couldn't cut this clip.";
  }
}

function ClipEditor({ sound, engine, onChange, onReplaceMedia, onClose }: {
  sound: SoundSlot;
  engine: AudioEngine | null;
  onChange: (patch: Partial<SoundSlot>) => void;
  onReplaceMedia: (patch: Partial<SoundSlot>) => void;
  onClose: () => void;
}) {
  const [clip, setClip] = useState<{ duration: number; peaks: number[] } | null>(null);
  const [resetting, spinReset] = useIconSpin();
  const [loadError, setLoadError] = useState(false);
  const [previewState, setPreviewState] = useState<"stopped" | "playing" | "paused">("stopped");
  const [previewError, setPreviewError] = useState(false);
  const playheadSec = useRef(0);
  const playheadRef = useRef<HTMLDivElement>(null);
  const timeRef = useRef<HTMLElement>(null);
  const [showDone, setShowDone] = useState(false);
  const [cropping, setCropping] = useState(false);
  const [cropError, setCropError] = useState("");
  const trackRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const closed = new AbortController();
    setClip(null);
    setLoadError(false);
    engine?.waveform(sound, 120, closed.signal).then((loaded) => {
      if (!closed.signal.aborted) setClip(loaded);
    }).catch(() => {
      if (!closed.signal.aborted) setLoadError(true);
    });
    return () => closed.abort();
  }, [engine, sound.id, sound.mediaPath]);

  // Stop preview playback when leaving the editor.
  useLayoutEffect(() => () => { engine?.previewStop(); }, [engine]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !cropping) {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        if (showDone) setShowDone(false);
        else onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, showDone, cropping]);

  const duration = clip?.duration ?? sound.duration ?? 0;
  const peaks = clip?.peaks ?? sound.waveform ?? [];
  const start = Math.min(Math.max(0, sound.trimStartSec ?? 0), duration);
  const end = Math.min(Math.max(start, sound.trimEndSec ?? duration), duration) || duration;
  const rate = sound.playbackRate ?? 1;
  const trimRef = useRef({ start, end });
  trimRef.current = { start, end };
  const trimmed = start > 0.005 || end < duration - 0.005;
  const edited = trimmed || Math.abs(rate - 1) > 0.001;
  const endThreshold = end - 0.01;

  // Keep frame updates local to the marker and clock, outside React's render loop.
  const setPlayhead = useCallback((seconds: number, updateTime = true) => {
    const position = Math.min(Math.max(seconds, start), end);
    playheadSec.current = position;
    const marker = playheadRef.current;
    if (marker && duration) {
      marker.style.transform = `translateX(${position / duration * 100}cqw)`;
      marker.setAttribute("aria-valuenow", String(position));
    }
    if (updateTime && timeRef.current) timeRef.current.textContent = `${(position - start).toFixed(2)}s`;
  }, [start, end, duration]);

  function onPreviewStarted(decoded?: AudioBuffer) {
    // A retry can recover a failed waveform load.
    if (decoded && !clip) {
      setClip({ duration: decoded.duration, peaks: makeWaveform(decoded, 120) });
      setLoadError(false);
    }
  }

  function onPreviewFailed() {
    setPreviewState("stopped");
    setPreviewError(true);
  }

  // Re-cue on trim or speed changes. Volume and effects already update the live voice.
  useLayoutEffect(() => {
    const current = previewState === "playing" && engine?.isPreviewing() ? engine.getPreviewPosition() : null;
    setPlayhead(current ?? playheadSec.current);
    if (previewState !== "playing" || !engine) return;
    // Edits and scrubs can reach the end. Only Play and Restart should rewind.
    if (playheadSec.current >= endThreshold && playheadSec.current > start) {
      engine.previewPause();
      setPreviewState("stopped");
      return;
    }
    setPreviewError(false);
    engine.previewPlay(sound, playheadSec.current, rate).then(onPreviewStarted, onPreviewFailed);
    let frame = 0;
    // Long clips can take many frames to advance a pixel. Refresh the clock at
    // 10 Hz and only draw extra frames when the marker has visibly moved.
    const secondsPerPixel = duration / ((trackRef.current?.clientWidth || 1) * window.devicePixelRatio);
    let lastTimeUpdate = 0;
    const tick = (now: number) => {
      const playing = engine.isPreviewing();
      const pos = engine.getPreviewPosition();
      const updateTime = !playing || now - lastTimeUpdate >= 100;
      if (updateTime) lastTimeUpdate = now;
      if (pos !== null && (updateTime || Math.abs(pos - playheadSec.current) >= secondsPerPixel)) {
        setPlayhead(pos, updateTime);
      }
      if (!playing) {
        setPreviewState("stopped");
        return;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [previewState, engine, start, endThreshold, duration, rate, setPlayhead]);

  function playPreview() {
    if (playheadSec.current >= endThreshold) setPlayhead(start);
    setPreviewState("playing");
  }

  function pausePreview() {
    if (!engine) return;
    engine.previewPause();
    const pos = engine.getPreviewPosition();
    if (pos !== null) setPlayhead(pos);
    setPreviewState("paused");
  }

  function restartPreview() {
    if (!engine || !duration) return;
    setPlayhead(start);
    if (previewState === "playing") engine.previewRestart(sound, rate).then(onPreviewStarted, onPreviewFailed);
    else setPreviewState("playing");
  }

  function dragHandle(which: "start" | "end") {
    return (event: React.PointerEvent) => {
      if (!duration) return;
      event.preventDefault();
      event.stopPropagation();
      const resume = previewState === "playing";
      if (resume) pausePreview();
      const move = (moveEvent: PointerEvent) => {
        const rect = trackRef.current?.getBoundingClientRect();
        if (!rect || !rect.width) return;
        const time = Math.min(Math.max(0, ((moveEvent.clientX - rect.left) / rect.width) * duration), duration);
        if (which === "start") onChange({ trimStartSec: Math.min(time, trimRef.current.end - 0.05) });
        else onChange({ trimEndSec: Math.max(time, trimRef.current.start + 0.05) });
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", up);
        if (resume) setPreviewState("playing");
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", up);
      move(event.nativeEvent);
    };
  }

  function seekFromClientX(clientX: number) {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || !rect.width || !duration) return start;
    return Math.min(Math.max(((clientX - rect.left) / rect.width) * duration, start), end);
  }

  function scrub(event: React.PointerEvent) {
    if (!duration || !engine) return;
    event.preventDefault();
    event.stopPropagation();
    const resume = previewState === "playing";
    if (resume) pausePreview();
    const move = (moveEvent: PointerEvent) => {
      if (!trackRef.current) return;
      const time = seekFromClientX(moveEvent.clientX);
      setPlayhead(time);
      void engine.previewSeek(sound, time, false, rate);
    };
    const up = (upEvent: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (upEvent.type === "pointerup") move(upEvent);
      if (resume) setPreviewState("playing");
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    move(event.nativeEvent);
  }

  async function cutPermanently() {
    if (!engine || cropping) return;
    setCropping(true);
    setCropError("");
    try {
      const result = await window.sounddeck.cropMedia({ mediaPath: sound.mediaPath, ext: sound.ext, startSec: start, endSec: end, rate, sampleRate: engine.sampleRate });
      if (!result.ok || !result.mediaPath) {
        setCropError(clipCutError(result.reason));
        setCropping(false);
        return;
      }
      // Verify the new file actually decodes before we replace the original and delete it.
      let decoded: { duration: number; peaks: number[] };
      try {
        decoded = await engine.inspect({ ...sound, mediaPath: result.mediaPath, duration: (end - start) / rate });
      } catch {
        engine.invalidate(result.mediaPath);
        await window.sounddeck.deleteMedia(result.mediaPath).catch(() => undefined);
        setCropError("Couldn't read the new clip. Your original is unchanged.");
        setCropping(false);
        return;
      }
      onReplaceMedia({
        mediaPath: result.mediaPath,
        storedName: result.storedName,
        size: result.size,
        ext: result.ext,
        mime: result.mime,
        trimStartSec: 0,
        trimEndSec: undefined,
        playbackRate: 1,
        duration: decoded.duration,
        waveform: decoded.peaks
      });
      onClose();
    } catch (error) {
      console.error("Clip cut failed", error);
      setCropError("Couldn't cut this clip.");
      setCropping(false);
    }
  }

  function openDone() {
    engine?.previewStop();
    setPreviewState("stopped");
    setCropError("");
    setShowDone(true);
  }

  const startPct = duration ? (start / duration) * 100 : 0;
  const endPct = duration ? (end / duration) * 100 : 100;
  const clipLength = Math.max(0, end - start);

  return (
    <div
      className="modalOverlay"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          onClose();
        }
      }}
    >
      <div className="clipEditor">
        <header>
          <strong>Clip editor</strong>
          <span className="clipTitle">{sound.title}</span>
          <button onClick={onClose} aria-label="Close clip editor"><X size={16} /></button>
        </header>
        {loadError && !clip && !previewError && <p className="clipError">Couldn't load this clip.</p>}
        {previewError && <p className="clipError" role="alert">Couldn't start the preview.</p>}
        <div className={`clipTrack${loadError || !peaks.length ? " loading" : ""}`} ref={trackRef} onPointerDown={scrub}>
          <div className="clipWave">
            {(peaks.length ? peaks : Array.from({ length: 120 }, () => 0.2)).map((peak, index, all) => {
              const position = (index + 0.5) / all.length;
              const inside = duration ? position * duration >= start && position * duration <= end : true;
              return <i key={index} className={inside ? "" : "outside"} style={{ height: `${Math.max(8, peak * 100)}%`, background: sound.color }} />;
            })}
          </div>
          <div className="clipRegion" style={{ left: `${startPct}%`, width: `${Math.max(0, endPct - startPct)}%` }} />
          {duration > 0 && <div className="clipPlayhead" ref={playheadRef} role="slider" aria-label="Playhead" aria-valuemin={start} aria-valuemax={end} tabIndex={0} />}
          <div className="clipHandle start" style={{ left: `${startPct}%` }} onPointerDown={dragHandle("start")} role="slider" aria-label="Clip start" aria-valuenow={start} aria-valuemin={0} aria-valuemax={duration} tabIndex={0} />
          <div className="clipHandle end" style={{ left: `${endPct}%` }} onPointerDown={dragHandle("end")} role="slider" aria-label="Clip end" aria-valuenow={end} aria-valuemin={0} aria-valuemax={duration} tabIndex={0} />
        </div>
        <div className="clipTimes">
          <TrimInput label="Start" value={start} min={0} max={Math.max(0, end - 0.05)} onChange={(v) => onChange({ trimStartSec: v })} />
          <TrimInput label="End" value={end} min={Math.min(start + 0.05, duration)} max={duration} onChange={(v) => onChange({ trimEndSec: v })} />
          <TrimInput label="Length" value={clipLength} min={Math.min(0.05, duration - start)} max={Math.max(0, duration - start)} onChange={(v) => onChange({ trimEndSec: Math.min(start + v, duration) })} />
          <SpeedInput value={rate} min={0.25} max={4} onChange={(playbackRate) => onChange({ playbackRate })} />
          <span className="clipPlayheadTime">Playhead <em ref={timeRef} /> / {clipLength.toFixed(2)}s</span>
        </div>
        <LiveEffectsEditor effects={sound.effects} onChange={(effects) => onChange({ effects })} />
        <div className="clipActions">
          <button className="clipPreview" onClick={previewState === "playing" ? pausePreview : playPreview} disabled={!engine || !duration}>
            {previewState === "playing" ? <Pause size={15} /> : <Play size={15} />}{previewState === "playing" ? "Pause" : previewState === "paused" ? "Resume" : "Play"}
          </button>
          <button onClick={restartPreview} disabled={!duration}><RotateCcw size={15} /> Restart</button>
          <button onClick={() => void spinReset(() => onChange({ trimStartSec: 0, trimEndSec: undefined, playbackRate: 1 }))} disabled={!edited}><RefreshCcw size={15} className={resetting ? "spinCcw" : ""} /> Reset trim and speed</button>
          <button className="clipDone" onClick={openDone} disabled={!duration}><Save size={15} /> Done</button>
        </div>
      </div>
      {showDone && (
        <div className="modalOverlay clipDoneOverlay" onPointerDown={(event) => { if (event.target === event.currentTarget && !cropping) setShowDone(false); }}>
          <div className="clipDoneDialog">
            <header>
              <strong>Finish editing</strong>
              <button onClick={() => setShowDone(false)} disabled={cropping} aria-label="Close"><X size={16} /></button>
            </header>
            <p>Both options save your edits. Cutting permanently applies trim and speed to the audio. Live effects stay editable.</p>
            {cropError && <p className="clipError">{cropError}</p>}
            <div className="clipDoneActions">
              <button onClick={onClose} disabled={cropping}>Keep original</button>
              <button className="danger" onClick={() => void cutPermanently()} disabled={cropping}>
                <Scissors size={15} /> {cropping ? "Cutting…" : "Cut clip permanently"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function SegmentedRadioGroup<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  const groupRef = useRef<HTMLDivElement>(null);
  function focusOption(option: T) {
    groupRef.current?.querySelector<HTMLButtonElement>(`button[data-value="${option}"]`)?.focus();
  }
  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const index = options.findIndex((option) => option.value === value);
    let nextIndex = index;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") nextIndex = (index + 1) % options.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") nextIndex = (index - 1 + options.length) % options.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = options.length - 1;
    else return;
    event.preventDefault();
    const next = options[nextIndex].value;
    focusOption(next);
    if (next !== value) onChange(next);
  }
  return (
    <div ref={groupRef} className="segmented" role="radiogroup" aria-label={label} onKeyDown={handleKeyDown}>
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            data-value={option.value}
            data-state={selected ? "on" : "off"}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function StatusBadge({ state, children }: { state: string; children: React.ReactNode }) {
  return <em className="settingsBadge" data-state={state}>{children}</em>;
}

function ExternalControlSettings() {
  const platform = window.sounddeck.getPlatformSync();
  const pluginSupported = platform === "win32" || platform === "darwin";
  const [status, setStatus] = useState<ControlStatus>({ enabled: false, port: CONTROL_DEFAULT_PORT, token: "", allowLan: false, listening: false, clients: [], error: null });
  const [port, setPort] = useState(String(CONTROL_DEFAULT_PORT));
  const [issue, setIssue] = useState("");
  const [portIssue, setPortIssue] = useState("");
  const [copied, setCopied] = useState(false);
  const [pluginStatus, setPluginStatus] = useState<StreamDeckStatus | null>(null);
  const [pluginIssue, setPluginIssue] = useState("");
  const [openingPlugin, setOpeningPlugin] = useState(false);
  const [dismissedPluginVersion, setDismissedPluginVersion] = useState("");

  useEffect(() => {
    if (!pluginSupported) return;
    let mounted = true;
    let generation = 0;
    const refresh = async () => {
      const request = ++generation;
      try {
        const next = await window.sounddeck.getStreamDeckStatus();
        if (!mounted || request !== generation) return;
        setPluginStatus(next);
        if (isPluginUpdateDismissed(next.bundledVersion)) setDismissedPluginVersion(next.bundledVersion);
      } catch { /* Status is advisory; installing remains available. */ }
    };
    void refresh();
    const unsubscribe = window.sounddeck.onControlStatus(() => void refresh());
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => void refresh(), 10_000);
    return () => {
      mounted = false;
      unsubscribe();
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [pluginSupported]);

  async function openPlugin() {
    setPluginIssue("");
    setOpeningPlugin(true);
    try {
      const result = await window.sounddeck.installStreamDeckPlugin();
      if (!result.ok) setPluginIssue(pluginInstallError(result.reason));
    } catch {
      setPluginIssue(pluginInstallError());
    } finally {
      setOpeningPlugin(false);
    }
  }

  function dismissPluginNotice() {
    if (!pluginStatus) return;
    dismissPluginUpdate(pluginStatus.bundledVersion);
    setDismissedPluginVersion(pluginStatus.bundledVersion);
  }

  useEffect(() => {
    let mounted = true;
    const receive = (next: ControlStatus) => {
      if (!mounted) return;
      setStatus(next);
    };
    const unsubscribe = window.sounddeck.onControlStatus(receive);
    void window.sounddeck.getControlSettings().then((next) => {
      receive(next);
      if (mounted) setPort(String(next.port));
    }).catch(() => { if (mounted) setIssue("Couldn't load external control settings."); });
    return () => { mounted = false; unsubscribe(); };
  }, []);

  async function apply(patch: ControlSettingsPatch) {
    setIssue("");
    try {
      const next = await window.sounddeck.setControlSettings(patch);
      setStatus(next);
    } catch {
      setIssue("Couldn't save external control settings.");
    }
  }

  function applyPort() {
    const value = Number(port);
    if (!/^\d+$/.test(port) || !Number.isInteger(value) || value < 1 || value > 65535) {
      setPortIssue("Enter a port from 1 to 65535.");
      return;
    }
    setPortIssue("");
    if (value !== status.port || status.error) void apply({ port: value });
  }

  async function copyToken() {
    try {
      await navigator.clipboard.writeText(status.token);
      setCopied(true);
    } catch {
      setIssue("Couldn't copy the token.");
    }
  }

  async function regenerateToken() {
    setIssue("");
    setCopied(false);
    try {
      setStatus(await window.sounddeck.regenerateControlToken());
    } catch {
      setIssue("Couldn't regenerate the token.");
    }
  }

  const portError = portIssue || status.error?.message;
  const description = pluginSupported
    ? "Lets Stream Deck and other apps with your token control SoundDeck."
    : "Lets apps with your token control SoundDeck.";
  return (
    <SettingsCard title="External control">
      <SettingsRow icon={<Radio size={16} />} title="Enable external control" description={description} issue={issue && <span role="alert">{issue}</span>}>
        {status.enabled && <StatusBadge state={status.listening ? "active" : "unavailable"}>{status.listening ? "Listening" : "Offline"}</StatusBadge>}
        <Switch label="Enable external control" checked={status.enabled} onChange={(enabled) => void apply({ enabled })} />
      </SettingsRow>
      {pluginSupported && (
        <SettingsRow icon={<Gamepad2 size={16} />} title="Stream Deck" issue={pluginIssue && <span role="alert">{pluginIssue}</span>}>
          <button className="settingsButton" disabled={openingPlugin} onClick={() => void openPlugin()}>Install plugin</button>
        </SettingsRow>
      )}
      {pluginSupported && pluginStatus?.updateAvailable && dismissedPluginVersion !== pluginStatus.bundledVersion && (
        <SettingsNotice tone="ready" icon={<Download size={16} />} title="Stream Deck plugin update available" action={<>
          <button className="settingsButton" disabled={openingPlugin} onClick={() => void openPlugin()}>Update plugin</button>
          <button className="settingsButton" onClick={dismissPluginNotice}>Dismiss</button>
        </>}>
          If Stream Deck can't update the plugin, remove the old version first.
        </SettingsNotice>
      )}
      <SettingsRow title="Port" issue={portError && <span id="control-port-error" role="alert">{portError}</span>}>
        <input className="controlPort" type="number" min={1} max={65535} step={1} aria-label="External control port" aria-invalid={Boolean(portError)} aria-describedby={portError ? "control-port-error" : undefined} value={port} onChange={(event) => { setPort(event.target.value); setPortIssue(""); }} onBlur={applyPort} />
      </SettingsRow>
      <SettingsRow icon={<ShieldCheck size={16} />} title="Access token" description="Regenerating the token disconnects all clients.">
        <button className="settingsButton" onClick={() => void copyToken()}>{copied ? "Copied" : "Copy"}</button>
        <button className="settingsButton" onClick={() => void regenerateToken()}>Regenerate</button>
      </SettingsRow>
      <SettingsRow title="Allow connections from other devices" description="This sends your token over the network without encryption.">
        <Switch label="Allow connections from other devices" checked={status.allowLan} onChange={(allowLan) => void apply({ allowLan })} />
      </SettingsRow>
      {status.enabled && <SettingsRow title="Connected clients">
        <div className="controlClients">
          {status.clients.length ? status.clients.map((client, index) => <span key={`${client.name}:${index}`}>{client.name} <small>{client.version}</small></span>) : <span>None</span>}
        </div>
      </SettingsRow>}
    </SettingsCard>
  );
}

function SettingsPanel({ windowsRoute, settings, soundCount, startupSettings, startupUpdateStatus, capabilities, updateChannel, onChangeSettings, outputLabels, onApplyDefault, onChangeStartup, onChangeUpdateChannel }: {
  windowsRoute: WindowsRoute | null;
  settings: SoundLibrary["settings"];
  soundCount: number;
  startupSettings: StartupSettings;
  startupUpdateStatus: StartupUpdateStatus;
  capabilities: AppCapabilities | null;
  updateChannel: UpdateChannelState | null;
  onChangeSettings: (patch: Partial<SoundLibrary["settings"]>) => void;
  outputLabels: Record<SoundSlot["outputTarget"], string>;
  onApplyDefault: (key: keyof SoundDefaults) => void;
  onChangeStartup: (enabled: boolean, hideOnStartup?: boolean) => void;
  onChangeUpdateChannel: (channel: UpdateChannel) => void;
}) {
  const effectiveChannel = updateChannel ? updateChannel.preference ?? updateChannel.installedChannel : null;
  const startupSupported = capabilities?.runAtStartupSupported ?? startupSettings.supported;
  const disabled = !startupSupported || startupUpdateStatus === "saving";
  const hideOnStartup = startupSettings.hideOnStartup ?? true;
  const startupNeedsApproval = startupSettings.status === "requires-approval" || startupSettings.status === "not-approved";
  const linuxStartup = capabilities?.platform === "linux";
  const hiddenStartupDisabled = disabled || startupNeedsApproval || (linuxStartup && !startupSettings.enabled);
  const hiddenStartupLabel = linuxStartup ? "Start minimized at sign-in" : "Start hidden at sign-in";
  const startupCopy = !startupSupported
    ? startupSettings.reason === "portable-build"
      ? "Install SoundDeck to open it at sign-in."
      : startupSettings.reason === "flatpak-build"
      ? "Use your desktop’s startup settings to open the Flatpak at sign-in."
      : linuxStartup ? "Open at sign-in is available in the packaged Linux app." : "Available on Windows and macOS."
    : startupUpdateStatus === "saving" ? "Saving…"
    : startupUpdateStatus === "error" ? "Couldn't save startup settings."
    : startupSettings.reason ? "Couldn't read startup settings."
    : startupNeedsApproval
      ? capabilities?.platform === "darwin"
        ? "Allow SoundDeck to open at login in System Settings."
        : "Allow SoundDeck in Windows Settings → Apps → Startup."
      : undefined;
  return (
    <div className="settingsPanel">
      <SettingsCard id="sound-defaults" title="Defaults for new sounds" description="New imports and recordings use these settings.">
        <SoundPlaybackFields
          value={settings.soundDefaults}
          outputLabels={outputLabels}
          onChange={(patch) => onChangeSettings({ soundDefaults: { ...settings.soundDefaults, ...patch } })}
          bulk={{ soundCount, onApply: onApplyDefault }}
        />
      </SettingsCard>

      {windowsRoute && <WindowsAudioSettings route={windowsRoute} />}

      <ExternalControlSettings />

      <SettingsCard title="Startup">
        <SettingsRow icon={<Power size={16} />} title="Open at sign-in" description={startupCopy} disabled={disabled}>
          <Switch label="Open at sign-in" checked={startupSettings.enabled} disabled={disabled} onChange={(enabled) => onChangeStartup(enabled)} />
        </SettingsRow>
        <SettingsRow icon={hideOnStartup ? <EyeOff size={16} /> : <Eye size={16} />} title={hiddenStartupLabel} disabled={hiddenStartupDisabled}>
          <Switch label={hiddenStartupLabel} checked={hideOnStartup} disabled={hiddenStartupDisabled} onChange={(hidden) => onChangeStartup(startupSettings.enabled, hidden)} />
        </SettingsRow>
      </SettingsCard>

      {capabilities?.updateChecksSupported && effectiveChannel && (
        <SettingsCard title="Updates">
          <SettingsRow
            icon={effectiveChannel === "beta" ? <FlaskConical size={16} /> : <ShieldCheck size={16} />}
            title="Update channel"
            description={effectiveChannel === "beta" && "Switching to Stable may install an older version."}
          >
            <SegmentedRadioGroup
              label="Update channel"
              value={effectiveChannel}
              options={[{ value: "stable", label: "Stable" }, { value: "beta", label: "Beta" }]}
              onChange={onChangeUpdateChannel}
            />
          </SettingsRow>
        </SettingsCard>
      )}
    </div>
  );
}

const ICON_SPIN_MS = 700;

// Spins an icon while an action runs, always finishing a full rotation so instant actions still register visually.
function useIconSpin() {
  const [spinning, setSpinning] = useState(false);
  const spinningRef = useRef(false);
  const spin = useCallback(async (action: () => unknown) => {
    if (spinningRef.current) return;
    spinningRef.current = true;
    setSpinning(true);
    const startedAt = performance.now();
    try {
      await action();
    } finally {
      const elapsed = performance.now() - startedAt;
      const remaining = Math.max(1, Math.ceil(elapsed / ICON_SPIN_MS)) * ICON_SPIN_MS - elapsed;
      window.setTimeout(() => {
        spinningRef.current = false;
        setSpinning(false);
      }, remaining);
    }
  }, []);
  return [spinning, spin] as const;
}

const MIC_METER_FLOOR_DB = -60;
const MIC_GR_RANGE_DB = 24;

function micMeterFill(db: number) {
  return Math.min(1, Math.max(0, (db - MIC_METER_FLOOR_DB) / -MIC_METER_FLOOR_DB));
}

function micDbText(db: number) {
  return db <= MIC_METER_FLOOR_DB ? "−∞" : formatDb(db, 0).replace(" dB", "");
}

const echoCancellationStatusText: Record<MicrophoneProcessingStatus["echoCancellation"], string> = {
  disabled: "Waiting for mic",
  paused: "Paused",
  active: "Active",
  unavailable: "Unavailable"
};

const noiseSuppressionStatusText: Record<MicrophoneProcessingStatus["noiseSuppression"], string> = {
  disabled: "Off",
  standby: "Waiting for mic",
  loading: "Loading model",
  active: "Active",
  unavailable: "Unavailable"
};

function MicFilterChain({ settings, processingStatus, engine, onChange }: {
  settings: AudioSettings;
  processingStatus: MicrophoneProcessingStatus;
  engine: AudioEngine | null;
  onChange: (patch: Partial<AudioSettings>, save?: "continuous") => void;
}) {
  const chain = settings.micChain;
  const [editingId, setEditingId] = useState("");
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [drag, setDrag] = useState<{ from: number; over: number; offset: number; slot: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const gearRefs = useRef(new Map<string, HTMLButtonElement>());
  const focusGripId = useRef("");
  const activeCount = activeMicChainCount(settings);
  const editing = chain.find((entry) => entry.id === editingId);
  const nativeEcho = isDirectMic(settings) && Boolean(settings.directMicEndpointId);
  const echoSupported = nativeEcho || navigator.mediaDevices?.getSupportedConstraints?.().echoCancellation === true;
  const echoPaused = processingStatus.echoCancellation === "paused";
  const canBypass = processingStatus.filterChain === "active" && settings.monitorMicToHeadphones && !settings.micMonitorMuted && settings.micMonitorVolume > 0;
  const setChain = (micChain: MicChainEntry[]) => onChange({ micChain });

  useEffect(() => {
    if (!engine) return;
    const subscribe = () => engine.subscribeMicMeters((reading) => {
      const root = rootRef.current;
      if (!root) return;
      for (const element of root.querySelectorAll<HTMLElement>("[data-meter]")) {
        const key = element.dataset.meter!;
        const level = key === "in" || key === "out";
        const db = level
          ? (reading ? (key === "in" ? reading.inputDb : reading.outputDb) : MIC_METER_FLOOR_DB)
          : reading?.gainReductionDb[key] ?? 0;
        if (element.dataset.meterText === undefined) element.style.transform = `scaleX(${level ? micMeterFill(db) : Math.min(1, -db / MIC_GR_RANGE_DB)})`;
        else element.textContent = level ? micDbText(db) : Math.abs(db) < 0.05 ? "0.0" : `−${Math.abs(db).toFixed(1)}`;
      }
    });
    let unsubscribe: (() => void) | undefined;
    function syncVisibility() {
      if (document.hidden) {
        unsubscribe?.();
        unsubscribe = undefined;
      } else {
        unsubscribe ??= subscribe();
      }
    }
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      unsubscribe?.();
    };
  }, [engine]);

  useEffect(() => {
    if (editingId && !editing) setEditingId("");
  }, [editing, editingId]);

  useLayoutEffect(() => {
    if (!focusGripId.current) return;
    listRef.current?.querySelector<HTMLButtonElement>(`[data-grip-id="${CSS.escape(focusGripId.current)}"]`)?.focus();
    focusGripId.current = "";
  }, [chain]);

  function toggle(entry: MicChainEntry, enabled: boolean) {
    if (entry.type === "noiseSuppression") onChange({ noiseSuppressionEnabled: enabled });
    else setChain(updateMicFilter(chain, entry.id, (filter) => ({ ...filter, enabled })));
  }

  function moveWithKeys(event: React.KeyboardEvent, index: number) {
    const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    if (!step) return;
    event.preventDefault();
    const target = index + step;
    if (target < 0 || target >= chain.length) return;
    focusGripId.current = chain[index].id;
    setChain(moveMicChainEntry(chain, index, target));
  }

  // Pointer drag keeps the DOM order fixed: the grabbed card follows the pointer and its
  // neighbours slide aside. The new order is committed once, on release, so the audio
  // chain rewires a single time.
  function startDrag(event: React.PointerEvent<HTMLButtonElement>, index: number) {
    if (event.button !== 0 || !listRef.current) return;
    const items = Array.from(listRef.current.querySelectorAll<HTMLElement>("[data-chain-index]"));
    const item = items[index];
    if (!item) return;
    event.preventDefault();
    const handle = event.currentTarget;
    capturePointer(handle, event.pointerId);
    const neighbour = items[index + 1] ?? items[index - 1];
    const slot = neighbour ? Math.abs(neighbour.getBoundingClientRect().top - item.getBoundingClientRect().top) : item.offsetHeight;
    const startY = event.clientY;
    let state = { from: index, over: index, offset: 0, slot };
    setEditingId("");
    setDrag(state);
    const move = (moveEvent: PointerEvent) => {
      const offset = Math.min((chain.length - 1 - index) * slot, Math.max(-index * slot, moveEvent.clientY - startY));
      state = { ...state, offset, over: index + Math.round(offset / slot) };
      setDrag(state);
    };
    const finish = (commit: boolean) => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", drop);
      handle.removeEventListener("pointercancel", cancel);
      setDrag(null);
      if (commit && state.over !== state.from) setChain(moveMicChainEntry(chain, state.from, state.over));
    };
    const drop = () => finish(true);
    const cancel = () => finish(false);
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", drop);
    handle.addEventListener("pointercancel", cancel);
  }

  function dragTransform(index: number) {
    if (!drag) return undefined;
    if (index === drag.from) return `translateY(${drag.offset}px)`;
    if (drag.from < drag.over && index > drag.from && index <= drag.over) return `translateY(${-drag.slot}px)`;
    if (drag.over < drag.from && index >= drag.over && index < drag.from) return `translateY(${drag.slot}px)`;
    return undefined;
  }

  const chipText = activeCount
    ? `${activeCount} on · ${Math.round(processingStatus.latencyMs)} ms`
    : "All off";

  return (
    <div className="micChain" ref={rootRef}>
      <div className="micChainHead">
        <div className="micChainTitle">
          <strong>Filter chain</strong>
          {chain.length > 1 && <small>Filters run from top to bottom. Drag to reorder.</small>}
        </div>
        <span className="micChainChip" data-active={activeCount > 0}>{chipText}</span>
        <HoldToBypassButton engine={engine} disabled={!canBypass} />
      </div>
      <div className="micMeters" aria-hidden="true">
        <span>In</span><div className="micMeter"><i data-meter="in" /></div><output data-meter="in" data-meter-text="">−∞</output>
        <span>Out</span><div className="micMeter"><i data-meter="out" /></div><output data-meter="out" data-meter-text="">−∞</output>
      </div>
      {processingStatus.filterChain === "unavailable" && (
        <SettingsNotice tone="warning" icon={<AlertCircle size={16} />} title="Filters couldn't start">
          Your mic is unfiltered. Turn a filter off and back on to retry.
        </SettingsNotice>
      )}
      <ol className="micFilterList" ref={listRef} data-dragging={drag ? "true" : undefined}>
        <li className="micFilter">
          <span className="micFilterIndex" title="Echo cancellation always runs first"><Lock size={12} /></span>
          <span />
          <div className="micFilterCard" data-pinned="true" data-enabled={echoPaused ? undefined : settings.echoCancellationEnabled && echoSupported}>
            <span className="micLed" />
            <div className="micFilterName">
              <strong>Echo cancellation</strong>
              {!echoSupported && <small>Unavailable on this device</small>}
              {echoPaused && <small>Set Windows output to speakers or headphones to resume.</small>}
            </div>
            {settings.echoCancellationEnabled && echoSupported && (
              <StatusBadge state={processingStatus.echoCancellation}>{echoCancellationStatusText[processingStatus.echoCancellation]}</StatusBadge>
            )}
            <Switch label="Echo cancellation" checked={settings.echoCancellationEnabled} disabled={!echoSupported} onChange={(echoCancellationEnabled) => onChange({ echoCancellationEnabled })} />
            <span className="micIconSpacer" />
            <span className="micIconSpacer" />
          </div>
        </li>
        {chain.map((entry, index) => {
          const isNoiseSuppression = entry.type === "noiseSuppression";
          const enabled = micChainEntryEnabled(entry, settings);
          const label = isNoiseSuppression ? "Noise suppression" : micFilterDefinition(entry.type).label;
          const summary = isNoiseSuppression ? noiseSuppressionSummary(settings) : micFilterSummary(entry);
          const showsGainReduction = !isNoiseSuppression && enabled && micFilterDefinition(entry.type).reducesGain;
          return (
            <li
              key={entry.id}
              className="micFilter"
              data-chain-index={index}
              data-dragged={drag?.from === index ? "true" : undefined}
              style={{ transform: dragTransform(index) }}
            >
              <span className="micFilterIndex">{index + 1}</span>
              <button
                type="button"
                className="micGrip"
                data-grip-id={entry.id}
                aria-label={`Move ${label}. Use the up and down arrow keys.`}
                onPointerDown={(event) => startDrag(event, index)}
                onKeyDown={(event) => moveWithKeys(event, index)}
              >
                <GripVertical size={14} />
              </button>
              <div className="micFilterCard" data-enabled={enabled} data-editing={editingId === entry.id ? "true" : undefined}>
                <span className="micLed" />
                <div className="micFilterName">
                  <strong>{label}</strong>
                  <small>{summary}</small>
                </div>
                {isNoiseSuppression && enabled && (
                  <StatusBadge state={processingStatus.noiseSuppression}>{noiseSuppressionStatusText[processingStatus.noiseSuppression]}</StatusBadge>
                )}
                {showsGainReduction && (
                  <span className="micGainReduction" title="Gain reduction">
                    <span>GR <output data-meter={entry.id} data-meter-text="">0.0</output></span>
                    <span className="micGainReductionBar"><i data-meter={entry.id} /></span>
                  </span>
                )}
                <Switch label={label} checked={enabled} onChange={(checked) => toggle(entry, checked)} />
                <button
                  type="button"
                  className="micIconButton"
                  aria-label={`${label} settings`}
                  aria-expanded={editingId === entry.id}
                  data-active={editingId === entry.id ? "true" : undefined}
                  ref={(element) => {
                    if (element) gearRefs.current.set(entry.id, element);
                    else gearRefs.current.delete(entry.id);
                  }}
                  onClick={() => setEditingId(editingId === entry.id ? "" : entry.id)}
                >
                  <Settings size={14} />
                </button>
                {isNoiseSuppression ? (
                  <span className="micIconSpacer" />
                ) : (
                  <button type="button" className="micIconButton" aria-label={`Remove ${label}`} onClick={() => setChain(removeMicFilter(chain, entry.id))}>
                    <X size={14} />
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      <button type="button" className="micAddFilter" ref={addButtonRef} aria-expanded={addMenuOpen} onClick={() => setAddMenuOpen((open) => !open)}>
        <Plus size={15} /> Add filter
      </button>
      {addMenuOpen && addButtonRef.current && (
        <MicPopover anchor={addButtonRef.current} align="start" label="Add filter" onClose={() => setAddMenuOpen(false)}>
          <div className="micAddMenu" role="menu">
            {MIC_FILTER_TYPES.map((type) => {
              const definition = micFilterDefinition(type);
              return (
                <button
                  key={type}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setChain(addMicFilter(chain, type));
                    setAddMenuOpen(false);
                  }}
                >
                  <strong>{definition.label}</strong>
                  <small>{definition.description}</small>
                </button>
              );
            })}
          </div>
        </MicPopover>
      )}
      {editing && gearRefs.current.get(editing.id) && (
        <MicPopover anchor={gearRefs.current.get(editing.id)!} align="end" label={`${editing.type === "noiseSuppression" ? "Noise suppression" : micFilterDefinition(editing.type).label} settings`} onClose={() => setEditingId("")}>
          <MicFilterEditor
            entry={editing}
            settings={settings}
            noiseSuppressionStatus={processingStatus.noiseSuppression}
            onChange={onChange}
            onClose={() => setEditingId("")}
          />
        </MicPopover>
      )}
    </div>
  );
}

function capturePointer(element: Element, pointerId: number) {
  try {
    element.setPointerCapture?.(pointerId);
  } catch {
    // The pointer is already gone; the release handlers still run.
  }
}

function HoldToBypassButton({ engine, disabled }: { engine: AudioEngine | null; disabled: boolean }) {
  const [held, setHeld] = useState(false);
  const heldRef = useRef(false);
  const setBypass = useCallback((next: boolean) => {
    if (heldRef.current === next) return;
    heldRef.current = next;
    setHeld(next);
    engine?.setMonitorBypass(next);
  }, [engine]);

  useEffect(() => {
    const release = () => setBypass(false);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("blur", release);
      release();
    };
  }, [setBypass]);

  useEffect(() => {
    if (disabled) setBypass(false);
  }, [disabled, setBypass]);

  return (
    <button
      type="button"
      className="settingsButton micBypass"
      data-held={held ? "true" : undefined}
      aria-pressed={held}
      disabled={disabled}
      title={disabled ? "Turn on a mic filter and make sure you can hear yourself in headphones." : "Only your headphones bypass the filters. Other apps still hear the filtered mic."}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        capturePointer(event.currentTarget, event.pointerId);
        setBypass(true);
      }}
      onPointerUp={() => setBypass(false)}
      onPointerCancel={() => setBypass(false)}
      onLostPointerCapture={() => setBypass(false)}
      onKeyDown={(event) => {
        if ((event.key === " " || event.key === "Enter") && !event.repeat) {
          event.preventDefault();
          setBypass(true);
        }
      }}
      onKeyUp={(event) => {
        if (event.key === " " || event.key === "Enter") setBypass(false);
      }}
      onBlur={() => setBypass(false)}
    >
      <Ear size={14} /> {held ? "Hearing unfiltered mic" : "Hold to hear unfiltered mic"}
    </button>
  );
}

/** A popover pinned to a button, rendered above everything and flipped upward when it would run off screen. */
function MicPopover({ anchor, align, label, onClose, children }: {
  anchor: HTMLElement;
  align: "start" | "end";
  label: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number; above: boolean } | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useLayoutEffect(() => {
    const place = () => {
      const popover = ref.current;
      if (!popover) return;
      const box = anchor.getBoundingClientRect();
      const width = popover.offsetWidth;
      const height = popover.offsetHeight;
      const left = align === "end" ? box.right + 6 - width : box.left;
      const below = box.bottom + 8;
      const above = below + height > window.innerHeight - 8 && box.top - 8 - height >= 8;
      setPosition({
        top: above ? box.top - 8 - height : Math.max(8, Math.min(below, window.innerHeight - 8 - height)),
        left: Math.max(8, Math.min(left, window.innerWidth - 8 - width)),
        above
      });
    };
    place();
    const observer = new ResizeObserver(place);
    if (ref.current) observer.observe(ref.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor, align]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (ref.current?.contains(target) || anchor.contains(target)) return;
      onCloseRef.current();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      onCloseRef.current();
      anchor.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [anchor]);

  return createPortal(
    <div
      ref={ref}
      className="micPopover"
      role="dialog"
      aria-label={label}
      data-placement={position?.above ? "above" : "below"}
      style={position ? { top: position.top, left: position.left } : { visibility: "hidden" }}
    >
      {children}
    </div>,
    document.body
  );
}

function MicFilterEditor({ entry, settings, noiseSuppressionStatus, onChange, onClose }: {
  entry: MicChainEntry;
  settings: AudioSettings;
  noiseSuppressionStatus: MicrophoneProcessingStatus["noiseSuppression"];
  onChange: (patch: Partial<AudioSettings>, save?: "continuous") => void;
  onClose: () => void;
}) {
  const [band, setBand] = useState(3);
  if (entry.type === "noiseSuppression") {
    return (
      <>
        <MicEditorHeader title="Noise suppression" onClose={onClose} />
        <div className="noiseModelPicker" role="radiogroup" aria-label="Noise suppression model">
          <div className="noiseModelColumns" aria-hidden="true"><span /><span>Quality</span><span>CPU</span></div>
          {NOISE_SUPPRESSION_MODELS.map((model) => {
            const id = `noise-model-${model.id}`;
            const selected = settings.noiseSuppressionModel === model.id;
            return (
              <div key={model.id} className="noiseModelOption">
                <input id={id} type="radio" name="noise-suppression-model" value={model.id} checked={selected}
                  aria-describedby={`${id}-hint ${id}-quality ${id}-cpu`}
                  onChange={() => onChange({ noiseSuppressionModel: model.id })} />
                <div className="noiseModelNameRow">
                  <span className="noiseModelNameCell">
                    <label className="noiseModelName" htmlFor={id}>{model.name}</label>
                    {model.id === "dfn3" && <small className="noiseModelDefault">Default</small>}
                    {selected && (noiseSuppressionStatus === "loading" || noiseSuppressionStatus === "unavailable") && (
                      <small className="noiseModelStatus" role="status">{noiseSuppressionStatus === "loading" ? "Loading…" : "Unavailable"}</small>
                    )}
                  </span>
                  <span className="noiseModelMeter noiseModelQuality" id={`${id}-quality`} role="img" aria-label={`Quality ${model.quality} of 4`}>
                    {[1, 2, 3, 4].map((rank) => <Sparkles key={rank} aria-hidden="true" className={rank <= model.quality ? "filled" : ""} />)}
                  </span>
                  <span className="noiseModelMeter noiseModelCpu" id={`${id}-cpu`} role="img" aria-label={`CPU use ${model.cpu} of 4`}>
                    {[1, 2, 3, 4].map((rank) => <Zap key={rank} aria-hidden="true" className={rank <= model.cpu ? "filled" : ""} />)}
                  </span>
                </div>
                <p className="noiseModelHint" id={`${id}-hint`}>{model.hint}</p>
              </div>
            );
          })}
        </div>
        <div className="noiseModelLimit">
          {settings.noiseSuppressionModel === "dfn3" ? (
            <>
              <label className="micSlider noiseAttenuationSlider">
                <span>Max reduction</span>
                <input type="range" min={0} max={NOISE_SUPPRESSION_LIMIT_STOPS.length - 1} step={1}
                  value={NOISE_SUPPRESSION_LIMIT_STOPS.indexOf(settings.noiseSuppressionAttenuationDb)}
                  aria-valuetext={formatNoiseSuppressionLimit(settings.noiseSuppressionAttenuationDb)}
                  onChange={(event) => onChange({ noiseSuppressionAttenuationDb: NOISE_SUPPRESSION_LIMIT_STOPS[Number(event.target.value)] }, "continuous")} />
                <output>{formatNoiseSuppressionLimit(settings.noiseSuppressionAttenuationDb)}</output>
              </label>
              <p className="micEditorNote">Higher settings cut more noise but can make your voice sound thin.</p>
            </>
          ) : <p className="micEditorNote">Only DeepFilterNet 3 has an adjustable limit.</p>}
        </div>
        <MicEditorFooter onReset={() => onChange({ noiseSuppressionModel: "dfn3", noiseSuppressionAttenuationDb: NOISE_SUPPRESSION_UNLIMITED_DB })} onClose={onClose} />
      </>
    );
  }
  const definition = micFilterDefinition(entry.type);
  const update = (params: MicFilter["params"], save?: "continuous") => onChange({
    micChain: updateMicFilter(settings.micChain, entry.id, (filter) => ({ ...filter, params } as MicFilter))
  }, save);
  const setParam = (key: string, value: number) => update({ ...entry.params, [key]: value } as MicFilter["params"], "continuous");
  const sliders = (definition.fields as MicParamField[]).map((field) => (
    <MicParamSlider key={field.key} field={field} value={(entry.params as unknown as Record<string, number>)[field.key]} onChange={(value) => setParam(field.key, value)} />
  ));
  let body: React.ReactNode = sliders;
  if (entry.type === "highPass") {
    const params = entry.params;
    body = (
      <>
        <MicFrequencyGraph minDb={-36} maxDb={6} response={(frequency) => highPassResponseDb(params, frequency)} />
        {sliders}
        <div className="micEditorRow">
          <span>Slope</span>
          <SegmentedRadioGroup
            label="High-pass slope"
            value={String(params.slope) as "12" | "24"}
            options={[{ value: "12", label: "12 dB/oct" }, { value: "24", label: "24 dB/oct" }]}
            onChange={(slope) => update({ ...params, slope: Number(slope) as 12 | 24 })}
          />
        </div>
      </>
    );
  } else if (entry.type === "eq") {
    const params = entry.params;
    const selected = params.bands[band];
    const setBandValue = (patch: Partial<MicEqBand>) => update({ bands: params.bands.map((candidate, index) => index === band ? { ...candidate, ...patch } : candidate) }, patch.enabled === undefined ? "continuous" : undefined);
    body = (
      <>
        <MicFrequencyGraph
          minDb={-12}
          maxDb={12}
          response={(frequency) => eqResponseDb(params, frequency)}
          handles={params.bands.map((candidate, index) => ({ frequencyHz: candidate.frequencyHz, gainDb: candidate.enabled ? candidate.gainDb : 0, active: index === band, enabled: candidate.enabled }))}
          onSelectHandle={setBand}
        />
        <div className="micBandTabs" role="tablist" aria-label="EQ band">
          {EQ_BAND_LABELS.map((bandLabel, index) => (
            <button key={bandLabel} type="button" role="tab" aria-selected={index === band} data-enabled={params.bands[index].enabled} onClick={() => setBand(index)}>
              {bandLabel}
            </button>
          ))}
        </div>
        <div className="micEditorRow">
          <span>{EQ_BAND_LABELS[band]} band</span>
          <Switch label={`${EQ_BAND_LABELS[band]} band`} checked={selected.enabled} onChange={(enabled) => setBandValue({ enabled })} />
        </div>
        <MicParamSlider field={EQ_BAND_FIELDS.frequencyHz} value={selected.frequencyHz} onChange={(frequencyHz) => setBandValue({ frequencyHz })} />
        <MicParamSlider field={EQ_BAND_FIELDS.gainDb} value={selected.gainDb} onChange={(gainDb) => setBandValue({ gainDb })} />
        {EQ_BAND_KINDS[band] === "peaking" && <MicParamSlider field={EQ_BAND_FIELDS.q} value={selected.q} onChange={(q) => setBandValue({ q })} />}
      </>
    );
  } else if (entry.type === "compressor" || entry.type === "expander" || entry.type === "limiter") {
    const filter = entry;
    const curve = (input: number) => filter.type === "compressor"
      ? compressorCurveDb(filter.params, input)
      : filter.type === "expander" ? expanderCurveDb(filter.params, input) : limiterCurveDb(filter.params, input);
    const threshold = filter.type === "limiter" ? filter.params.ceilingDb : filter.params.thresholdDb;
    body = (
      <>
        <MicTransferGraph floorDb={filter.type === "expander" ? -80 : -60} thresholdDb={threshold} curve={curve} />
        {sliders}
      </>
    );
  } else if (entry.type === "deEsser") {
    const params = entry.params;
    body = (
      <>
        {sliders}
        <div className="micEditorRow">
          <span>Mode</span>
          <SegmentedRadioGroup
            label="De-esser mode"
            value={params.mode}
            options={[{ value: "split", label: "Highs only" }, { value: "wide", label: "Whole voice" }]}
            onChange={(mode) => update({ ...params, mode })}
          />
        </div>
      </>
    );
  }
  return (
    <>
      <MicEditorHeader title={definition.label} onClose={onClose} />
      {body}
      <MicEditorFooter onReset={() => update(definition.defaults())} onClose={onClose} />
    </>
  );
}

function MicEditorHeader({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <header className="micEditorHead">
      <strong>{title}</strong>
      <button type="button" className="micIconButton" aria-label="Close" onClick={onClose}><X size={14} /></button>
    </header>
  );
}

function MicEditorFooter({ onReset, onClose }: { onReset: () => void; onClose: () => void }) {
  return (
    <footer className="micEditorFoot">
      <button type="button" className="settingsButton" onClick={onReset}><RotateCcw size={13} /> Reset</button>
      <button type="button" className="settingsButton micDone" onClick={onClose}>Done</button>
    </footer>
  );
}

function MicParamSlider({ field, value, onChange }: {
  field: { label: string; min: number; max: number; step: number; unit: string; log?: boolean };
  value: number;
  onChange: (value: number) => void;
}) {
  const { min, max, step, log } = field;
  const position = log ? Math.log(value / min) / Math.log(max / min) : (value - min) / (max - min);
  const fromPosition = (raw: number) => {
    const exact = log ? min * (max / min) ** raw : min + raw * (max - min);
    return Math.min(max, Math.max(min, Number((Math.round(exact / step) * step).toFixed(4))));
  };
  return (
    <label className="micSlider">
      <span>{field.label}</span>
      <input
        type="range"
        min={0}
        max={1000}
        step={1}
        value={Math.round(position * 1000)}
        aria-valuetext={formatParamValue(field, value)}
        onChange={(event) => onChange(fromPosition(Number(event.target.value) / 1000))}
      />
      <output>{formatParamValue(field, value)}</output>
    </label>
  );
}

const MIC_GRAPH_WIDTH = 300;
const MIC_GRAPH_HEIGHT = 96;

function micGraphX(frequencyHz: number) {
  return (Math.log10(frequencyHz / 20) / 3) * MIC_GRAPH_WIDTH;
}

function MicFrequencyGraph({ minDb, maxDb, response, handles, onSelectHandle }: {
  minDb: number;
  maxDb: number;
  response: (frequencyHz: number) => number;
  handles?: { frequencyHz: number; gainDb: number; active: boolean; enabled: boolean }[];
  onSelectHandle?: (index: number) => void;
}) {
  const y = (db: number) => MIC_GRAPH_HEIGHT - ((Math.min(maxDb, Math.max(minDb, db)) - minDb) / (maxDb - minDb)) * MIC_GRAPH_HEIGHT;
  let path = "";
  for (let step = 0; step <= 120; step += 1) {
    const frequency = 20 * 1000 ** (step / 120);
    path += `${step ? "L" : "M"}${micGraphX(frequency).toFixed(1)} ${y(response(frequency)).toFixed(1)}`;
  }
  return (
    <svg className="micGraph" viewBox={`0 0 ${MIC_GRAPH_WIDTH} ${MIC_GRAPH_HEIGHT}`} role="img" aria-label="Frequency response">
      {[100, 1000, 10000].map((frequency) => <path key={frequency} className="micGraphGrid" d={`M${micGraphX(frequency)} 0V${MIC_GRAPH_HEIGHT}`} />)}
      <path className="micGraphZero" d={`M0 ${y(0)}H${MIC_GRAPH_WIDTH}`} />
      <path className="micGraphArea" d={`${path}L${MIC_GRAPH_WIDTH} ${y(0)}L0 ${y(0)}Z`} />
      <path className="micGraphCurve" d={path} />
      {handles?.map((handle, index) => (
        <circle
          key={index}
          className="micGraphHandle"
          data-active={handle.active ? "true" : undefined}
          data-enabled={handle.enabled ? "true" : undefined}
          cx={micGraphX(handle.frequencyHz)}
          cy={y(response(handle.frequencyHz))}
          r={handle.active ? 5 : 3.5}
          onPointerDown={() => onSelectHandle?.(index)}
        />
      ))}
    </svg>
  );
}

function MicTransferGraph({ floorDb, thresholdDb, curve }: { floorDb: number; thresholdDb: number; curve: (inputDb: number) => number }) {
  const size = MIC_GRAPH_HEIGHT;
  const width = MIC_GRAPH_WIDTH;
  const x = (db: number) => ((db - floorDb) / -floorDb) * width;
  const y = (db: number) => size - ((Math.min(0, Math.max(floorDb, db)) - floorDb) / -floorDb) * size;
  let path = "";
  for (let input = floorDb; input <= 0; input += 0.5) path += `${input === floorDb ? "M" : "L"}${x(input).toFixed(1)} ${y(curve(input)).toFixed(1)}`;
  const grid = [];
  for (let db = floorDb + 20; db < 0; db += 20) grid.push(<path key={db} className="micGraphGrid" d={`M${x(db)} 0V${size}M0 ${y(db)}H${width}`} />);
  return (
    <svg className="micGraph" viewBox={`0 0 ${width} ${size}`} role="img" aria-label="Input to output level">
      {grid}
      <path className="micGraphZero" d={`M0 ${size}L${width} 0`} />
      <path className="micGraphThreshold" d={`M${x(thresholdDb)} 0V${size}`} />
      <path className="micGraphCurve" d={path} />
    </svg>
  );
}

function DeviceSwitch({ icon, description, ...control }: React.ComponentProps<typeof Switch> & {
  icon: React.ReactNode;
  description?: React.ReactNode;
}) {
  return (
    <SettingsRow icon={icon} title={control.label} description={description} disabled={control.disabled}>
      <Switch {...control} />
    </SettingsRow>
  );
}

function DeviceVolume({ source, destination, ...control }: Omit<React.ComponentProps<typeof VolumeControl>, "label" | "muteTarget"> & {
  source: "Mic" | "Soundboard";
  destination: "in apps" | "in headphones" | "on saved output";
}) {
  const label = `${source} volume ${destination}`;
  return (
    <SettingsRow icon={<Volume2 size={16} />} title={label} disabled={control.disabled}>
      <VolumeControl label={label} muteTarget={`${source.toLowerCase()} ${destination}`} {...control} />
    </SettingsRow>
  );
}

function DevicePanel({ windowsRoute, linux, library, engine, inputDevices, outputDevices, defaultInputLabel, defaultOutputLabel, virtualOutputLabel, waitingForRecorder, platform, candidate, processingStatus, deviceStatus, preferredMicrophoneLabel, activeMicrophoneLabel, preferredMonitorLabel, activeMonitorLabel, onRefresh, onChange }: {
  windowsRoute: WindowsRoute | null;
  linux?: LinuxAudioState & { busy: boolean; change: (action: LinuxAudioAction) => void };
  library: SoundLibrary;
  engine: AudioEngine | null;
  inputDevices: MediaDeviceInfo[];
  outputDevices: MediaDeviceInfo[];
  defaultInputLabel: string;
  defaultOutputLabel: string;
  virtualOutputLabel: string;
  waitingForRecorder: boolean;
  platform: SoundDeckPlatform;
  candidate: VirtualAudioCandidate | null;
  processingStatus: MicrophoneProcessingStatus;
  deviceStatus: AudioDeviceStatus;
  preferredMicrophoneLabel: string;
  activeMicrophoneLabel: string;
  preferredMonitorLabel: string;
  activeMonitorLabel: string;
  onRefresh: () => void | Promise<void>;
  onChange: (patch: Partial<SoundLibrary["settings"]>, save?: "continuous") => void;
}) {
  const settings = library.settings;
  const direct = isDirectMic(settings) && windowsRoute;
  const manual = settings.virtualOutputMode === "manual";
  const sendTo = direct ? "apps" : manual ? "saved output" : "virtual mic";
  const volumeDestination = manual ? "on saved output" : "in apps";
  const cableStatus = windowsRoute?.cableStatus;
  const pairedOutput = cableStatus && (vbCableCaptureName(virtualOutputLabel) ?? "CABLE Output");
  const defaultIsCable = linux ? isSoundDeckInput(defaultInputLabel) : Boolean(pairedOutput && isCableCapture(defaultInputLabel, pairedOutput));
  const cableLoopback = cableStatus?.state === "loopback" || deviceStatus.microphone.cableLoopback ||
    (linux && (settings.microphoneDeviceId ? inputDevices.some(d => d.deviceId === settings.microphoneDeviceId && isSoundDeckInput(d.label)) : defaultIsCable));
  const localInput = direct && !settings.directMicEndpointId;
  const microphoneLabel = localInput ? "Mic for recording and monitoring" : "Microphone input";
  const microphoneDenied = platform === "linux" && deviceStatus.microphone.permissionDenied;
  const [refreshing, spinRefresh] = useIconSpin();
  const defaultInputOption = defaultInputLabel ? `System default (${defaultInputLabel})` : "System default";
  const defaultOutputOption = defaultOutputLabel ? `System default (${defaultOutputLabel})` : "System default";
  const defaultOutputIsVirtual = Boolean(
    defaultOutputLabel.trim() &&
    virtualOutputLabel.trim() &&
    defaultOutputLabel.trim().toLocaleLowerCase() === virtualOutputLabel.trim().toLocaleLowerCase()
  );
  const missingPreferredMicrophone = Boolean(
    settings.microphoneDeviceId && !inputDevices.some((device) => device.deviceId === settings.microphoneDeviceId)
  );
  const missingPreferredMonitor = Boolean(
    settings.monitorDeviceId && !outputDevices.some((device) => device.deviceId === settings.monitorDeviceId)
  );
  const route = virtualRouteCopy(platform);
  const pairedInputVisible = inputDevices.some((device) => route.inputPattern.test(device.label));
  const outputSelected = candidate && settings.virtualOutputDeviceId === candidate.outputDeviceId;
  const routeReady = cableStatus ? cableStatus.state === "ready" : outputSelected && pairedInputVisible &&
    (!linux || (deviceStatus.virtualOutput?.deviceId === settings.virtualOutputDeviceId && deviceStatus.virtualOutput.state === "selected"));
  const linuxDefaultWarning = linux && isSoundDeckInput(defaultOutputLabel);
  const routeStatus = cableStatus ? cableStatus.message : routeReady && candidate
    ? <>Choose <b>{candidate.expectedInputLabel}</b> as the microphone in your other apps.</>
    : outputSelected
      ? `Can't find ${candidate.expectedInputLabel} in your inputs. Check your audio settings, then refresh.`
      : route.missing;
  const handleMicrophoneChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const microphoneDeviceId = normalizeSelectableDeviceId(event.currentTarget.value);
    const selectedOption = event.currentTarget.selectedOptions[0];
    const microphoneDeviceLabel = microphoneDeviceId ? selectedOption?.dataset.deviceLabel || selectedOption?.textContent || "" : "";
    onChange({
      microphoneDeviceId, microphoneDeviceLabel,
      ...(windowsRoute && { microphoneEndpointId: microphoneEndpointId(windowsRoute.state.microphones, microphoneDeviceLabel) })
    });
  };
  const handleMonitorChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const monitorDeviceId = normalizeSelectableDeviceId(event.currentTarget.value);
    const selectedOption = event.currentTarget.selectedOptions[0];
    onChange({
      monitorDeviceId,
      monitorDeviceLabel: monitorDeviceId ? selectedOption?.dataset.deviceLabel || selectedOption?.textContent || "" : ""
    });
  };
  const refreshButton = (
    <button type="button" className="settingsButton" disabled={Boolean(windowsRoute?.busy)} onClick={() => void spinRefresh(onRefresh)} aria-busy={refreshing}>
      <RefreshCw size={14} className={refreshing ? "spin" : ""} /> Refresh devices
    </button>
  );
  return (
    <div className="settingsPanel">
      <SettingsCard title={direct ? "Direct microphone" : manual ? "Manual output" : "Virtual mic"}>
        {direct ? <DirectMicPicker route={direct} refresh={refreshButton} settings={settings} /> :
          linux ? <SettingsNotice
            tone={linux.busy || (linux.disabled && !linux.message) ? "neutral" : routeReady && !linuxDefaultWarning ? "ready" : "warning"}
            icon={(routeReady && !linuxDefaultWarning) || linux.disabled ? <Radio size={16} /> : <AlertCircle size={16} />}
            title={linux.busy ? "Checking audio…" : linux.disabled ? "Virtual mic off" :
              linuxDefaultWarning && routeReady ? "Other apps can be heard through SoundDeck Mic" :
              routeReady ? "SoundDeck Mic is ready" : "SoundDeck Mic unavailable"}
            action={<>
              {!linux.disabled && <button className="settingsButton" disabled={linux.busy} onClick={() => linux.change("repair")}><RefreshCw size={14} /> Repair</button>}
              {linux.disabled && linux.message && <button className="settingsButton" disabled={linux.busy} onClick={() => linux.change("disable")}>Retry removal</button>}
              <button className="settingsButton" disabled={linux.busy} onClick={() => linux.change(linux.disabled ? "enable" : "disable")}>
                {linux.disabled ? "Enable" : "Disable and remove"}
              </button>
            </>}>
            {linux.message || (linux.disabled ? "Your send settings are saved. Enabling restores them." :
              linuxDefaultWarning && routeReady ? "Choose speakers or headphones instead of SoundDeck Sink in system settings." : routeReady
              ? <>In Discord, choose <b>SoundDeck Mic</b> under Voice &amp; Video → Input Device. Turn on the sends you want below.</>
              : "Can't open SoundDeck Sink or find SoundDeck Mic. Check microphone access and repair.")}
          </SettingsNotice> : manual ? <SettingsNotice tone={virtualOutputLabel ? "ready" : "warning"}
            icon={<Radio size={16} />} action={refreshButton}>
            {virtualOutputLabel ? <>Using <b>{virtualOutputLabel}</b></> : "The saved output is unavailable."}
          </SettingsNotice> : <SettingsNotice
          tone={cableStatus?.state === "connecting" ? "neutral" : routeReady ? "ready" : "warning"}
          icon={routeReady || cableStatus?.state === "connecting" ? <Radio size={16} /> : <AlertCircle size={16} />}
          title={routeReady ? undefined : route.title}
          action={
            <>
              {refreshButton}
              {!routeReady && route.downloadsUrl && (
                <button type="button" className="settingsButton" onClick={() => void window.sounddeck.openExternal(route.downloadsUrl)}><Download size={14} /> View downloads</button>
              )}
            </>
          }
        >
          {routeStatus}
        </SettingsNotice>}
        {windowsRoute?.state.setupAvailable && (cableStatus || windowsRoute.manual) && <SettingsRow icon={<ArrowRightLeft size={16} />} title="Microphone mode"
          description={!windowsRoute.manual && "Switching to Direct keeps VB-CABLE installed."}>
          <button type="button" className="settingsButton" onClick={windowsRoute.goToSettings}>Change mode</button>
        </SettingsRow>}
        <DeviceSwitch icon={<Mic size={16} />} label={`Send microphone to ${sendTo}`}
          description={direct
            ? settings.soundboardToVirtualMic && !settings.micPassthrough && "Keep your mic unmuted in Windows so apps can hear the soundboard."
            : waitingForRecorder && "No app is listening to the virtual mic."}
          disabled={linux?.disabled} checked={settings.micPassthrough} onChange={(micPassthrough) => onChange({ micPassthrough })} />
        {platform === "win32" && (
          <DeviceSwitch icon={<Mic size={16} />} label="Keep microphone on between calls"
            description={direct ? "This can prevent Windows from sleeping." : "Try this if an app can't hear you. It can prevent Windows from sleeping."}
            checked={settings.micPassthroughAlwaysOn} disabled={!settings.micPassthrough} onChange={(micPassthroughAlwaysOn) => onChange({ micPassthroughAlwaysOn })} />
        )}
        <DeviceVolume source="Mic" destination={volumeDestination} value={settings.micVirtualVolume} muted={settings.micVirtualMuted}
          onToggleMute={() => onChange({ micVirtualMuted: !settings.micVirtualMuted })} disabled={linux?.disabled || !settings.micPassthrough}
          onChange={(micVirtualVolume) => onChange({ micVirtualVolume, micVirtualMuted: false }, "continuous")} />
        <DeviceSwitch icon={<AudioLines size={16} />} label={`Send soundboard to ${sendTo}`}
          disabled={linux?.disabled} checked={settings.soundboardToVirtualMic} onChange={(soundboardToVirtualMic) => onChange({ soundboardToVirtualMic })} />
        <DeviceVolume source="Soundboard" destination={volumeDestination} value={settings.soundboardVirtualVolume} muted={settings.soundboardVirtualMuted}
          onToggleMute={() => onChange({ soundboardVirtualMuted: !settings.soundboardVirtualMuted })} disabled={linux?.disabled || !settings.soundboardToVirtualMic}
          onChange={(soundboardVirtualVolume) => onChange({ soundboardVirtualVolume, soundboardVirtualMuted: false }, "continuous")} />
      </SettingsCard>

      <SettingsCard title={direct ? "Voice processing" : "Microphone"}>
        {(!direct || localInput) && <SettingsRow icon={<Mic size={16} />} title={microphoneLabel}>
          <select className="settingsSelect" aria-label={microphoneLabel} value={settings.microphoneDeviceId} onChange={handleMicrophoneChange}>
            <option value="" data-device-label="" disabled={defaultIsCable}>{defaultInputOption}</option>
            {missingPreferredMicrophone && (
              <option value={settings.microphoneDeviceId} data-device-label={settings.microphoneDeviceLabel || "Selected microphone"}>
                {settings.microphoneDeviceLabel || "Selected microphone"} (not connected)
              </option>
            )}
            {inputDevices.map((device) => {
              const label = device.label || `Input ${device.deviceId.slice(0, 6)}`;
              return <option key={device.deviceId} value={device.deviceId} data-device-label={label}
                disabled={linux ? isSoundDeckInput(label) : Boolean(pairedOutput && isCableCapture(label, pairedOutput))}>{label}</option>;
            })}
          </select>
        </SettingsRow>}
        {cableLoopback && (
          <SettingsNotice tone="warning" icon={<AlertCircle size={16} />} title="Choose a different microphone" action={refreshButton}>
            {linux ? "SoundDeck Mic" : "VB-CABLE"} is SoundDeck’s output. Select your actual microphone above so people can hear your voice.
          </SettingsNotice>
        )}
        {!cableLoopback && (!direct || localInput) && deviceStatus.microphone.state === "fallback" && (
          <SettingsNotice tone="warning" icon={<AlertCircle size={16} />} title="Selected microphone unavailable" action={refreshButton}>
            Using {activeMicrophoneLabel} until {preferredMicrophoneLabel} is available again.
          </SettingsNotice>
        )}
        {microphoneDenied && (
          <SettingsNotice tone="warning" icon={<AlertCircle size={16} />} title="Microphone access denied" action={refreshButton}>
            Allow SoundDeck to use your microphone in your system settings, then refresh devices.
          </SettingsNotice>
        )}
        {!microphoneDenied && !cableLoopback && (!direct || localInput) && deviceStatus.microphone.state === "unavailable" && (
          <SettingsNotice tone="warning" icon={<AlertCircle size={16} />} title="No microphone available" action={refreshButton}>
            {deviceStatus.microphone.requestedDeviceId
              ? linux
                ? `Can't open ${preferredMicrophoneLabel}. Select a connected microphone, then refresh.`
                : `Can't open ${preferredMicrophoneLabel} or the system default. Check your mic, then refresh.`
              : "Can't open the default microphone. Check your mic, then refresh."}
          </SettingsNotice>
        )}
        {direct && settings.directMicEndpointId && settings.echoCancellationEnabled &&
          <EchoReference route={direct} settings={settings} onChange={onChange} />}
        <MicFilterChain settings={settings} processingStatus={processingStatus} engine={engine} onChange={onChange} />
      </SettingsCard>

      <SettingsCard title="Headphones">
        <SettingsRow
          icon={<Headphones size={16} />}
          title="Headphone output"
          description={linux && isSoundDeckInput(defaultOutputLabel) && !settings.monitorDeviceId
            ? <span className="deviceWarning">SoundDeck Sink is your default output. Choose headphones to avoid feedback.</span>
            : deviceStatus.monitor.cableConflict
            ? <span className="deviceWarning">VB-CABLE is in use. Choose speakers or headphones for playback.</span>
            : defaultOutputIsVirtual && (!settings.monitorDeviceId || deviceStatus.monitor.state === "fallback") &&
              <span className="deviceWarning">Your default output is the virtual cable. Select headphones to avoid feedback.</span>}
        >
          <select className="settingsSelect" aria-label="Headphone output" value={settings.monitorDeviceId} onChange={handleMonitorChange}>
            <option value="" data-device-label="" disabled={Boolean(linux && isSoundDeckInput(defaultOutputLabel))}>{defaultOutputOption}</option>
            {missingPreferredMonitor && (
              <option value={settings.monitorDeviceId} data-device-label={settings.monitorDeviceLabel || "Selected headphones"}>
                {settings.monitorDeviceLabel || "Selected headphones"} (not connected)
              </option>
            )}
            {outputDevices.map((device) => {
              const label = device.label || `Output ${device.deviceId.slice(0, 6)}`;
              return <option key={device.deviceId} value={device.deviceId} data-device-label={label}>{label}</option>;
            })}
          </select>
        </SettingsRow>
        {deviceStatus.monitor.state === "fallback" && (
          <SettingsNotice tone="warning" icon={<AlertCircle size={16} />} title="Headphones unavailable" action={refreshButton}>
            Playing through {activeMonitorLabel} until {preferredMonitorLabel} is available again.
          </SettingsNotice>
        )}
        {deviceStatus.monitor.state === "unavailable" && !deviceStatus.monitor.cableConflict && (
          <SettingsNotice tone="warning" icon={<AlertCircle size={16} />} title="No output available" action={refreshButton}>
            {linux ? "Choose connected headphones or speakers for monitoring." : deviceStatus.monitor.requestedDeviceId
              ? `Can't use ${preferredMonitorLabel} or the system default. Check your output, then refresh.`
              : "Can't use the default output. Check your device, then refresh."}
          </SettingsNotice>
        )}
        <DeviceSwitch icon={<Speaker size={16} />} label="Hear soundboard in headphones"
          checked={settings.monitorToHeadphones} onChange={(monitorToHeadphones) => onChange({ monitorToHeadphones })} />
        <DeviceVolume source="Soundboard" destination="in headphones" value={settings.soundboardMonitorVolume} muted={settings.soundboardMonitorMuted}
          onToggleMute={() => onChange({ soundboardMonitorMuted: !settings.soundboardMonitorMuted })} disabled={!settings.monitorToHeadphones}
          onChange={(soundboardMonitorVolume) => onChange({ soundboardMonitorVolume, soundboardMonitorMuted: false }, "continuous")} />
        <DeviceSwitch icon={<Ear size={16} />} label="Hear microphone in headphones"
          checked={settings.monitorMicToHeadphones} onChange={(monitorMicToHeadphones) => onChange({ monitorMicToHeadphones })} />
        <DeviceVolume source="Mic" destination="in headphones" value={settings.micMonitorVolume} muted={settings.micMonitorMuted}
          onToggleMute={() => onChange({ micMonitorMuted: !settings.micMonitorMuted })} disabled={!settings.monitorMicToHeadphones}
          onChange={(micMonitorVolume) => onChange({ micMonitorVolume, micMonitorMuted: false }, "continuous")} />
      </SettingsCard>
    </div>
  );
}

function virtualRouteCopy(platform: SoundDeckPlatform) {
  if (platform === "darwin") {
    return {
      title: "BlackHole 2ch",
      inputPattern: /^blackhole\s+2ch(?:\s+\(virtual\))?$/i,
      missing: "Driver not found. Run the SoundDeck installer again, then refresh devices.",
      downloadsUrl: "https://github.com/MaksimPeterburgskiy/sounddeck-studio/releases/latest"
    };
  }
  if (platform === "linux") {
    return {
      title: "SoundDeck Mic",
      inputPattern: /^sounddeck mic$/i,
      missing: "Can't find SoundDeck Sink. Check your system audio settings, then refresh devices.",
      downloadsUrl: ""
    };
  }
  return {
    title: "VB-CABLE",
    inputPattern: /cable output|vb-audio virtual cable/i,
    missing: "Can't find CABLE Input. Check Settings → Microphone mode and refresh devices.",
    downloadsUrl: ""
  };
}

function hotkeyIssue(result?: HotkeyResult) {
  if (!result || result.ok) return;
  switch (result.reason) {
    case "hook-pending": return "Starting keyboard shortcuts…";
    case "portal-pending": return "Waiting for desktop approval…";
    case "portal-unsupported": return "Wayland supports one key plus modifiers.";
    case "portal-denied": return "Shortcut not approved. Check your desktop shortcut settings.";
    case "portal-unassigned": return "No shortcut assigned. Check your desktop shortcut settings.";
    case "portal-unavailable": return "Desktop shortcuts unavailable. Check your installation and desktop portal.";
    case "duplicate": return "This hotkey is already in use.";
    case "icue-not-connected": return "Start Corsair iCUE and enable its SDK to use G-keys.";
    case "macos-input-monitoring-permission": return "Needs Input Monitoring permission.";
    case "invalid-accelerator":
    case "advanced-hook-required-on-this-platform": return "This key combination isn't supported.";
    case "global-shortcut-registration-failed": return "Can't use this hotkey. Try another combination.";
    default: return "Global hotkeys are unavailable.";
  }
}

function HotkeyPanel({ library, results, onRetry, corsairState, capabilities, onChangeSettings, onChangeSound, onChangeBoard }: {
  library: SoundLibrary;
  results: HotkeyResult[];
  onRetry: () => void;
  corsairState: CorsairState;
  capabilities: AppCapabilities | null;
  onChangeSettings: (patch: Partial<SoundLibrary["settings"]>) => void;
  onChangeSound: (id: string, patch: Partial<SoundSlot>) => void;
  onChangeBoard: (id: string, patch: Partial<SoundBoard>) => void;
}) {
  const soundGroups = useMemo(() => library.boards.map((board) => ({
    id: board.id,
    items: board.sounds.map((sound) => ({ board, sound }))
  })), [library.boards]);
  const hasSounds = soundGroups.some((group) => group.items.length);
  const soundResults = useMemo(() => new Map(results.map((result) => [result.soundId, result])), [results]);
  const hasMacPermissionIssue = capabilities?.platform === "darwin" && results.some((result) => result.reason === "macos-input-monitoring-permission");
  const stopResult = results.find((candidate) => candidate.type === "stop-all");
  const cycleResult = results.find((candidate) => candidate.type === "cycle-board");
  const toggleResult = results.find((candidate) => candidate.type === "toggle-hotkeys");
  const enabled = library.settings.hotkeysEnabled;
  const desktopKey = (result?: HotkeyResult) => {
    // GNOME includes GTK accelerator markup in its localized description.
    const label = result?.desktopTrigger?.replace(/<(Control|Alt|Shift|Super|Meta)>/g, "$1+");
    return label && `Desktop shortcut · ${label}`;
  };
  return (
    <div className="settingsPanel">
      <SettingsCard title="General" description={capabilities?.hotkeys.desktopPortal &&
        "Check the desktop shortcut after approval. Your keyboard layout or numpad may use a different key."}>
        {corsairState === "connected" && (
          <SettingsNotice tone="ready" icon={<Gamepad2 size={16} />}>Corsair G-keys are available.</SettingsNotice>
        )}
        {results.some(({ reason }) => reason === "portal-denied" || reason === "portal-unavailable" || reason === "portal-unassigned") && (
          <SettingsNotice
            tone="warning"
            icon={<AlertCircle size={16} />}
            title="Some desktop shortcuts are inactive"
            action={<button type="button" className="settingsButton" onClick={onRetry}>Try again</button>}
          >
            Review shortcuts in your desktop settings, then try again.
          </SettingsNotice>
        )}
        {capabilities?.platform === "linux" && capabilities.hotkeys.globalShortcutFallbackAvailable && !capabilities.hotkeys.advancedHookAvailable && (
          <SettingsNotice tone="warning" icon={<AlertCircle size={16} />} title="Only tap shortcuts are available"
            action={<button type="button" className="settingsButton" onClick={onRetry}>Try again</button>}>
            The keyboard hook stopped. Hold to play and multi-key chords need the X11 RECORD extension.
          </SettingsNotice>
        )}
        {hasMacPermissionIssue && (
          <SettingsNotice
            tone="warning"
            icon={<AlertCircle size={16} />}
            title="Allow Input Monitoring"
            action={
              <button type="button" className="settingsButton" onClick={() => void window.sounddeck.openExternal(capabilities?.hotkeys.permissionHelpUrl || "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent")}>
                Open System Settings
              </button>
            }
          >
            Turn on SoundDeck Studio in Privacy &amp; Security → Input Monitoring, then try again.
          </SettingsNotice>
        )}
        <SettingsRow icon={<Power size={16} />} title="Enable global hotkeys"
          description={capabilities?.hotkeys.desktopPortal && "Your desktop may ask for approval again when you turn hotkeys back on."}>
          <Switch label="Enable global hotkeys" checked={enabled} onChange={(hotkeysEnabled) => onChangeSettings({ hotkeysEnabled })} />
        </SettingsRow>
        <SettingsRow icon={<Keyboard size={16} />} title="Toggle hotkeys" description={["Works even when other hotkeys are off.", desktopKey(toggleResult)].filter(Boolean).join(" ")} issue={hotkeyIssue(toggleResult)}>
          <HotkeyCapture action="Toggle hotkeys" value={library.settings.toggleHotkeysHotkey} onChange={(hotkey) => onChangeSettings({ toggleHotkeysHotkey: hotkey })} />
        </SettingsRow>
      </SettingsCard>

      <div className={enabled ? "hotkeyGroups" : "hotkeyGroups paused"}>
      <SettingsCard title="Actions" description={!enabled && "You can edit hotkeys while they're off."}>
        <SettingsRow icon={<OctagonX size={16} />} tone="danger" title="Stop all sounds" description={desktopKey(stopResult)} issue={hotkeyIssue(stopResult)}>
          <HotkeyCapture action="Stop all sounds" value={library.settings.stopAllHotkey} onChange={(hotkey) => onChangeSettings({ stopAllHotkey: hotkey })} />
        </SettingsRow>
        <SettingsRow icon={<ArrowRightLeft size={16} />} title="Next board" description={desktopKey(cycleResult)} issue={hotkeyIssue(cycleResult)}>
          <HotkeyCapture action="Next board" value={library.settings.cycleBoardsHotkey} onChange={(hotkey) => onChangeSettings({ cycleBoardsHotkey: hotkey })} />
        </SettingsRow>
      </SettingsCard>

      <SettingsCard title="Switch boards">
        {library.boards.map((board) => {
          const result = results.find((candidate) => candidate.type === "board" && candidate.boardId === board.id);
          return (
            <SettingsRow
              key={board.id}
              icon={<span className="dot" style={{ background: board.color }} />}
              title={board.name}
              description={desktopKey(result)}
              issue={hotkeyIssue(result)}
            >
              <HotkeyCapture action={`Switch to ${board.name}`} value={board.switchHotkey || ""} onChange={(switchHotkey) => onChangeBoard(board.id, { switchHotkey })} />
            </SettingsRow>
          );
        })}
      </SettingsCard>

      <SettingsCard title="Play sounds" description={library.boards.length > 1 && hasSounds && (capabilities?.hotkeys.desktopPortal
        ? "Your desktop reserves keys for all boards. Only the active board plays sounds."
        : "You can reuse keys across boards. Only the active board responds.")}>
        <SettingsRowList
          groups={soundGroups}
          renderRow={({ board, sound }, position) => {
            const issue = hotkeyIssue(soundResults.get(sound.id)) || (acceleratorLooksReserved(sound.hotkey) && "Your system may reserve this hotkey.");
            return (
              <SettingsRow
                key={sound.id}
                icon={<span className="dot" style={{ background: board.color }} />}
                title={sound.title}
                description={[library.boards.length > 1 && board.name, desktopKey(soundResults.get(sound.id))].filter(Boolean).join(" · ")}
                issue={issue}
                position={position}
              >
                <HotkeyCapture action={sound.title} value={sound.hotkey} onChange={(hotkey) => onChangeSound(sound.id, { hotkey })} />
              </SettingsRow>
            );
          }}
        />
        {!hasSounds && <div className="settingsEmpty">Add a sound to a board to assign it a hotkey.</div>}
      </SettingsCard>
      </div>
    </div>
  );
}

function HotkeyCapture({ action, value, onChange, placeholder = "Set hotkey" }: { action: string; value: string; onChange: (value: string) => void; placeholder?: string }) {
  const { capturing, preview, start } = useHotkeyCapture(onChange);
  const label = capturing ? (preview ? formatAccelerator(preview) : "Press keys…") : value ? formatAccelerator(value) : placeholder;

  return (
    <div className={capturing ? "hotkeyCapture active" : "hotkeyCapture"}>
      <button aria-label={`${label} for ${action}`} title={capturing ? "Press Esc to cancel" : undefined} onPointerDown={(event) => event.stopPropagation()} onClick={start}>
        {label}
      </button>
      {value && <button title={`Clear hotkey for ${action}`} onClick={() => onChange("")}><X size={14} /></button>}
    </div>
  );
}

function RecorderPanel({ engine, platform, permissionDenied, direct, inputDevices, preferredMicrophoneLabel, onNotice, onImport }: {
  engine: AudioEngine | null;
  platform: SoundDeckPlatform;
  permissionDenied: boolean;
  direct: boolean;
  inputDevices: MediaDeviceInfo[];
  preferredMicrophoneLabel: string;
  onNotice?: (message: string) => void;
  onImport: (result: Awaited<ReturnType<typeof window.sounddeck.saveRecording>>) => void;
}) {
  const [recording, setRecording] = useState(false);
  const [recorder, setRecorder] = useState<MediaRecorder | null>(null);
  const chunks = useRef<BlobPart[]>([]);

  useEffect(() => () => {
    if (recorder?.state === "recording") recorder.stop();
  }, [recorder]);

  async function start() {
    if (!engine) return;
    chunks.current = [];
    // Recordings go through the mic filter chain, so they sound like what others hear.
    let lease: ProcessedMicLease;
    try {
      lease = await engine.acquireProcessedMic();
    } catch (error) {
      console.warn("Recording microphone could not be opened", error);
      onNotice?.(permissionDenied || (platform === "linux" && isMicrophonePermissionError(error))
        ? "Microphone access denied. Allow microphone access, then try recording again."
        : direct ? "Can't record. Check your Direct microphone in Devices."
        : `Can't record from ${preferredMicrophoneLabel}. Check Devices.`);
      return;
    }
    if (!direct && engine.getDeviceStatus().microphone.state === "fallback") {
      onNotice?.(`Couldn't open ${preferredMicrophoneLabel}. Recording with the default mic.`);
    }
    const next = new MediaRecorder(lease.stream, { mimeType: "audio/webm" });
    next.ondataavailable = (event) => chunks.current.push(event.data);
    next.onstop = async () => {
      lease.release();
      const blob = new Blob(chunks.current, { type: "audio/webm" });
      const bytes = await blob.arrayBuffer();
      const result = await window.sounddeck.saveRecording({ title: `Recording ${new Date().toLocaleTimeString()}`, ext: ".webm", bytes });
      onImport(result);
    };
    next.start();
    setRecorder(next);
    setRecording(true);
  }

  function stop() {
    recorder?.stop();
    setRecorder(null);
    setRecording(false);
  }

  return (
    <div className="panel recorderPanel">
      <section>
        <h2>Recorder</h2>
        <p>{direct || inputDevices.length || recording
          ? "SoundDeck applies your mic filters and saves the clip to this board."
          : "No microphone found. Connect a mic and allow SoundDeck to use it."}</p>
        <button className={recording ? "recording" : ""} onClick={recording ? stop : () => void start()}>{recording && <span className="recPulse" aria-hidden="true" />}{recording ? <Square size={18} /> : <Mic size={18} />}{recording ? "Stop recording" : "Start recording"}</button>
      </section>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
