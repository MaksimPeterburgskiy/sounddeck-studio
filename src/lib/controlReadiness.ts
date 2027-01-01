import type { AudioSettings } from "../types";
import { isSelectableMediaDevice, normalizeMonitorDeviceId, normalizeSelectableDeviceId } from "./devices";
import { isDirectMic } from "./windowsAudio";

const virtualCablePattern = /vb-audio|cable input|blackhole|^sounddeck/i;

function describeDevices(devices: MediaDeviceInfo[]) {
  return JSON.stringify(devices.map(({ kind, deviceId, groupId, label }) => [kind, deviceId, groupId, label].join("\n")).sort());
}

export function audioDevicesChanged(before: MediaDeviceInfo[], after: MediaDeviceInfo[]) {
  const audio = (device: MediaDeviceInfo) => device.kind !== "videoinput";
  return describeDevices(before.filter(audio)) !== describeDevices(after.filter(audio));
}

// "Default - Headset (Jabra Link) (0b0e:0422)" and "Microphone (Jabra Link)"
// are both on "jabra link". Some Bluetooth and Linux names also end in a profile.
function physicalName(label: string) {
  const name = label.replace(/^(default|communications) - /i, "").replace(/ \([0-9a-f]{4}:[0-9a-f]{4}\)$/i, "");
  return (/ \((.+)\)$/.exec(name)?.[1] ?? name).replace(/( (analog|digital))?( (stereo|mono)| hands-free.*)$/i, "").toLowerCase();
}

function sameOutput(before: MediaDeviceInfo[], after: MediaDeviceInfo[], outputId: string) {
  const find = (devices: MediaDeviceInfo[]) => devices.find((device) => device.kind === "audiooutput" && device.deviceId === (outputId || "default"));
  const output = find(before);
  const current = find(after);
  if (!output?.label || !current || describeDevices([output]) !== describeDevices([current])) return false;
  // The endpoints of one headset can come and go one event at a time, so
  // losing its microphone also puts its output in doubt.
  const name = physicalName(output.label);
  const related = (device: MediaDeviceInfo) => isSelectableMediaDevice(device) &&
    (!device.label || physicalName(device.label) === name || (output.groupId !== "" && device.groupId === output.groupId));
  if (describeDevices(before.filter(related)) !== describeDevices(after.filter(related))) return false;
  if (outputId) return true;
  // Some systems don't say which device the default is. Then any change counts.
  // Otherwise a new output may still be about to become the default.
  const outputs = (devices: MediaDeviceInfo[]) => devices.filter((device) => device.kind === "audiooutput" && isSelectableMediaDevice(device));
  if (!outputs(before).some(related)) return describeDevices(before) === describeDevices(after);
  const known = new Set(outputs(before).map((device) => device.deviceId));
  return outputs(after).every((device) => known.has(device.deviceId));
}

/** True only if no sound output, or device that decides the sound output, differs between two scans. */
export function soundOutputsUnchanged(
  before: MediaDeviceInfo[],
  after: MediaDeviceInfo[],
  settings: Pick<AudioSettings, "monitorDeviceId" | "virtualOutputDeviceId" | "virtualOutputMode" | "virtualBackend">
) {
  const same = (matches: (device: MediaDeviceInfo) => boolean) => describeDevices(before.filter(matches)) === describeDevices(after.filter(matches));
  const direct = isDirectMic(settings);
  const virtualId = direct ? "" : normalizeSelectableDeviceId(settings.virtualOutputDeviceId);
  if (!sameOutput(before, after, normalizeMonitorDeviceId(settings.monitorDeviceId, virtualId))) return false;
  if (virtualId && !sameOutput(before, after, virtualId)) return false;
  // Direct sends sound through a microphone known only by its Windows ID.
  if (direct && !same((device) => device.kind === "audioinput" && isSelectableMediaDevice(device))) return false;
  // Managed routing follows the installed cable.
  return settings.virtualOutputMode !== "managed" || same((device) => isSelectableMediaDevice(device) && virtualCablePattern.test(device.label));
}

// Settings changes and device retries can overlap, including work that restores
// the latest sinks after an older operation finishes. Retain all pending work.
export function trackAudioConfiguration(configuration: { current: Promise<void> | null }, work: Promise<void>): Promise<void> {
  const pending = Promise.allSettled([configuration.current, work]).then(([, result]) => {
    if (result.status === "rejected") throw result.reason;
  });
  configuration.current = pending;
  return pending;
}

// Reserve readiness at the point a change is requested, then complete it with
// the actual work once that work can start (for example, after a React render).
export function beginAudioConfiguration(configuration: { current: Promise<void> | null }) {
  let complete!: (work: Promise<void>) => void;
  const work = new Promise<void>((resolve, reject) => {
    complete = (pending) => { void pending.then(resolve, reject); };
  });
  void trackAudioConfiguration(configuration, work).catch(() => undefined);
  return complete;
}

export function scheduleCableRetries(
  configuration: { current: Promise<void> | null },
  refresh: () => Promise<void>
) {
  // Retry quickly after Windows audio restarts, then once more after
  // Chromium's five-second idle timeout for a recently used speaker.
  const retry = () => trackAudioConfiguration(configuration, refresh()).catch(() => undefined);
  let cancelled = false;
  let timer = setTimeout(async () => {
    await retry();
    if (!cancelled) timer = setTimeout(retry, 6000);
  }, 1000);
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}

// Routing is pending from the first event, before enumeration or sink work
// starts. Repeated events extend that wait. It ends early only if a quick look
// at the devices shows that no sound output is involved; the retry still runs.
export function watchAudioDeviceChanges(
  mediaDevices: Pick<MediaDevices, "addEventListener" | "removeEventListener">,
  configuration: { current: Promise<void> | null },
  retry: () => Promise<void>,
  quickCheck?: { outputsUnchanged: () => Promise<boolean>; outputsReady: () => boolean },
  pollForChange?: () => Promise<boolean>
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let scheduled: ReturnType<typeof beginAudioConfiguration> | null = null;
  let earlier: Promise<void> | null = null;
  let change = { outputsAffected: false, pendingChecks: 0 };
  const check = async (current: typeof change) => {
    if (!quickCheck || current.outputsAffected) return;
    current.pendingChecks++;
    // Take the snapshot now, even if an earlier switch is still in progress.
    const unchanged = quickCheck.outputsReady() && await Promise.all([quickCheck.outputsUnchanged(), earlier])
      .then(([result]) => result, () => false);
    current.pendingChecks--;
    if (current !== change) return;
    // A switch can finish on the fallback without rejecting. Check the final route.
    if (!unchanged || !quickCheck.outputsReady()) current.outputsAffected = true;
    // Checks can finish out of order. Every check in this batch must pass.
    if (current.pendingChecks > 0 || current.outputsAffected) return;
    scheduled?.(Promise.resolve());
    scheduled = null;
  };
  const changed = () => {
    if (timer !== null) clearTimeout(timer);
    if (!scheduled) {
      earlier = configuration.current;
      scheduled = beginAudioConfiguration(configuration);
    }
    timer = setTimeout(() => {
      const work = scheduled;
      timer = null;
      scheduled = null;
      change = { outputsAffected: false, pendingChecks: 0 };
      const pending = Promise.resolve().then(retry);
      if (work) work(pending);
      else void pending.catch(() => undefined);
    }, 600);
    void check(change);
  };
  mediaDevices.addEventListener("devicechange", changed);
  // Chromium's PulseAudio backend can miss devicechange events on Linux.
  // The scan itself does not open a mic or delay playback.
  let stopped = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  if (pollForChange) {
    const poll = async () => {
      const different = await pollForChange().catch(() => false);
      if (stopped) return;
      if (different) changed();
      pollTimer = setTimeout(poll, 3000);
    };
    pollTimer = setTimeout(poll, 3000);
  }
  return () => {
    stopped = true;
    clearTimeout(pollTimer);
    mediaDevices.removeEventListener("devicechange", changed);
    if (timer !== null) clearTimeout(timer);
    change = { outputsAffected: false, pendingChecks: 0 };
    scheduled?.(Promise.resolve());
    timer = null;
    scheduled = null;
  };
}

// Wait for the latest configuration at startup and before every external play.
export async function waitForAudioConfiguration(getConfiguration: () => Promise<void> | null) {
  let configuration;
  do {
    configuration = getConfiguration();
    try {
      await configuration;
    } catch (error) {
      if (configuration === getConfiguration()) throw error;
    }
  } while (configuration !== getConfiguration());
}
