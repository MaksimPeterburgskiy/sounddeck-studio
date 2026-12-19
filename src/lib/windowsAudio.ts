import type { AudioSettings, SoundDeckPlatform, WindowsAudioAction, WindowsAudioState, WindowsEndpoint } from "../types";
import { findVirtualAudioCandidates, preferredBaseCable, vbCableCaptureName } from "./devices";

export function windowsCableCandidate(devices: MediaDeviceInfo[], state: WindowsAudioState) {
  const candidates = findVirtualAudioCandidates(devices, "win32");
  if (state.standaloneCable) return candidates.find(item => vbCableCaptureName(item.outputLabel)) ?? null;
  return state.cableReady ? preferredBaseCable(candidates) : null;
}

export function isDirectMic(settings: Pick<AudioSettings, "virtualBackend" | "virtualOutputMode"> | undefined) {
  return settings?.virtualOutputMode === "managed" && settings.virtualBackend === "windows-apo";
}

// Desktop setup owns the route choice. Old libraries unconditionally said
// windows-vbcable, even when the user had never chosen to use the driver.
export function applyWindowsAudioState(
  settings: AudioSettings, state: WindowsAudioState, source: "startup" | "refresh" | WindowsAudioAction = "refresh",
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
