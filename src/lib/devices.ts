const roleDeviceIds = new Set(["default", "communications"]);
const macBlackHole2chPattern = /^blackhole\s+2ch(?:\s+\(virtual\))?$/i;

export function isMicrophonePermissionError(error: unknown) {
  return error instanceof Error && (error.name === "NotAllowedError" || error.name === "SecurityError");
}

export function watchMicrophonePermission(permissions: Permissions, onDenied: (denied: boolean) => void) {
  let status: PermissionStatus | undefined;
  let revision = 0;
  const changed = () => onDenied(status?.state === "denied");
  const refresh = async () => {
    const request = ++revision;
    const result = await permissions.query({ name: "microphone" as PermissionName }).catch(() => undefined);
    if (!result || request !== revision) return;
    status?.removeEventListener("change", changed);
    status = result;
    status.addEventListener("change", changed);
    changed();
  };
  // Querying permission leaves the input unopened, even if enumeration hides its ID.
  void refresh();
  return {
    refresh,
    dispose() {
      revision++;
      status?.removeEventListener("change", changed);
    }
  };
}

export async function enumerateAudioDevices(
  direct: boolean,
  media: Pick<MediaDevices, "enumerateDevices" | "getUserMedia"> = navigator.mediaDevices
) {
  let devices: MediaDeviceInfo[] | undefined;
  try {
    devices = await media.enumerateDevices();
    // A Direct scan must never open a microphone, even if names are hidden.
    if (direct || devices.every(d => d.kind === "videoinput" || (d.deviceId && d.label))) return devices;

    // Chromium's echo cancellation can open the default speaker. When that's
    // VB-CABLE's 16-channel output, it blocks the regular cable for seconds.
    const stream = await media.getUserMedia({ audio: makeMicrophoneConstraints("") });
    stream.getTracks().forEach(track => track.stop());
    return await media.enumerateDevices();
  } catch {
    return devices;
  }
}

export interface VirtualAudioCandidate {
  platform: "win32" | "darwin" | "linux";
  backend: string;
  outputDeviceId: string;
  outputLabel: string;
  expectedInputLabel: string;
  confidence: "managed" | "known" | "possible";
  recommended: boolean;
}

export function isRoleDeviceId(deviceId: string | undefined | null) {
  return roleDeviceIds.has((deviceId || "").toLowerCase());
}

export function normalizeSelectableDeviceId(deviceId: string | undefined | null) {
  return isRoleDeviceId(deviceId) ? "" : deviceId || "";
}

export function normalizeMonitorDeviceId(
  monitorDeviceId: string | undefined | null,
  virtualSinkId: string | undefined | null
) {
  const monitorId = normalizeSelectableDeviceId(monitorDeviceId);
  const sinkId = normalizeSelectableDeviceId(virtualSinkId);
  return sinkId && monitorId === sinkId ? "" : monitorId;
}

export function isSelectableMediaDevice(device: MediaDeviceInfo) {
  return !isRoleDeviceId(device.deviceId);
}

/** Chromium includes the Windows driver adapter in the endpoint label. */
export function vbCableCaptureName(deviceLabel: string): string | null {
  const adapter = /\(VB-Audio (?:Virtual Cable|Cable ([A-D]))\)$/i.exec(deviceLabel.trim());
  if (!adapter) return null;
  return adapter[1] ? `CABLE-${adapter[1].toUpperCase()} Output` : "CABLE Output";
}

export function findCableInputDeviceId(devices: MediaDeviceInfo[]) {
  return findVirtualAudioCandidates(devices, "win32").find((candidate) => candidate.recommended)?.outputDeviceId ?? "";
}

// The Settings backup installs only the base adapter. Never redirect a call
// to a user's separate A–D cable or to a similarly named USB device. Windows
// may put the 16-channel pin before the standard stereo pin in the list.
export function preferredBaseCable(candidates: VirtualAudioCandidate[], inputLabel?: string) {
  const base = candidates.filter(item => vbCableCaptureName(item.outputLabel) === "CABLE Output");
  // The Windows host identifies the speaker by its form factor. Its current
  // name is the only common key with Chromium, which may still have old names.
  if (inputLabel !== undefined) {
    const matches = base.filter(item => item.outputLabel === inputLabel);
    return matches.length === 1 ? matches[0] : null;
  }
  // Older hosts and standalone builds may only have browser labels.
  const stereo = base.filter(item => /^CABLE Input\s*\(/i.test(item.outputLabel));
  const standard = base.filter(item => !/^CABLE In 16\s*Ch\s*\(/i.test(item.outputLabel));
  // Enumeration order can change on each boot. Never pick an arbitrary
  // adapter when two cables have the same preferred pin.
  const preferred = stereo.length ? stereo : standard.length ? standard : base;
  return preferred.length === 1 ? preferred[0] : null;
}

function candidateFromDevice(device: MediaDeviceInfo, platform: VirtualAudioCandidate["platform"], backend: string, expectedInputLabel: string, recommended: boolean, confidence: VirtualAudioCandidate["confidence"] = "managed"): VirtualAudioCandidate {
  return {
    platform,
    backend,
    outputDeviceId: device.deviceId,
    outputLabel: device.label,
    expectedInputLabel,
    confidence,
    recommended
  };
}

export function findVirtualAudioCandidates(devices: MediaDeviceInfo[], platform: string): VirtualAudioCandidate[] {
  const outputs = devices.filter((device) => device.kind === "audiooutput" && isSelectableMediaDevice(device));
  const normalizedPlatform = platform === "darwin" || platform === "linux" || platform === "win32" ? platform : "win32";
  const candidates: VirtualAudioCandidate[] = [];

  if (normalizedPlatform === "win32") {
    const additionalCables: VirtualAudioCandidate[] = [];
    for (const output of outputs) {
      const pairedInput = vbCableCaptureName(output.label);
      if (pairedInput && pairedInput !== "CABLE Output") {
        additionalCables.push(candidateFromDevice(output, "win32", "windows-vbcable", pairedInput, true));
      } else if (/cable input|vb-audio virtual cable/i.test(output.label)) {
        candidates.push(candidateFromDevice(output, "win32", "windows-vbcable", "CABLE Output", true));
      }
    }
    candidates.push(...additionalCables);
  }

  if (normalizedPlatform === "darwin") {
    for (const output of outputs) {
      if (macBlackHole2chPattern.test(output.label.trim())) {
        candidates.push(candidateFromDevice(output, "darwin", "macos-bundled-blackhole", output.label.trim(), true));
      } else if (/blackhole/i.test(output.label)) {
        candidates.push(candidateFromDevice(output, "darwin", "macos-bundled-blackhole", "BlackHole 2ch", false, "known"));
      }
    }
  }

  if (normalizedPlatform === "linux") {
    for (const output of outputs) {
      if (/^sounddeck sink$/i.test(output.label.trim())) {
        candidates.push(candidateFromDevice(output, "linux", "linux-managed-pactl", "SoundDeck Mic", true));
      }
    }
  }

  return candidates;
}

export function getDefaultDeviceLabel(devices: MediaDeviceInfo[], kind: MediaDeviceKind) {
  const label = devices.find((device) => device.kind === kind && device.deviceId.toLowerCase() === "default")?.label || "";
  return label.replace(/^default\s*[-:]\s*/i, "");
}

export function makeMicrophoneConstraints(
  deviceId: string | undefined | null,
  options: { echoCancellation?: boolean } = {}
): MediaTrackConstraints {
  const selectableDeviceId = normalizeSelectableDeviceId(deviceId);
  return {
    ...(selectableDeviceId ? { deviceId: { exact: selectableDeviceId } } : {}),
    echoCancellation: options.echoCancellation ?? false,
    noiseSuppression: false,
    autoGainControl: false
  };
}

export function isSoundDeckInput(label: string) {
  return /^(?:default\s*[-:]\s*)?(?:sounddeck mic|(?:monitor of )?sounddeck sink|sounddeck_sink\.monitor|sounddeck_mic)$/i.test(label.trim());
}

export function linuxVirtualOutput(devices: MediaDeviceInfo[]) {
  const outputs = findVirtualAudioCandidates(devices, "linux");
  const inputs = devices.filter(d => d.kind === "audioinput" && normalizeSelectableDeviceId(d.deviceId) && d.label === "SoundDeck Mic");
  return outputs.length === 1 && inputs.length === 1 && outputs[0].outputLabel === "SoundDeck Sink" && outputs[0].outputDeviceId
    ? outputs[0] : null;
}

// Chromium on Linux calls both role devices just "Default". Pin the real
// endpoint so switching the system default can't silently create a loop.
export function linuxDevice(devices: MediaDeviceInfo[], kind: MediaDeviceKind, saved: string, defaultLabel?: string) {
  const matches = devices.filter(d => d.kind === kind && normalizeSelectableDeviceId(d.deviceId) &&
    (saved ? d.deviceId === saved : d.label === defaultLabel));
  if (matches.length !== 1 || !matches[0].label) return "";
  const device = matches[0];
  return isSoundDeckInput(device.label) ? "" : device.deviceId;
}
