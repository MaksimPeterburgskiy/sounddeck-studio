import { afterEach, describe, expect, it, vi } from "vitest";
import { audioDevicesChanged, beginAudioConfiguration, scheduleCableRetries, soundOutputsUnchanged, trackAudioConfiguration, waitForAudioConfiguration, watchAudioDeviceChanges } from "./controlReadiness";
import { deferred } from "./testing/webAudioFakes";

describe("external control audio readiness", () => {
  afterEach(() => vi.useRealTimers());

  it("makes one later attempt after a busy cable, without holding up controls between scans", async () => {
    vi.useFakeTimers();
    const configuration = { current: null };
    const first = deferred<void>();
    const refresh = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    scheduleCableRetries(configuration, refresh);
    expect(configuration.current).toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledOnce();
    const ready = vi.fn();
    void waitForAudioConfiguration(() => configuration.current).then(ready);
    await vi.advanceTimersByTimeAsync(8000);
    expect(ready).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledOnce();
    first.resolve();
    await vi.advanceTimersByTimeAsync(5000);
    expect(ready).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("cancels the late retry when the first cable scan reconnects or the user changes mode", async () => {
    vi.useFakeTimers();
    const first = deferred<void>();
    const refresh = vi.fn(() => first.promise);
    const stop = scheduleCableRetries({ current: null }, refresh);
    await vi.advanceTimersByTimeAsync(1000);
    stop();
    first.resolve();
    await vi.advanceTimersByTimeAsync(10000);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("marks settings pending before configuration starts and waits for its outcome", async () => {
    const configuration = { current: Promise.resolve() };
    const complete = beginAudioConfiguration(configuration);
    const ready = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration.current).then(ready);
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    const work = deferred<void>();
    complete(work.promise);
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    work.resolve();
    await pending;
    expect(ready).toHaveBeenCalledOnce();
  });

  it.each([false, true])("blocks from devicechange through repeated debounce and retry (retry fails: %s)", async (fails) => {
    vi.useFakeTimers();
    const devices = new EventTarget() as MediaDevices;
    const configuration = { current: Promise.resolve() };
    const work = deferred<void>();
    const retry = vi.fn(() => work.promise);
    const cleanup = watchAudioDeviceChanges(devices, configuration, retry);
    devices.dispatchEvent(new Event("devicechange"));
    const ready = vi.fn();
    const failed = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration.current).then(ready, failed);
    await vi.advanceTimersByTimeAsync(599);
    expect(retry).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
    devices.dispatchEvent(new Event("devicechange"));
    await vi.advanceTimersByTimeAsync(599);
    expect(retry).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(retry).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
    if (fails) work.reject(new Error("Routing failed"));
    else work.resolve();
    await pending;
    expect(ready).toHaveBeenCalledTimes(fails ? 0 : 1);
    expect(failed).toHaveBeenCalledTimes(fails ? 1 : 0);
    cleanup();
  });

  it("stops blocking once a device change turns out to be unrelated, but still runs the retry", async () => {
    vi.useFakeTimers();
    const devices = new EventTarget() as MediaDevices;
    const configuration = { current: Promise.resolve() };
    const check = deferred<boolean>();
    const retry = vi.fn(() => new Promise<void>(() => undefined));
    const cleanup = watchAudioDeviceChanges(devices, configuration, retry, {
      outputsReady: () => true,
      outputsUnchanged: vi.fn(async () => true).mockReturnValueOnce(check.promise)
    });
    devices.dispatchEvent(new Event("devicechange"));
    const ready = vi.fn();
    void waitForAudioConfiguration(() => configuration.current).then(ready);
    await vi.advanceTimersByTimeAsync(20);
    expect(ready).not.toHaveBeenCalled();
    check.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(ready).toHaveBeenCalledOnce();
    devices.dispatchEvent(new Event("devicechange"));
    await vi.advanceTimersByTimeAsync(600);
    expect(retry).toHaveBeenCalledOnce();
    await waitForAudioConfiguration(() => configuration.current);
    cleanup();
  });

  it("retries a detected hotplug without a devicechange event and cancels the poll on disposal", async () => {
    vi.useFakeTimers();
    const configuration = { current: null };
    const retry = vi.fn(async () => undefined);
    const lastScan = deferred<boolean>();
    const poll = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockReturnValueOnce(lastScan.promise);
    const stop = watchAudioDeviceChanges(new EventTarget(), configuration, retry, undefined, poll);
    await vi.advanceTimersByTimeAsync(3000);
    expect(configuration.current).toBeNull();
    await vi.advanceTimersByTimeAsync(3600);
    expect(retry).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2400);
    stop();
    lastScan.resolve(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(retry).toHaveBeenCalledOnce();
    expect(poll).toHaveBeenCalledTimes(3);
  });

  it("detects a missing or renamed audio device and ignores enumeration order and cameras", () => {
    const mic = { kind: "audioinput", deviceId: "mic", groupId: "headset", label: "Microphone" } as MediaDeviceInfo;
    const headphones = { kind: "audiooutput", deviceId: "output", groupId: "headset", label: "Headphones" } as MediaDeviceInfo;
    const camera = { kind: "videoinput", deviceId: "camera", groupId: "camera", label: "Camera" } as MediaDeviceInfo;
    expect(audioDevicesChanged([mic, headphones], [camera, headphones, mic])).toBe(false);
    expect(audioDevicesChanged([mic, headphones], [headphones])).toBe(true);
    expect(audioDevicesChanged([mic, headphones], [mic, { ...headphones, label: "Renamed headphones" }])).toBe(true);
  });

  it.each(["unchanged", "missing", "unknown"])("waits for a slower first device check when the second finds no change (first output: %s)", async (result) => {
    vi.useFakeTimers();
    const devices = new EventTarget() as MediaDevices;
    const configuration = { current: Promise.resolve() };
    const first = deferred<boolean>();
    const retry = deferred<void>();
    const unchanged = vi.fn(async () => true).mockReturnValueOnce(first.promise);
    const cleanup = watchAudioDeviceChanges(devices, configuration, () => retry.promise, { outputsReady: () => true, outputsUnchanged: unchanged });
    devices.dispatchEvent(new Event("devicechange"));
    devices.dispatchEvent(new Event("devicechange"));
    const play = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration.current).then(play);
    await vi.advanceTimersByTimeAsync(0);
    expect(play).not.toHaveBeenCalled();
    if (result === "unknown") first.reject(new Error("Enumeration failed"));
    else first.resolve(result === "unchanged");
    await vi.advanceTimersByTimeAsync(0);
    expect(play).toHaveBeenCalledTimes(result === "unchanged" ? 1 : 0);
    if (result !== "unchanged") {
      await vi.advanceTimersByTimeAsync(600);
      expect(play).not.toHaveBeenCalled();
    }
    retry.resolve();
    await pending;
    expect(play).toHaveBeenCalledOnce();
    cleanup();
  });

  it.each(["disappears and returns", "cannot be checked", "had already failed"])("blocks until the retry when an output %s", async (reason) => {
    vi.useFakeTimers();
    const devices = new EventTarget() as MediaDevices;
    const configuration = { current: Promise.resolve() };
    const work = deferred<void>();
    const unchanged = vi.fn(async () => true);
    if (reason === "had already failed") void trackAudioConfiguration(configuration, Promise.reject(new Error("Routing failed"))).catch(() => undefined);
    else if (reason === "cannot be checked") unchanged.mockRejectedValueOnce(new Error("Enumeration failed"));
    else unchanged.mockResolvedValueOnce(false);
    const cleanup = watchAudioDeviceChanges(devices, configuration, () => work.promise, { outputsReady: () => true, outputsUnchanged: unchanged });
    devices.dispatchEvent(new Event("devicechange"));
    devices.dispatchEvent(new Event("devicechange"));
    const ready = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration.current).then(ready);
    await vi.advanceTimersByTimeAsync(600);
    expect(ready).not.toHaveBeenCalled();
    work.resolve();
    await pending;
    expect(ready).toHaveBeenCalledOnce();
    cleanup();
  });

  it("tracks a new device debounce while an older retry is in flight", async () => {
    vi.useFakeTimers();
    const devices = new EventTarget() as MediaDevices;
    const configuration = { current: Promise.resolve() };
    const first = deferred<void>();
    const second = deferred<void>();
    const retry = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const cleanup = watchAudioDeviceChanges(devices, configuration, retry);
    devices.dispatchEvent(new Event("devicechange"));
    await vi.advanceTimersByTimeAsync(600);
    devices.dispatchEvent(new Event("devicechange"));
    const ready = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration.current).then(ready);
    first.resolve();
    await vi.advanceTimersByTimeAsync(600);
    expect(retry).toHaveBeenCalledTimes(2);
    expect(ready).not.toHaveBeenCalled();
    second.resolve();
    await pending;
    expect(ready).toHaveBeenCalledOnce();
    cleanup();
  });

  it("releases a cancelled debounce and removes its listener without releasing older routing", async () => {
    vi.useFakeTimers();
    const devices = new EventTarget() as MediaDevices;
    const work = deferred<void>();
    const configuration = { current: work.promise };
    const retry = vi.fn();
    const cleanup = watchAudioDeviceChanges(devices, configuration, retry);
    devices.dispatchEvent(new Event("devicechange"));
    const ready = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration.current).then(ready);
    cleanup();
    devices.dispatchEvent(new Event("devicechange"));
    await vi.advanceTimersByTimeAsync(600);
    expect(retry).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
    work.resolve();
    await pending;
    expect(ready).toHaveBeenCalledOnce();
  });

  it("retains pending routing when overlapping settings or device retries finish first", async () => {
    const configuration = { current: null as Promise<void> | null };
    const earlier = deferred<void>();
    const newer = deferred<void>();
    trackAudioConfiguration(configuration, earlier.promise);
    const ready = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration.current).then(ready);
    trackAudioConfiguration(configuration, newer.promise);
    newer.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    earlier.resolve();
    await pending;
    expect(ready).toHaveBeenCalledOnce();
  });

  it("allows successful routing to supersede a failed operation", async () => {
    const configuration = { current: null as Promise<void> | null };
    const earlier = deferred<void>();
    const newer = deferred<void>();
    trackAudioConfiguration(configuration, earlier.promise);
    const ready = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration.current).then(ready);
    trackAudioConfiguration(configuration, newer.promise);
    earlier.reject(new Error("Old routing failed"));
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    newer.resolve();
    await pending;
    expect(ready).toHaveBeenCalledOnce();
  });

  it("waits for older work to settle before reporting the latest routing failure", async () => {
    const configuration = { current: null as Promise<void> | null };
    const earlier = deferred<void>();
    const newer = deferred<void>();
    trackAudioConfiguration(configuration, earlier.promise);
    const tracked = trackAudioConfiguration(configuration, newer.promise);
    const settled = vi.fn();
    const pending = tracked.catch(settled);
    newer.reject(new Error("Latest routing failed"));
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    earlier.resolve();
    await pending;
    expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "Latest routing failed" }));
  });

  it("waits for configuration that starts before an unconfigured wait settles", async () => {
    let configuration: Promise<void> | null = null;
    const ready = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration).then(ready);
    const startup = deferred<void>();
    configuration = startup.promise;
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    startup.resolve();
    await pending;
    expect(ready).toHaveBeenCalledOnce();
  });

  it("waits for newer settings when the initial configuration is superseded", async () => {
    const initial = deferred<void>();
    const latest = deferred<void>();
    let configuration = initial.promise;
    const ready = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration).then(ready);
    configuration = latest.promise;
    initial.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    latest.resolve();
    await pending;
    expect(ready).toHaveBeenCalledOnce();
  });

  it("does not report readiness if configuration rejects", async () => {
    const configuration = deferred<void>();
    const ready = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration.promise).then(ready);
    configuration.reject(new Error("Configuration failed"));
    await expect(pending).rejects.toThrow("Configuration failed");
    expect(ready).not.toHaveBeenCalled();
  });

  it("waits for the latest configuration even if a superseded one rejects", async () => {
    const previous = deferred<void>();
    const latest = deferred<void>();
    let configuration = previous.promise;
    const play = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration).then(play);
    configuration = latest.promise;
    previous.reject(new Error("Superseded configuration failed"));
    await Promise.resolve();
    await Promise.resolve();
    expect(play).not.toHaveBeenCalled();
    latest.resolve();
    await pending;
    expect(play).toHaveBeenCalledOnce();
  });
});

describe("sound output comparison", () => {
  const device = (kind: MediaDeviceKind, deviceId: string, groupId: string, label = deviceId) => ({ kind, deviceId, groupId, label }) as MediaDeviceInfo;
  const systemDefault = (groupId: string) => device("audiooutput", "default", groupId, `Default - ${groupId}`);
  const speakers = device("audiooutput", "speakers", "speakers");
  const headset = [device("audiooutput", "headset", "headset"), device("audioinput", "headset-mic", "headset")];
  const screen = device("audiooutput", "screen", "screen");
  const webcam = device("audioinput", "webcam", "webcam");
  const cable = device("audiooutput", "cable", "cable", "CABLE Input (VB-Audio Virtual Cable)");
  // Windows doesn't always group the endpoints of one device.
  const usb = [device("audiooutput", "usb", "usb", "Headphones (Jabra Link) (0b0e:0422)"), device("audioinput", "usb-mic", "usb-mic", "Microphone (Jabra Link)")];
  const usbRoute = { monitorDeviceId: "usb", virtualOutputDeviceId: "", virtualOutputMode: "manual" as const, virtualBackend: "manual" as const };
  const base = [systemDefault("speakers"), speakers, ...headset, cable];
  const route = { monitorDeviceId: "headset", virtualOutputDeviceId: "cable", virtualOutputMode: "manual" as const, virtualBackend: "manual" as const };
  const followDefault = { ...route, monitorDeviceId: "" };
  const without = (id: string) => base.filter(({ deviceId }) => deviceId !== id);
  // Linux lists a default without saying which device it is.
  const unnamed = [device("audiooutput", "default", "default", "Default"), speakers, screen];

  it.each([
    ["a microphone appears", base, [...base, webcam], route],
    ["another output appears", base, [...base, screen], route],
    ["another output disappears", [...base, screen], base, route],
    ["another USB device disappears", [...usb, device("audioinput", "cam", "cam", "Microphone (USB Camera) (046d:085c)")], usb, usbRoute],
    ["the unused system default moves", base, [systemDefault("cable"), ...base.slice(1)], route],
    ["a microphone appears while following the default", base, [...base, webcam], followDefault],
    ["another output disappears while following the default", [...base, screen], base, followDefault],
    ["a microphone appears in managed mode", base, [...base, webcam], { ...route, virtualOutputMode: "managed" as const, virtualBackend: "windows-vbcable" as const }]
  ])("ignores a change when %s", (_change, before, after, settings) => {
    expect(soundOutputsUnchanged(before, after, settings)).toBe(true);
  });

  it.each([
    ["the selected output disappears", base, without("headset"), route],
    ["the selected headset loses its microphone", base, without("headset-mic"), route],
    ["the selected device loses an ungrouped microphone", [speakers, ...usb], [speakers, usb[0]], usbRoute],
    ["the default device loses an ungrouped microphone", [device("audiooutput", "default", "usb", `Default - ${usb[0].label}`), ...usb], [device("audiooutput", "default", "usb", `Default - ${usb[0].label}`), usb[0]], { ...usbRoute, monitorDeviceId: "" }],
    ["a Bluetooth headset switches profile", [device("audiooutput", "usb", "a", "Headphones (WH-1000 Stereo)")], [device("audiooutput", "usb", "a", "Headphones (WH-1000 Stereo)"), device("audioinput", "hfp", "b", "Headset (WH-1000 Hands-Free AG Audio)")], usbRoute],
    ["the virtual output disappears", base, without("cable"), route],
    ["the followed default moves", base, [systemDefault("headset"), ...base.slice(1)], followDefault],
    ["an output that could become the followed default appears", base, [...base, screen], followDefault],
    ["a microphone changes beside an unnamed default", unnamed, [...unnamed, webcam], { ...followDefault, virtualOutputDeviceId: "" }],
    ["an output disappears beside an unnamed default", unnamed, unnamed.slice(0, 2), { ...followDefault, virtualOutputDeviceId: "" }],
    ["the selected output was already missing", without("headset"), without("headset"), route],
    ["nothing has been scanned yet", [], base, route],
    ["a managed cable appears", without("cable"), base, { ...route, virtualOutputDeviceId: "", virtualOutputMode: "managed" as const, virtualBackend: "windows-vbcable" as const }],
    ["a microphone changes while Direct is routed through one", base, [...base, webcam], { ...route, virtualOutputMode: "managed" as const, virtualBackend: "windows-apo" as const }]
  ])("reports a change when %s", (_change, before, after, settings) => {
    expect(soundOutputsUnchanged(before, after, settings)).toBe(false);
  });
});
