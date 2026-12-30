import type { AudioSettings, SoundDeckPlatform, WindowsAudioAction, WindowsAudioState, WindowsEndpoint } from "../types";
import type { AudioDeviceStatus } from "./audioEngine";
import { findVirtualAudioCandidates, getDefaultDeviceLabel, normalizeSelectableDeviceId, preferredBaseCable, vbCableCaptureName, type VirtualAudioCandidate } from "./devices";

export type WindowsAudioScan = WindowsAudioState & { browserCableLabel?: string };
export type CableOutputConflict = { deviceId: string; isDefault: boolean };

// The two playback devices on the base adapter can't open at the same time.
// Chromium also uses the Windows default speaker for echo cancellation.
export function conflictingCableOutput(
  settings: AudioSettings, devices: MediaDeviceInfo[], cableInputLabel?: string
): CableOutputConflict | undefined {
  if (settings.virtualOutputMode !== "managed" || settings.virtualBackend !== "windows-vbcable") return;
  const outputs = devices.filter(d => d.kind === "audiooutput" && normalizeSelectableDeviceId(d.deviceId));
  // While the regular speaker is busy, the browser ID can be empty but
  // the Windows probe still supplies its name.
  const selected = outputs.find(d => d.deviceId === settings.virtualOutputDeviceId)?.label || cableInputLabel;
  if (!selected || vbCableCaptureName(selected) !== "CABLE Output") return;
  const other = outputs.find(d => d.label !== selected && vbCableCaptureName(d.label) === "CABLE Output");
  if (other) return { deviceId: other.deviceId, isDefault: getDefaultDeviceLabel(devices, "audiooutput") === other.label };
}

export function windowsCableCandidate(devices: MediaDeviceInfo[], state: WindowsAudioScan) {
  if (state.cableAmbiguous || state.cableOpenFailed) return null;
  const candidates = findVirtualAudioCandidates(devices, "win32");
  if (state.standaloneCable && !state.cableInputLabel) {
    const first = candidates.find(item => vbCableCaptureName(item.outputLabel));
    if (!first || vbCableCaptureName(first.outputLabel) !== "CABLE Output") return first ?? null;
    return preferredBaseCable(candidates);
  }
  // A restart flag can survive an upgrade even if the existing cable still
  // works. Keep a usable route and show the restart notice independently.
  return state.cableReady ? preferredBaseCable(candidates, state.browserCableLabel ?? state.cableInputLabel) : null;
}

// Chromium can keep the old friendly name until an audio device is added
// or removed. Remember the verified pair of IDs in this renderer only.
// An install or a change of playback device must establish a new pair.
export function createWindowsCableMatcher() {
  let paired: { windowsId: string; browserId: string } | undefined;
  return (state: WindowsAudioState, devices: MediaDeviceInfo[]): WindowsAudioScan => {
    if (!state.cableInputId || !state.cableReady || state.cableAmbiguous || state.scanFailed) return state;
    if (paired?.windowsId === state.cableInputId) {
      const known = devices.find(d => d.kind === "audiooutput" && d.deviceId === paired?.browserId);
      if (known && vbCableCaptureName(known.label) === "CABLE Output") {
        return { ...state, browserCableLabel: known.label };
      }
    }
    const found = windowsCableCandidate(devices, state);
    if (found?.outputDeviceId) paired = { windowsId: state.cableInputId, browserId: found.outputDeviceId };
    return state;
  };
}

export function isCableCapture(label: string, expected: string) {
  return vbCableCaptureName(label) === expected ||
    label.replace(/^(default|communications)\s*[-:]\s*/i, "").trim().toLowerCase() === expected.toLowerCase();
}

export interface WindowsCableStatus {
  state: "connecting" | "ready" | "retry" | "blocked" | "loopback";
  message: string;
}

// The installer can verify the Windows devices, but only the renderer knows
// whether its audio context actually opened the selected playback device.
export function windowsCableStatus(
  state: WindowsAudioState, candidate: VirtualAudioCandidate | null, devices: MediaDeviceInfo[],
  settings: AudioSettings, status: AudioDeviceStatus, reconnectCall = false
): WindowsCableStatus {
  const selectedId = settings.virtualOutputDeviceId;
  const output = status.virtualOutput;
  if (state.cableRestart) return { state: "blocked", message: state.restartMessage || "Restart Windows to finish setting up VB-CABLE." };
  if (state.scanFailed) return { state: "blocked", message: state.message || "Can't check Windows audio. Refresh devices." };
  if (state.cableAmbiguous) return { state: "blocked", message: "Give the VB-CABLE playback devices different names in Windows Sound settings, then refresh devices." };
  if (!state.standaloneCable && !state.cableInstalled) {
    return { state: "blocked", message: "The VB-CABLE driver is missing. Reinstall it in Settings or switch to Direct." };
  }
  const openFailed = "SoundDeck couldn't open VB-CABLE. Close other apps using it, then refresh devices.";
  if (state.cableOpenFailed) return { state: "retry", message: openFailed };
  if (!state.standaloneCable && !state.cableReady) {
    return { state: "retry", message: "Enable CABLE Input and CABLE Output in Windows Sound settings, then refresh devices." };
  }
  if (!candidate || !selectedId || candidate.outputDeviceId !== selectedId) {
    return { state: "retry", message: "Can't find the VB-CABLE playback device. Refresh devices. If you just renamed it, quit and reopen SoundDeck." };
  }
  const capture = devices.find(d => d.kind === "audioinput" && normalizeSelectableDeviceId(d.deviceId) &&
    isCableCapture(d.label, candidate.expectedInputLabel));
  if (!capture) return { state: "retry", message: `Can't find ${candidate.expectedInputLabel} in your inputs. Check Windows Sound settings, then refresh devices.` };
  if (output?.deviceId !== selectedId || output.state === "connecting") {
    return { state: "connecting", message: "Connecting to VB-CABLE…" };
  }
  if (output.state !== "selected") return { state: "retry", message: openFailed };
  // Demand-based capture can be closed between calls. Warn before a call
  // starts if the preferred mic is absent and the default is the cable.
  const mic = devices.find(d => d.kind === "audioinput" && d.deviceId === settings.microphoneDeviceId);
  const micLabel = mic?.label || getDefaultDeviceLabel(devices, "audioinput");
  if (settings.micPassthrough && (status.microphone.cableLoopback || isCableCapture(micLabel, candidate.expectedInputLabel))) {
    return { state: "loopback", message: "VB-CABLE is connected. Choose a different microphone in Devices to send your voice." };
  }
  const name = capture.label.replace(/\s*\(VB-Audio (?:Virtual Cable|Cable [A-D])\)$/i, "").trim();
  const message = `Choose ${name || candidate.expectedInputLabel} as the microphone in your call app.`;
  return { state: "ready", message: reconnectCall ? `${message} If you're already in a call, reselect the mic or rejoin.` : message };
}

// Chromium can decorate Windows USB device names with a vendor/product ID.
function windowsLabel(label: string) {
  return label.trim().replace(/ \([a-f0-9]{4}:[a-f0-9]{4}\)$/i, "");
}

export function microphoneEndpointId(microphones: WindowsEndpoint[], browserLabel: string) {
  const label = windowsLabel(browserLabel);
  const matches = microphones.filter(mic => label && mic.label === label);
  return matches.length === 1 ? matches[0].id : "";
}

function resolveBackupMicrophone(settings: AudioSettings, state: WindowsAudioState, devices: MediaDeviceInfo[]) {
  // Keep System default dynamic. A browser ID can change on relaunch, and
  // groupId is neither persistent nor unique to one input.
  const id = normalizeSelectableDeviceId(settings.microphoneDeviceId);
  if (!id) return;
  const inputs = devices.filter(d => d.kind === "audioinput" && normalizeSelectableDeviceId(d.deviceId) && d.label.trim());
  let mic = inputs.find(d => d.deviceId === id);
  if (!mic) {
    const nativeId = settings.microphoneEndpointId;
    const matches = nativeId
      ? inputs.filter(d => microphoneEndpointId(state.microphones, d.label) === nativeId)
      : inputs.filter(d => d.label.trim() === settings.microphoneDeviceLabel.trim());
    if (matches.length !== 1) return;
    mic = matches[0];
  }
  return {
    microphoneDeviceId: mic.deviceId,
    microphoneDeviceLabel: mic.label,
    microphoneEndpointId: microphoneEndpointId(state.microphones, mic.label) || settings.microphoneEndpointId
  };
}

export function isDirectMic(settings: Pick<AudioSettings, "virtualBackend" | "virtualOutputMode"> | undefined) {
  return settings?.virtualOutputMode === "managed" && settings.virtualBackend === "windows-apo";
}

// Desktop setup owns the route choice. Old libraries unconditionally said
// windows-vbcable, even when the user had never chosen to use the driver.
export function applyWindowsAudioState(
  settings: AudioSettings, state: WindowsAudioScan, source: "startup" | "refresh" | WindowsAudioAction = "refresh",
  devices?: MediaDeviceInfo[]
): AudioSettings {
  const changedRoute = source === "Attach" || source === "UseDirect" || source === "InstallCable" || source === "RemoveCable";
  if (!changedRoute && settings.virtualOutputMode !== "managed") return settings;
  // A saved library alone cannot authorize either endpoint. At startup wait
  // without a sink until the machine preference has been read successfully.
  // Later failures leave the already verified route running.
  if (state.scanFailed) return source === "startup"
    ? { ...settings, virtualBackend: "windows-apo", virtualOutputDeviceId: "", directMicEndpointId: "" }
    : settings;
  const direct = state.backend === "windows-apo";
  const endpoint = direct && !state.otherUser ? state.endpointId : "";
  return {
    ...settings,
    ...(!direct && devices && resolveBackupMicrophone(settings, state, devices)),
    virtualOutputMode: "managed",
    virtualBackend: state.backend,
    directMicEndpointId: endpoint,
    // Resolve a backup before exposing the route to playback commands.
    // Never fall back to a saved sink on startup or a backend switch.
    virtualOutputDeviceId: direct ? "" : devices ? windowsCableCandidate(devices, state)?.outputDeviceId || ""
      : source === "startup" || changedRoute || settings.virtualBackend !== state.backend ? "" : settings.virtualOutputDeviceId
  };
}

export function managedBackendForPlatform(platform: SoundDeckPlatform) {
  switch (platform) {
    case "win32": return "windows-apo";
    case "darwin": return "macos-bundled-blackhole";
    case "linux": return "linux-managed-pactl";
    default: return "manual";
  }
}

// Friendly names are not unique. Keep visually identical devices selectable
// without interpreting a browser device ID as a native ID.
export function endpointDisplayName(endpoints: WindowsEndpoint[], endpoint: WindowsEndpoint) {
  return endpoints.some((item) => item.id !== endpoint.id && item.label === endpoint.label)
    ? `${endpoint.label} (…${endpoint.id.slice(-7, -1)})`
    : endpoint.label;
}
