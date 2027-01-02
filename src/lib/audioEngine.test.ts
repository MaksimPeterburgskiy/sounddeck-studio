import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudioEngine } from "./audioEngine";
import { getDefaultSoundEffects } from "./model";
import type { AudioSettings, MicFilter } from "../types";
import { FakeAudioContext, FakeOfflineAudioContext, FakeAudioWorkletNode, FakeGainNode, FakeWorker, deferred, fakeStream, makeAudioSettings, makeSound, waitForMockCalls } from "./testing/webAudioFakes";

const settings: AudioSettings = makeAudioSettings();

const playbackSettings: AudioSettings = makeAudioSettings({
  micPassthrough: false,
  soundboardToVirtualMic: false,
  monitorToHeadphones: true,
  monitorMicToHeadphones: false
});

function liveMediaSources(context: FakeAudioContext) {
  return context.mediaSources.filter((source) => source.disconnect.mock.calls.length === 0);
}

describe("AudioEngine mic routing", () => {
  beforeEach(() => {
    FakeAudioContext.instances = [];
    FakeWorker.instances = [];
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("OfflineAudioContext", FakeOfflineAudioContext);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps the Linux mix off speakers and rejects a live virtual mic track", async () => {
    const mic = fakeStream();
    Object.assign(mic.track, { label: "SoundDeck Mic" });
    const getUserMedia = vi.fn().mockResolvedValue(mic.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    const selectLinuxMonitor = vi.fn().mockResolvedValue("headphones");
    const sendLinuxMix = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("window", { sounddeck: { selectLinuxMonitor, sendLinuxMix } });
    const linux = { token: "route", input: "usb", output: "phones", outputLabel: "Headphones" };
    const config = { ...makeAudioSettings({ virtualBackend: "linux-managed-pactl", microphoneDeviceId: "" }), linux };
    const engine = new AudioEngine(config, vi.fn());
    await engine.configure(config, "sink");
    const [monitor, virtual] = FakeAudioContext.instances;
    expect(virtual.sinkId).toEqual({ type: "none" });
    expect(monitor.sinkId).toEqual({ type: "none" });
    expect(virtual.gains.some(gain => gain.connections.includes(virtual.destination))).toBe(false);
    expect(monitor.gains.some(gain => gain.connections.includes(monitor.destination))).toBe(false);
    const packet = new MessageEvent("message", { data: new Float32Array(960) });
    monitor.workletNodes[0].port.onmessage!(packet);
    virtual.workletNodes[0].port.onmessage!(packet);
    expect(sendLinuxMix.mock.calls.map(call => call[0])).toEqual(["headphones", "route"]);
    expect(getUserMedia).toHaveBeenCalledWith({ audio: expect.objectContaining({ deviceId: { exact: "usb" } }) });
    expect(mic.track.stop).toHaveBeenCalledOnce();
    expect(engine.getDeviceStatus().microphone.cableLoopback).toBe(true);
    virtual.workletNodes[0].onprocessorerror!();
    expect(engine.getDeviceStatus().virtualOutput?.state).toBe("unavailable");
    monitor.workletNodes[0].onprocessorerror!();
    expect(engine.getDeviceStatus().monitor.state).toBe("unavailable");
    await engine.configure({ ...config, linux: { ...linux, token: undefined } }, "");
    expect(engine.getDeviceStatus().virtualOutput).toBeNull();
    expect(getUserMedia).toHaveBeenCalledOnce();
    await engine.dispose();
  });

  it("recovers a failed Linux monitor without redirecting audio or exhausting worklet credits", async () => {
    const selectLinuxMonitor = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue("phones");
    const sendLinuxMix = vi.fn().mockRejectedValueOnce(new Error("disconnected")).mockResolvedValue(undefined);
    vi.stubGlobal("window", { sounddeck: { selectLinuxMonitor, sendLinuxMix } });
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    const config = { ...playbackSettings, linux: { input: "", output: "usb", outputLabel: "Headphones" } };
    const engine = new AudioEngine(config, vi.fn());
    const [monitor] = FakeAudioContext.instances;
    await engine.configure(config, "");
    expect(engine.getDeviceStatus().monitor.state).toBe("unavailable");
    await engine.retryPreferredDevices();
    expect(engine.getDeviceStatus().monitor.state).toBe("selected");
    expect(monitor.setSinkId).not.toHaveBeenCalled();
    const { port } = monitor.workletNodes[0];
    port.onmessage!(new MessageEvent("message", { data: new Float32Array(960) }));
    await waitForMockCalls(port.postMessage, 1);
    port.onmessage!(new MessageEvent("message", { data: new Float32Array(960) }));
    await waitForMockCalls(port.postMessage, 2);
    expect(sendLinuxMix).toHaveBeenCalledTimes(2);
    expect(port.postMessage).toHaveBeenCalledTimes(2);
    await engine.dispose();
  });

  it("opens passthrough for an active cable recorder and releases it when the recorder stops", async () => {
    const first = fakeStream();
    const fallback = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValueOnce(first.stream).mockResolvedValueOnce(fallback.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const engine = new AudioEngine(settings, vi.fn());
    await engine.setCableCaptureDemand(false);
    await engine.configure(settings, "cable-device");
    const [, virtual] = FakeAudioContext.instances;
    expect(getUserMedia).not.toHaveBeenCalled();

    await engine.setCableCaptureDemand(true);
    await engine.setCableCaptureDemand(true);
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(liveMediaSources(virtual)[0].stream).toBe(first.stream);
    await engine.setCableCaptureDemand(false);
    expect(first.track.stop).toHaveBeenCalledOnce();
    expect(virtual.state).toBe("suspended");

    // Unknown demand (for example, after a helper error) restores passthrough.
    await engine.setCableCaptureDemand(null);
    expect(liveMediaSources(virtual)[0].stream).toBe(fallback.stream);
    await engine.dispose();
  });

  it("keeps a live headphone monitor connected across cable demand changes", async () => {
    const captured = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const monitored = { ...settings, monitorMicToHeadphones: true };
    const engine = new AudioEngine(monitored, vi.fn());
    await engine.setCableCaptureDemand(false);
    await engine.configure(monitored, "cable-device");
    const [monitor, virtual] = FakeAudioContext.instances;
    const originalMonitor = liveMediaSources(monitor)[0];
    await engine.setCableCaptureDemand(true);
    expect(virtual.state).toBe("running");
    await engine.setCableCaptureDemand(false);
    expect(virtual.state).toBe("suspended");
    expect(originalMonitor.disconnect).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(captured.track.stop).not.toHaveBeenCalled();
    await engine.dispose();
  });

  it("honors the always-on override without an active cable recorder", async () => {
    const mic = fakeStream();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(mic.stream) } });
    const engine = new AudioEngine(settings, vi.fn());
    await engine.setCableCaptureDemand(false);
    await engine.configure({ ...settings, micPassthroughAlwaysOn: true }, "cable-device");
    const [, virtual] = FakeAudioContext.instances;
    expect(liveMediaSources(virtual)[0].stream).toBe(mic.stream);
    await engine.configure(settings, "cable-device");
    expect(virtual.state).toBe("suspended");
    expect(mic.track.stop).toHaveBeenCalledOnce();
    await engine.dispose();
  });

  it("resumes only the live microphone route and releases its output when the route closes", async () => {
    const mic = fakeStream();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(mic.stream) } });
    const engine = new AudioEngine(settings, vi.fn());
    await engine.configure(settings, "cable-device");
    const [monitor, virtual] = FakeAudioContext.instances;
    expect(monitor.state).toBe("suspended");
    expect(virtual.state).toBe("running");

    await engine.configure({ ...settings, micPassthrough: false, monitorMicToHeadphones: true }, "cable-device");
    expect(virtual.state).toBe("suspended");
    expect(monitor.state).toBe("running");
    await engine.configure(playbackSettings, "cable-device");
    expect(monitor.state).toBe("suspended");
    await engine.dispose();
  });

  it("mutes microphone buses independently and restores their saved gains without reopening capture", async () => {
    const getUserMedia = vi.fn().mockResolvedValue(fakeStream().stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const initial = makeAudioSettings({ monitorMicToHeadphones: true, micMonitorVolume: 0.3, micVirtualVolume: 0.7, micVirtualMuted: true });
    const engine = new AudioEngine(initial, vi.fn());
    await engine.configure(initial, "cable-device");
    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    const monitorGain = monitorContext.gains.find((gain) => gain === monitorContext.mediaSources[0].connect.mock.calls[0][0])!;
    const virtualGain = virtualContext.gains.find((gain) => gain === virtualContext.mediaSources[0].connect.mock.calls[0][0])!;
    expect(monitorGain.gain.value).toBe(0.3);
    expect(virtualGain.gain.value).toBe(0);
    await engine.configure({ ...initial, micMonitorMuted: true, micVirtualMuted: false }, "cable-device");
    expect(monitorGain.gain.value).toBe(0);
    expect(virtualGain.gain.value).toBe(0.7);
    await engine.configure({ ...initial, micVirtualMuted: false }, "cable-device");
    expect(monitorGain.gain.value).toBe(0.3);
    expect(virtualGain.gain.value).toBe(0.7);
    expect(getUserMedia).toHaveBeenCalledOnce();
    await engine.dispose();
  });

  it("applies microphone and soundboard mute immediately while a sink switch is pending", async () => {
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(fakeStream().stream) } });
    const initial = makeAudioSettings({ monitorMicToHeadphones: true, micVirtualVolume: 0.7, micMonitorVolume: 0.3 });
    const engine = new AudioEngine(initial, vi.fn());
    await engine.configure(initial, "cable-device");
    const [monitor, virtual] = FakeAudioContext.instances;
    const switching = deferred<void>();
    monitor.setSinkId.mockReturnValueOnce(switching.promise);
    const configuring = engine.configure({
      ...initial, micVirtualMuted: true, micMonitorMuted: true,
      soundboardVirtualMuted: true, soundboardMonitorMuted: true
    }, "cable-device");
    for (const context of [monitor, virtual]) {
      expect(context.gains.every((gain) => gain.gain.value === 0)).toBe(true);
    }
    switching.resolve();
    await configuring;
    await engine.dispose();
  });

  it("stops stale mic streams when overlapping reconfiguration resolves out of order", async () => {
    const firstOpen = deferred<MediaStream>();
    const secondOpen = deferred<MediaStream>();
    const getUserMedia = vi.fn()
      .mockReturnValueOnce(firstOpen.promise)
      .mockReturnValueOnce(secondOpen.promise);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const first = fakeStream();
    const second = fakeStream();
    const engine = new AudioEngine(settings, vi.fn());

    const firstConfigure = engine.configure(settings, "cable-device");
    await waitForMockCalls(getUserMedia, 1);

    const secondConfigure = engine.configure(settings, "cable-device");

    secondOpen.resolve(second.stream);
    await secondConfigure;
    firstOpen.resolve(first.stream);
    await firstConfigure;

    const virtualContext = FakeAudioContext.instances[1];
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(first.track.stop).toHaveBeenCalledTimes(1);
    expect(second.track.stop).not.toHaveBeenCalled();
    expect(virtualContext.mediaSources.map((source) => source.stream)).toEqual([second.stream]);

    await engine.dispose();
  });

  it("restores passthrough when opening the meters disconnected the missing cable", async () => {
    const mic = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(mic.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const engine = new AudioEngine(settings, vi.fn());
    await engine.configure(settings, "cable-device");
    const [monitor, virtual] = FakeAudioContext.instances;
    const original = liveMediaSources(virtual)[0];
    await engine.syncOutputDevices(() => false);
    const unsubscribe = engine.subscribeMicMeters(vi.fn());
    try {
      await waitForMockCalls(original.disconnect, 1);
      expect(liveMediaSources(virtual)).toHaveLength(0);
      await engine.syncOutputDevices(() => true);
      expect(liveMediaSources(virtual)).toHaveLength(1);
      expect(virtual.state).toBe("running");
      expect(liveMediaSources(monitor)).toHaveLength(0);
      expect(getUserMedia).toHaveBeenCalledOnce();
      expect(mic.track.stop).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      await engine.dispose();
    }
  });

  it("rebuilds mic routing when virtual sink readiness changes for the same device", async () => {
    const first = fakeStream();
    const second = fakeStream();
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(first.stream)
      .mockResolvedValueOnce(second.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const engine = new AudioEngine(settings, vi.fn());
    const virtualContext = FakeAudioContext.instances[1];
    virtualContext.setSinkId.mockRejectedValueOnce(new DOMException("temporary failure", "AbortError"));

    await engine.configure(settings, "cable-device");
    await engine.configure(settings, "cable-device");

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(first.track.stop).toHaveBeenCalledTimes(1);
    expect(second.track.stop).not.toHaveBeenCalled();
    expect(virtualContext.mediaSources.map((source) => source.stream)).toEqual([second.stream]);

    await engine.dispose();
  });

  it("reports only an opened virtual output and recovers on a rescan without changing the setting", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const virtual = FakeAudioContext.instances[1];
    const open = deferred<void>();
    virtual.setSinkId.mockReturnValueOnce(open.promise);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const configuring = engine.configure(playbackSettings, "cable");
    await waitForMockCalls(virtual.setSinkId, 1);
    expect(engine.getDeviceStatus().virtualOutput).toEqual({ deviceId: "cable", state: "connecting" });
    open.reject(new DOMException("No output", "AbortError"));
    await configuring;
    expect(engine.getDeviceStatus().virtualOutput?.state).toBe("unavailable");
    await engine.syncOutputDevices(id => id === "cable");
    expect(engine.getDeviceStatus().virtualOutput).toEqual({ deviceId: "cable", state: "selected" });
    virtual.dispatchEvent(new Event("error"));
    expect(engine.getDeviceStatus().virtualOutput?.state).toBe("unavailable");
    virtual.setSinkId.mockRejectedValueOnce(new DOMException("Driver busy", "AbortError"));
    await engine.syncOutputDevices(() => true);
    expect(engine.getDeviceStatus().virtualOutput?.state).toBe("unavailable");
    await engine.syncOutputDevices(() => true);
    expect(virtual.setSinkId.mock.calls.slice(-2)).toEqual([[{ type: "none" }], ["cable"]]);
    expect(engine.getDeviceStatus().virtualOutput?.state).toBe("selected");
    await engine.configure(playbackSettings, "");
    expect(engine.getDeviceStatus().virtualOutput).toBeNull();
    await engine.dispose();
  });

  it("keeps VB-CABLE unavailable when another app blocks playback after Windows accepts the selection", async () => {
    vi.useFakeTimers();
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const virtual = FakeAudioContext.instances[1];
    virtual.currentTime = 1;
    let played = 0.98;
    Object.assign(virtual, { getOutputTimestamp: () => ({ contextTime: played }) });
    try {
      const opening = engine.configure(playbackSettings, "cable");
      await vi.advanceTimersByTimeAsync(40);
      expect(engine.getDeviceStatus().virtualOutput?.state).toBe("connecting");
      // Chromium can resolve both setSinkId and resume before it emits this error.
      virtual.dispatchEvent(new Event("error"));
      await vi.advanceTimersByTimeAsync(40);
      await opening;
      expect(engine.getDeviceStatus().virtualOutput?.state).toBe("unavailable");

      // A stuck resume must also finish without waiting forever for the device.
      virtual.resume.mockReturnValueOnce(new Promise(() => {}));
      const stalled = engine.syncOutputDevices(() => true);
      await vi.advanceTimersByTimeAsync(2000);
      await stalled;
      expect(engine.getDeviceStatus().virtualOutput?.state).toBe("unavailable");

      const recovery = engine.syncOutputDevices(() => true);
      await vi.advanceTimersByTimeAsync(40);
      expect(engine.getDeviceStatus().virtualOutput?.state).toBe("unavailable");
      played = 1.05;
      await vi.advanceTimersByTimeAsync(40);
      await recovery;
      expect(engine.getDeviceStatus().virtualOutput?.state).toBe("selected");
      expect(virtual.state).toBe("suspended");
    } finally {
      vi.useRealTimers();
      await engine.dispose();
    }
  });

  it("routes the microphone to the virtual sink even when soundboard virtual output starts disabled", async () => {
    const captured = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const micSettings = makeAudioSettings({
      soundboardToVirtualMic: false,
      monitorMicToHeadphones: false
    });
    const engine = new AudioEngine(micSettings, vi.fn());

    await engine.configure(micSettings, "cable-device");

    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(virtualContext.mediaSources.map((source) => source.stream)).toEqual([captured.stream]);
    const micGain = virtualContext.mediaSources[0].connect.mock.calls[0][0];
    expect(virtualContext.gains).toContain(micGain);
    expect(virtualContext.gains.find((gain) => gain === micGain)?.connections).toContain(virtualContext.destination);
    expect(monitorContext.mediaSources).toHaveLength(0);

    await engine.dispose();
  });

  it("captures and monitors a microphone without routing it to a ready virtual sink", async () => {
    const captured = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const monitorOnly = makeAudioSettings({
      micPassthrough: false,
      monitorMicToHeadphones: true
    });
    const engine = new AudioEngine(monitorOnly, vi.fn());

    await engine.configure(monitorOnly, "cable-device");

    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(monitorContext.mediaSources.map((source) => source.stream)).toEqual([captured.stream]);
    const micGain = monitorContext.mediaSources[0].connect.mock.calls[0][0];
    expect(monitorContext.gains.find((gain) => gain === micGain)?.connections).toContain(monitorContext.destination);
    expect(virtualContext.mediaSources).toHaveLength(0);

    await engine.dispose();
  });

  it("keeps the active virtual microphone route while soundboard virtual output is toggled", async () => {
    const captured = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const enabled = makeAudioSettings({ soundboardToVirtualMic: true });
    const disabled = { ...enabled, soundboardToVirtualMic: false };
    const engine = new AudioEngine(enabled, vi.fn());

    await engine.configure(enabled, "cable-device");
    const virtualContext = FakeAudioContext.instances[1];
    const virtualMicSource = virtualContext.mediaSources[0];

    await engine.configure(disabled, "cable-device");
    await engine.configure({ ...disabled, monitorToHeadphones: true }, "cable-device");
    await engine.configure(enabled, "cable-device");

    // Fake disconnects are recorded but deliberately leave their source arrays intact.
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(virtualContext.mediaSources).toEqual([virtualMicSource]);
    expect(virtualMicSource.disconnect).not.toHaveBeenCalled();
    expect(captured.track.stop).not.toHaveBeenCalled();

    await engine.dispose();
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true]
  ])("monitors the microphone independently of soundboard monitoring (%s) and virtual output (%s)", async (monitorToHeadphones, soundboardToVirtualMic) => {
    const captured = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const micSettings = makeAudioSettings({
      monitorToHeadphones,
      monitorMicToHeadphones: true,
      soundboardToVirtualMic
    });
    const engine = new AudioEngine(micSettings, vi.fn());

    await engine.configure(micSettings, "cable-device");

    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    expect(monitorContext.mediaSources.map((source) => source.stream)).toEqual([captured.stream]);
    expect(virtualContext.mediaSources.map((source) => source.stream)).toEqual([captured.stream]);

    await engine.dispose();
  });

  it("does not route a microphone to headphones when its virtual sink is unavailable and mic monitoring is off", async () => {
    const captured = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const micSettings = makeAudioSettings({
      monitorToHeadphones: true,
      monitorMicToHeadphones: false
    });
    const engine = new AudioEngine(micSettings, vi.fn());
    const virtualContext = FakeAudioContext.instances[1];
    virtualContext.setSinkId.mockRejectedValueOnce(new DOMException("cable unavailable", "NotFoundError"));

    await engine.configure(micSettings, "cable-device");

    const monitorContext = FakeAudioContext.instances[0];
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(virtualContext.mediaSources).toHaveLength(0);
    expect(monitorContext.mediaSources).toHaveLength(0);

    await engine.dispose();
  });

  it("keeps capture for monitor-only routing, then stops it when every microphone route is disabled", async () => {
    const first = fakeStream();
    const second = fakeStream();
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(first.stream)
      .mockResolvedValueOnce(second.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const enabled = makeAudioSettings({ monitorMicToHeadphones: true });
    const engine = new AudioEngine(enabled, vi.fn());

    await engine.configure(enabled, "cable-device");
    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    const firstMonitorSource = monitorContext.mediaSources[0];
    const firstVirtualSource = virtualContext.mediaSources[0];

    await engine.configure({ ...enabled, micPassthrough: false }, "cable-device");

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(first.track.stop).toHaveBeenCalledOnce();
    expect(firstMonitorSource.disconnect).toHaveBeenCalledOnce();
    expect(firstVirtualSource.disconnect).toHaveBeenCalledOnce();
    expect(monitorContext.mediaSources.at(-1)?.stream).toBe(second.stream);
    expect(virtualContext.mediaSources).toHaveLength(1);
    expect(second.track.stop).not.toHaveBeenCalled();

    await engine.configure({ ...enabled, micPassthrough: false, monitorMicToHeadphones: false }, "cable-device");

    expect(second.track.stop).toHaveBeenCalledOnce();
    expect(monitorContext.mediaSources.at(-1)?.disconnect).toHaveBeenCalledOnce();

    await engine.dispose();
  });

  it("stops a pending monitor-only capture when mic monitoring is disabled", async () => {
    const pendingCapture = deferred<MediaStream>();
    const captured = fakeStream();
    const getUserMedia = vi.fn().mockReturnValue(pendingCapture.promise);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const monitorOnly = makeAudioSettings({ micPassthrough: false, monitorMicToHeadphones: true });
    const engine = new AudioEngine(monitorOnly, vi.fn());

    const opening = engine.configure(monitorOnly, "cable-device");
    await waitForMockCalls(getUserMedia, 1);
    await engine.configure({ ...monitorOnly, monitorMicToHeadphones: false }, "cable-device");
    pendingCapture.resolve(captured.stream);
    await opening;

    expect(captured.track.stop).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[0].mediaSources).toHaveLength(0);
    expect(FakeAudioContext.instances[1].mediaSources).toHaveLength(0);

    await engine.dispose();
  });

  it("applies the latest disabled mic-monitor route across overlapping configure calls", async () => {
    const getUserMedia = vi.fn(async () => fakeStream().stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const initial = makeAudioSettings({ micPassthrough: true, monitorMicToHeadphones: true });
    const engine = new AudioEngine(initial, vi.fn());
    await engine.configure(initial, "cable-device");
    const staleSinkSwitch = deferred<void>();
    const monitorContext = FakeAudioContext.instances[0];
    monitorContext.setSinkId.mockReturnValueOnce(staleSinkSwitch.promise).mockResolvedValue(undefined);

    const stale = engine.configure({ ...initial, monitorMicToHeadphones: false }, "cable-device");
    const latest = engine.configure({ ...initial, monitorMicToHeadphones: false, micMonitorVolume: 0.5 }, "cable-device");
    await latest;
    staleSinkSwitch.resolve();
    await stale;

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(liveMediaSources(monitorContext)).toHaveLength(0);

    await engine.dispose();
  });

  it("applies the latest enabled mic-monitor route across overlapping configure calls", async () => {
    const getUserMedia = vi.fn(async () => fakeStream().stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const initial = makeAudioSettings({ micPassthrough: true, monitorMicToHeadphones: false });
    const engine = new AudioEngine(initial, vi.fn());
    await engine.configure(initial, "cable-device");
    const staleSinkSwitch = deferred<void>();
    const monitorContext = FakeAudioContext.instances[0];
    monitorContext.setSinkId.mockReturnValueOnce(staleSinkSwitch.promise).mockResolvedValue(undefined);

    const stale = engine.configure({ ...initial, monitorMicToHeadphones: true }, "cable-device");
    const latest = engine.configure({ ...initial, monitorMicToHeadphones: true, micMonitorVolume: 0.5 }, "cable-device");
    await latest;
    staleSinkSwitch.resolve();
    await stale;

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(liveMediaSources(monitorContext)).toHaveLength(1);

    await engine.dispose();
  });

  it("applies the latest disabled virtual-mic route across overlapping configure calls", async () => {
    const getUserMedia = vi.fn(async () => fakeStream().stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const initial = makeAudioSettings({ micPassthrough: true, monitorMicToHeadphones: true });
    const engine = new AudioEngine(initial, vi.fn());
    await engine.configure(initial, "cable-device");
    const staleSinkSwitch = deferred<void>();
    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    monitorContext.setSinkId.mockReturnValueOnce(staleSinkSwitch.promise).mockResolvedValue(undefined);

    const stale = engine.configure({ ...initial, micPassthrough: false }, "cable-device");
    const latest = engine.configure({ ...initial, micPassthrough: false, micVirtualVolume: 0.5 }, "cable-device");
    await latest;
    staleSinkSwitch.resolve();
    await stale;

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(liveMediaSources(virtualContext)).toHaveLength(0);

    await engine.dispose();
  });

  it("applies the latest enabled virtual-mic route across overlapping configure calls", async () => {
    const getUserMedia = vi.fn(async () => fakeStream().stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const initial = makeAudioSettings({ micPassthrough: false, monitorMicToHeadphones: true });
    const engine = new AudioEngine(initial, vi.fn());
    await engine.configure(initial, "cable-device");
    const staleSinkSwitch = deferred<void>();
    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    monitorContext.setSinkId.mockReturnValueOnce(staleSinkSwitch.promise).mockResolvedValue(undefined);

    const stale = engine.configure({ ...initial, micPassthrough: true }, "cable-device");
    const latest = engine.configure({ ...initial, micPassthrough: true, micVirtualVolume: 0.5 }, "cable-device");
    await latest;
    staleSinkSwitch.resolve();
    await stale;

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(liveMediaSources(virtualContext)).toHaveLength(1);

    await engine.dispose();
  });

  it("retries failed monitor-only capture when reconfigured with unchanged settings", async () => {
    const captured = fakeStream();
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(new DOMException("microphone unavailable", "NotFoundError"))
      .mockResolvedValueOnce(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const monitorOnly = makeAudioSettings({ micPassthrough: false, monitorMicToHeadphones: true, microphoneDeviceId: "" });
    const engine = new AudioEngine(monitorOnly, vi.fn());

    await engine.configure(monitorOnly, "cable-device");
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[0].mediaSources).toHaveLength(0);

    await engine.configure(monitorOnly, "cable-device");

    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(monitorContext.mediaSources.map((source) => source.stream)).toEqual([captured.stream]);
    expect(virtualContext.mediaSources).toHaveLength(0);

    await engine.dispose();
  });

  it("reports fallback and routes the system default when the selected microphone cannot be opened", async () => {
    const fallback = fakeStream({ deviceId: "default-device" });
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(new DOMException("selected microphone unavailable", "NotFoundError"))
      .mockResolvedValueOnce(fallback.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({ microphoneDeviceId: "preferred-device" });
    const deviceStatus = vi.fn();
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), deviceStatus);

    await engine.configure(selectedSettings, "cable-device");

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenNthCalledWith(1, {
      audio: expect.objectContaining({ deviceId: { exact: "preferred-device" } })
    });
    expect(getUserMedia).toHaveBeenNthCalledWith(2, {
      audio: expect.not.objectContaining({ deviceId: expect.anything() })
    });
    expect(deviceStatus.mock.lastCall?.[0].microphone).toEqual({
      state: "fallback",
      requestedDeviceId: "preferred-device",
      activeDeviceId: "default-device"
    });
    expect(FakeAudioContext.instances[1].mediaSources.at(-1)?.stream).toBe(fallback.stream);

    await engine.dispose();
  });

  it("reports microphone permission denial to devices and the recorder, then recovers", async () => {
    const getUserMedia = vi.fn().mockRejectedValue(new DOMException("Permission denied", "NotAllowedError"));
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const settings = makeAudioSettings({ monitorMicToHeadphones: true });
    const engine = new AudioEngine(settings, vi.fn());

    await engine.configure(settings, "");
    expect(engine.getDeviceStatus().microphone).toMatchObject({ state: "unavailable", permissionDenied: true });
    await expect(engine.acquireProcessedMic()).rejects.toMatchObject({ name: "NotAllowedError" });
    getUserMedia.mockResolvedValue(fakeStream().stream);
    await engine.retryPreferredDevices();
    expect(engine.getDeviceStatus().microphone).toMatchObject({ state: "selected" });
    expect(engine.getDeviceStatus().microphone.permissionDenied).toBeUndefined();
    await engine.dispose();
  });

  it("keeps the fallback microphone when the preferred device is still unavailable", async () => {
    const fallback = fakeStream({ deviceId: "default-device" });
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(new DOMException("selected microphone unavailable", "NotFoundError"))
      .mockResolvedValueOnce(fallback.stream)
      .mockRejectedValueOnce(new DOMException("selected microphone still unavailable", "NotFoundError"));
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({ microphoneDeviceId: "preferred-device" });
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), vi.fn());

    await engine.configure(selectedSettings, "cable-device");
    const fallbackSource = FakeAudioContext.instances[1].mediaSources.at(-1)!;
    await engine.retryPreferredDevices();

    expect(getUserMedia).toHaveBeenCalledTimes(3);
    expect(getUserMedia).toHaveBeenNthCalledWith(3, {
      audio: expect.objectContaining({ deviceId: { exact: "preferred-device" } })
    });
    expect(fallback.track.stop).not.toHaveBeenCalled();
    expect(fallbackSource.disconnect).not.toHaveBeenCalled();
    expect(engine.getDeviceStatus().microphone).toEqual({
      state: "fallback",
      requestedDeviceId: "preferred-device",
      activeDeviceId: "default-device"
    });

    await engine.dispose();
  });

  it("stops the cable's own return before routing fallback audio and recovers when the mic returns", async () => {
    const loop = fakeStream({ deviceId: "default" });
    Object.assign(loop.track, { label: "Default - Chat (VB-Audio Virtual Cable)" });
    const mic = fakeStream({ deviceId: settings.microphoneDeviceId });
    const getUserMedia = vi.fn().mockRejectedValueOnce(new DOMException("gone", "NotFoundError"))
      .mockResolvedValueOnce(loop.stream).mockResolvedValueOnce(mic.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const engine = new AudioEngine(settings, vi.fn());
    await engine.configure(settings, "cable");
    expect(loop.track.stop).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[1].mediaSources).toHaveLength(0);
    expect(engine.getDeviceStatus()).toMatchObject({
      microphone: { state: "unavailable", cableLoopback: true }, virtualOutput: { state: "selected" }
    });
    await engine.retryPreferredDevices();
    expect(engine.getDeviceStatus().microphone).toMatchObject({ state: "selected", activeDeviceId: settings.microphoneDeviceId });
    expect(engine.getDeviceStatus().microphone.cableLoopback).toBeUndefined();
    expect(liveMediaSources(FakeAudioContext.instances[1])[0]?.stream).toBe(mic.stream);
    await engine.dispose();
  });

  it("stops an open cable return when switching from a saved output to managed VB-CABLE on the same device", async () => {
    const manual = makeAudioSettings({ virtualOutputMode: "manual", virtualBackend: "manual", microphoneDeviceId: "" });
    const getUserMedia = vi.fn(async () => {
      const { stream, track } = fakeStream();
      Object.assign(track, { label: "CABLE Output (VB-Audio Virtual Cable)" });
      return stream;
    });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const engine = new AudioEngine(manual, vi.fn());
    await engine.configure(manual, "cable");
    const virtual = FakeAudioContext.instances[1];
    expect(liveMediaSources(virtual)).toHaveLength(1);

    await engine.configure(makeAudioSettings({ microphoneDeviceId: "" }), "cable");
    expect(liveMediaSources(virtual)).toHaveLength(0);
    expect(engine.getDeviceStatus().microphone.cableLoopback).toBe(true);
    await engine.dispose();
  });

  it("rechecks System default when Windows changes it, blocking only the paired adapter", async () => {
    const independent = fakeStream();
    const loop = fakeStream();
    Object.assign(independent.track, { label: "CABLE Output (VB-Audio Virtual Cable)" });
    Object.assign(loop.track, { label: "CABLE-B Output (VB-Audio Cable B)" });
    const getUserMedia = vi.fn().mockResolvedValueOnce(independent.stream).mockResolvedValueOnce(loop.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const dynamic = makeAudioSettings({ microphoneDeviceId: "" });
    const engine = new AudioEngine(dynamic, vi.fn());
    await engine.configure(dynamic, "cable-b", "CABLE-B Output");
    const virtual = FakeAudioContext.instances[1];
    expect(liveMediaSources(virtual)[0]?.stream).toBe(independent.stream);
    await engine.retryPreferredDevices({ defaultMicChanged: true });
    expect(liveMediaSources(virtual)).toHaveLength(0);
    expect(loop.track.stop).toHaveBeenCalledOnce();
    expect(engine.getDeviceStatus().microphone.cableLoopback).toBe(true);
    await engine.dispose();
  });

  it("retries the selected microphone from fallback and replaces the fallback route", async () => {
    const fallback = fakeStream({ deviceId: "default-device" });
    const selected = fakeStream({ deviceId: "preferred-device" });
    const selectedOpen = deferred<MediaStream>();
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(new DOMException("selected microphone unavailable", "NotFoundError"))
      .mockResolvedValueOnce(fallback.stream)
      .mockReturnValueOnce(selectedOpen.promise);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({ microphoneDeviceId: "preferred-device" });
    const deviceStatus = vi.fn();
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), deviceStatus);

    await engine.configure(selectedSettings, "cable-device");
    const fallbackSource = FakeAudioContext.instances[1].mediaSources.at(-1)!;

    const retry = engine.retryPreferredDevices();
    await waitForMockCalls(getUserMedia, 3);

    expect(getUserMedia).toHaveBeenCalledTimes(3);
    expect(getUserMedia).toHaveBeenNthCalledWith(3, {
      audio: expect.objectContaining({ deviceId: { exact: "preferred-device" } })
    });
    expect(fallback.track.stop).not.toHaveBeenCalled();
    expect(fallbackSource.disconnect).not.toHaveBeenCalled();

    selectedOpen.resolve(selected.stream);
    await retry;

    expect(fallback.track.stop).toHaveBeenCalledOnce();
    expect(fallbackSource.disconnect).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[1].mediaSources.at(-1)?.stream).toBe(selected.stream);
    expect(engine.getDeviceStatus().microphone).toEqual({
      state: "selected",
      requestedDeviceId: "preferred-device",
      activeDeviceId: "preferred-device"
    });
    expect(deviceStatus.mock.lastCall?.[0].microphone).toEqual({
      state: "selected",
      requestedDeviceId: "preferred-device",
      activeDeviceId: "preferred-device"
    });

    await engine.dispose();
  });

  it("reapplies the current echo cancellation setting to a recovered microphone", async () => {
    const fallback = fakeStream({ deviceId: "default-device", echoCancellation: false });
    const recovered = fakeStream({ deviceId: "preferred-device", echoCancellation: false });
    const recoveredOpen = deferred<MediaStream>();
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(new DOMException("selected microphone unavailable", "NotFoundError"))
      .mockResolvedValueOnce(fallback.stream)
      .mockReturnValueOnce(recoveredOpen.promise);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({
      microphoneDeviceId: "preferred-device",
      echoCancellationEnabled: false
    });
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), vi.fn());

    await engine.configure(selectedSettings, "cable-device");
    const retry = engine.retryPreferredDevices();
    await waitForMockCalls(getUserMedia, 3);

    await engine.configure({ ...selectedSettings, echoCancellationEnabled: true }, "cable-device");
    expect(fallback.track.applyConstraints).toHaveBeenCalledWith(expect.objectContaining({ echoCancellation: true }));

    recoveredOpen.resolve(recovered.stream);
    await retry;

    expect(recovered.track.applyConstraints).toHaveBeenCalledWith(expect.objectContaining({ echoCancellation: true }));
    expect(recovered.track.getSettings().echoCancellation).toBe(true);
    expect(FakeAudioContext.instances[1].mediaSources.at(-1)?.stream).toBe(recovered.stream);
    expect(engine.getDeviceStatus().microphone).toEqual({
      state: "selected",
      requestedDeviceId: "preferred-device",
      activeDeviceId: "preferred-device"
    });

    await engine.dispose();
  });

  it("reopens fully when the recovered microphone rejects the current constraints", async () => {
    const fallback = fakeStream({ deviceId: "default-device", echoCancellation: false });
    const recovered = fakeStream({ deviceId: "preferred-device", echoCancellation: false });
    const reopened = fakeStream({ deviceId: "preferred-device", echoCancellation: true });
    const recoveredOpen = deferred<MediaStream>();
    recovered.track.applyConstraints.mockRejectedValueOnce(new DOMException("constraint unavailable", "OverconstrainedError"));
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(new DOMException("selected microphone unavailable", "NotFoundError"))
      .mockResolvedValueOnce(fallback.stream)
      .mockReturnValueOnce(recoveredOpen.promise)
      .mockResolvedValueOnce(reopened.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({
      microphoneDeviceId: "preferred-device",
      echoCancellationEnabled: false
    });
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), vi.fn());

    await engine.configure(selectedSettings, "cable-device");
    const retry = engine.retryPreferredDevices();
    await waitForMockCalls(getUserMedia, 3);
    await engine.configure({ ...selectedSettings, echoCancellationEnabled: true }, "cable-device");

    recoveredOpen.resolve(recovered.stream);
    await retry;

    expect(getUserMedia).toHaveBeenCalledTimes(4);
    expect(getUserMedia).toHaveBeenNthCalledWith(4, {
      audio: expect.objectContaining({
        deviceId: { exact: "preferred-device" },
        echoCancellation: true
      })
    });
    expect(recovered.track.stop).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[1].mediaSources.at(-1)?.stream).toBe(reopened.stream);
    expect(engine.getDeviceStatus().microphone).toEqual({
      state: "selected",
      requestedDeviceId: "preferred-device",
      activeDeviceId: "preferred-device"
    });

    await engine.dispose();
  });

  it("reopens the microphone when the active track ends", async () => {
    const selected = fakeStream({ deviceId: "preferred-device" });
    const fallback = fakeStream({ deviceId: "default-device" });
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(selected.stream)
      .mockRejectedValueOnce(new DOMException("selected microphone unavailable", "NotFoundError"))
      .mockResolvedValueOnce(fallback.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({ microphoneDeviceId: "preferred-device" });
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), vi.fn());

    await engine.configure(selectedSettings, "cable-device");
    selected.endTrack();
    await waitForMockCalls(getUserMedia, 3);
    await Promise.resolve();

    expect(selected.track.stop).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[1].mediaSources.at(-1)?.stream).toBe(fallback.stream);
    expect(engine.getDeviceStatus().microphone).toEqual({
      state: "fallback",
      requestedDeviceId: "preferred-device",
      activeDeviceId: "default-device"
    });

    await engine.dispose();
  });

  it("ignores ended events from stale microphone tracks", async () => {
    const first = fakeStream({ deviceId: "first-device" });
    const second = fakeStream({ deviceId: "second-device" });
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(first.stream)
      .mockResolvedValueOnce(second.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const firstSettings = makeAudioSettings({ microphoneDeviceId: "first-device" });
    const secondSettings = makeAudioSettings({ microphoneDeviceId: "second-device" });
    const engine = new AudioEngine(firstSettings, vi.fn(), vi.fn(), vi.fn());

    await engine.configure(firstSettings, "cable-device");
    await engine.configure(secondSettings, "cable-device");
    first.endTrack();
    await Promise.resolve();

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(first.track.stop).toHaveBeenCalledOnce();
    expect(second.track.stop).not.toHaveBeenCalled();
    expect(FakeAudioContext.instances[1].mediaSources.at(-1)?.stream).toBe(second.stream);

    await engine.dispose();
  });

  it("does not retry the selected microphone while it is already active", async () => {
    const selected = fakeStream({ deviceId: "preferred-device" });
    const getUserMedia = vi.fn().mockResolvedValue(selected.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const selectedSettings = makeAudioSettings({ microphoneDeviceId: "preferred-device" });
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), vi.fn());

    await engine.configure(selectedSettings, "cable-device");
    await engine.retryPreferredDevices();

    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(selected.track.stop).not.toHaveBeenCalled();
    expect(engine.getDeviceStatus().microphone).toEqual({
      state: "selected",
      requestedDeviceId: "preferred-device",
      activeDeviceId: "preferred-device"
    });

    await engine.dispose();
  });

  it("reports unavailable when both microphone opens fail and retries them", async () => {
    const getUserMedia = vi.fn().mockRejectedValue(new DOMException("microphone unavailable", "NotFoundError"));
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({ microphoneDeviceId: "preferred-device" });
    const deviceStatus = vi.fn();
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), deviceStatus);

    await engine.configure(selectedSettings, "cable-device");

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(engine.getDeviceStatus().microphone).toEqual({
      state: "unavailable",
      requestedDeviceId: "preferred-device",
      activeDeviceId: ""
    });

    await engine.retryPreferredDevices();

    expect(getUserMedia).toHaveBeenCalledTimes(4);
    expect(deviceStatus.mock.lastCall?.[0].microphone).toEqual({
      state: "unavailable",
      requestedDeviceId: "preferred-device",
      activeDeviceId: ""
    });

    await engine.dispose();
  });

  it("never monitors through the other VB-CABLE output, including after headphones disconnect", async () => {
    const conflict = { deviceId: "other", isDefault: true };
    const current = { ...settings, micPassthrough: false, cableConflict: conflict };
    const engine = new AudioEngine(current, vi.fn());
    const [monitor, cable] = FakeAudioContext.instances;
    // Constructing on the default output can lock the cable before configure().
    expect([monitor.sinkId, cable.sinkId]).toEqual([{ type: "none" }, { type: "none" }]);
    await engine.configure(current, "regular");
    expect(monitor.sinkId).toEqual({ type: "none" });
    expect(cable.sinkId).toBe("regular");
    expect(engine.getDeviceStatus().monitor).toMatchObject({ state: "unavailable", cableConflict: true });

    const headphones = { ...current, monitorDeviceId: "usb" };
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    monitor.setSinkId.mockRejectedValueOnce(new DOMException("Disconnected", "NotFoundError"));
    await engine.configure(headphones, "regular");
    expect(monitor.sinkId).toEqual({ type: "none" });
    expect(engine.getDeviceStatus().monitor.requestedDeviceId).toBe("usb");
    await engine.configure(headphones, "regular");
    expect(monitor.sinkId).toBe("usb");
    await engine.retryPreferredDevices({ recheckMonitor: true });
    expect(monitor.sinkId).toEqual({ type: "none" });
    expect(monitor.setSinkId).not.toHaveBeenCalledWith("");
    await engine.retryPreferredDevices();
    expect(monitor.sinkId).toBe("usb");

    const explicit = { ...current, monitorDeviceId: "other", cableConflict: { ...conflict, isDefault: false } };
    await engine.configure(explicit, "regular");
    expect(monitor.sinkId).toEqual({ type: "none" });
    await engine.configure({ ...current, cableConflict: undefined }, "regular");
    expect(monitor.sinkId).toBe("");
    expect(engine.getDeviceStatus().monitor.state).toBe("selected");
    await engine.dispose();
  });

  it("reports monitor fallback when the selected output fails and the system default succeeds", async () => {
    const captured = fakeStream({ deviceId: "device-1" });
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({ monitorDeviceId: "preferred-output" });
    const deviceStatus = vi.fn();
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), deviceStatus);
    const monitorContext = FakeAudioContext.instances[0];
    monitorContext.setSinkId.mockRejectedValueOnce(new DOMException("output unavailable", "NotFoundError"));

    await engine.configure(selectedSettings, "cable-device");

    expect(monitorContext.setSinkId).toHaveBeenCalledTimes(2);
    expect(monitorContext.setSinkId).toHaveBeenNthCalledWith(1, "preferred-output");
    expect(monitorContext.setSinkId).toHaveBeenNthCalledWith(2, "");
    expect(engine.getDeviceStatus().monitor).toEqual({
      state: "fallback",
      requestedDeviceId: "preferred-output",
      activeDeviceId: ""
    });

    await engine.dispose();
  });

  it("retries the selected monitor output from fallback", async () => {
    const captured = fakeStream({ deviceId: "device-1" });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(captured.stream) } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({ monitorDeviceId: "preferred-output" });
    const deviceStatus = vi.fn();
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), deviceStatus);
    const monitorContext = FakeAudioContext.instances[0];
    monitorContext.setSinkId.mockRejectedValueOnce(new DOMException("output unavailable", "NotFoundError"));

    await engine.configure(selectedSettings, "cable-device");
    monitorContext.setSinkId.mockClear();
    await engine.retryPreferredDevices();

    expect(monitorContext.setSinkId).toHaveBeenCalledOnce();
    expect(monitorContext.setSinkId).toHaveBeenCalledWith("preferred-output");
    expect(engine.getDeviceStatus().monitor).toEqual({
      state: "selected",
      requestedDeviceId: "preferred-output",
      activeDeviceId: "preferred-output"
    });
    expect(deviceStatus.mock.lastCall?.[0].monitor).toEqual({
      state: "selected",
      requestedDeviceId: "preferred-output",
      activeDeviceId: "preferred-output"
    });

    await engine.dispose();
  });

  it("does not cancel a settings update while retrying the monitor", async () => {
    const captured = fakeStream({ deviceId: "device-1" });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(captured.stream) } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({ monitorDeviceId: "preferred-output" });
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), vi.fn());
    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    monitorContext.setSinkId.mockRejectedValueOnce(new DOMException("output unavailable", "NotFoundError"));

    await engine.configure(selectedSettings, "cable-device");
    const retrySink = deferred<void>();
    monitorContext.setSinkId.mockImplementationOnce(async (sinkId: string) => {
      await retrySink.promise;
      monitorContext.sinkId = sinkId;
    });

    const retry = engine.retryPreferredDevices();
    await waitForMockCalls(monitorContext.setSinkId, 3);
    await engine.configure({
      ...selectedSettings,
      micPassthrough: false,
      monitorMicToHeadphones: false
    }, "cable-device");
    retrySink.resolve();
    await retry;

    expect(captured.track.stop).toHaveBeenCalledOnce();
    expect(monitorContext.mediaSources).toHaveLength(0);
    expect(virtualContext.mediaSources).toHaveLength(1);
    expect(virtualContext.mediaSources[0].disconnect).toHaveBeenCalledOnce();
    expect(engine.getDeviceStatus().microphone).toEqual({
      state: "closed",
      requestedDeviceId: "device-1",
      activeDeviceId: ""
    });

    await engine.dispose();
  });

  it("falls back from a selected monitor that has gone without trying it again", async () => {
    const captured = fakeStream({ deviceId: "device-1" });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(captured.stream) } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({ monitorDeviceId: "preferred-output" });
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), vi.fn());
    const monitorContext = FakeAudioContext.instances[0];

    await engine.configure(selectedSettings, "cable-device");
    monitorContext.setSinkId.mockClear();
    await engine.retryPreferredDevices();
    expect(monitorContext.setSinkId).not.toHaveBeenCalled();

    await engine.retryPreferredDevices({ recheckMonitor: true });

    expect(monitorContext.setSinkId).toHaveBeenCalledExactlyOnceWith("");
    expect(engine.getDeviceStatus().monitor).toEqual({
      state: "fallback",
      requestedDeviceId: "preferred-output",
      activeDeviceId: ""
    });

    await engine.dispose();
  });

  it.each(["loss", "return"])("keeps the latest cable when a switch on cable %s finishes late", async (event) => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.configure(playbackSettings, "cable-1");
    const [, virtual] = FakeAudioContext.instances;
    if (event === "return") await engine.syncOutputDevices(() => false);
    const delayedSwitch = deferred<void>();
    virtual.setSinkId.mockImplementationOnce(async (sinkId) => {
      await delayedSwitch.promise;
      virtual.sinkId = sinkId;
    });
    const retry = engine.syncOutputDevices(() => event === "return");
    await engine.configure(playbackSettings, "cable-2");
    delayedSwitch.resolve();
    await retry;
    expect(virtual.sinkId).toBe("cable-2");
    await engine.dispose();
  });

  it("does not fall back from newly selected headphones when the previous pair disappears", async () => {
    const initial = { ...playbackSettings, monitorDeviceId: "old-output" };
    const engine = new AudioEngine(initial, vi.fn());
    await engine.configure(initial, "");
    const switching = engine.configure({ ...initial, monitorDeviceId: "new-output" }, "");
    // The scan still sees the old pair in device status until the switch completes.
    await Promise.all([switching, engine.retryPreferredDevices({ recheckMonitor: true })]);
    expect(FakeAudioContext.instances[0].sinkId).toBe("new-output");
    expect(engine.getDeviceStatus().monitor.state).toBe("selected");
    await engine.dispose();
  });

  it("restores the latest monitor sink when a retry is superseded", async () => {
    const captured = fakeStream({ deviceId: "device-1" });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(captured.stream) } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({ monitorDeviceId: "preferred-output" });
    const latestSettings = makeAudioSettings({ monitorDeviceId: "new-output" });
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), vi.fn());
    const monitorContext = FakeAudioContext.instances[0];
    monitorContext.setSinkId.mockRejectedValueOnce(new DOMException("output unavailable", "NotFoundError"));

    await engine.configure(selectedSettings, "cable-device");
    monitorContext.setSinkId.mockClear();
    const delayedRetry = deferred<void>();
    monitorContext.setSinkId.mockImplementationOnce(async (sinkId: string) => {
      await delayedRetry.promise;
      monitorContext.sinkId = sinkId;
    });

    const retry = engine.retryPreferredDevices();
    await waitForMockCalls(monitorContext.setSinkId, 1);
    await engine.configure(latestSettings, "cable-device");
    delayedRetry.resolve();
    await retry;

    expect(monitorContext.setSinkId).toHaveBeenLastCalledWith("new-output");
    expect(monitorContext.sinkId).toBe("new-output");
    expect(engine.getDeviceStatus().monitor).toEqual({
      state: "selected",
      requestedDeviceId: "new-output",
      activeDeviceId: "new-output"
    });

    await engine.dispose();
  });

  it("does not retry selected monitor or microphone devices", async () => {
    const captured = fakeStream({ deviceId: "preferred-device" });
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const selectedSettings = makeAudioSettings({
      microphoneDeviceId: "preferred-device",
      monitorDeviceId: "preferred-output"
    });
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), vi.fn());
    const monitorContext = FakeAudioContext.instances[0];

    await engine.configure(selectedSettings, "cable-device");
    monitorContext.setSinkId.mockClear();
    getUserMedia.mockClear();
    await engine.retryPreferredDevices();

    expect(monitorContext.setSinkId).not.toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(engine.getDeviceStatus()).toMatchObject({
      microphone: { state: "selected" },
      monitor: { state: "selected" }
    });

    await engine.dispose();
  });

  it("reports the monitor unavailable when the selected output and system default both fail", async () => {
    const captured = fakeStream({ deviceId: "device-1" });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(captured.stream) } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const selectedSettings = makeAudioSettings({ monitorDeviceId: "preferred-output" });
    const engine = new AudioEngine(selectedSettings, vi.fn(), vi.fn(), vi.fn());
    const monitorContext = FakeAudioContext.instances[0];
    monitorContext.setSinkId
      .mockRejectedValueOnce(new DOMException("output unavailable", "NotFoundError"))
      .mockRejectedValueOnce(new DOMException("default unavailable", "NotFoundError"));

    await engine.configure(selectedSettings, "cable-device");

    expect(monitorContext.setSinkId).toHaveBeenCalledTimes(2);
    expect(monitorContext.setSinkId).toHaveBeenNthCalledWith(1, "preferred-output");
    expect(monitorContext.setSinkId).toHaveBeenNthCalledWith(2, "");
    expect(engine.getDeviceStatus().monitor).toEqual({
      state: "unavailable",
      requestedDeviceId: "preferred-output",
      activeDeviceId: ""
    });

    await engine.dispose();
  });

  it("ignores stale configure results when cable detection changes during sink switching", async () => {
    const delayedMonitorSwitch = deferred<void>();
    const stream = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(stream.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const engine = new AudioEngine(settings, vi.fn());
    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    monitorContext.setSinkId
      .mockReturnValueOnce(delayedMonitorSwitch.promise)
      .mockResolvedValue(undefined);

    const staleConfigure = engine.configure(settings, "");
    const latestConfigure = engine.configure(settings, "cable-device");

    await latestConfigure;
    delayedMonitorSwitch.resolve();
    await staleConfigure;

    const internals = engine as unknown as { virtualSinkId: string; virtualSinkReady: boolean };
    expect(internals.virtualSinkId).toBe("cable-device");
    expect(internals.virtualSinkReady).toBe(true);
    expect(virtualContext.setSinkId).toHaveBeenLastCalledWith("cable-device");
    expect(monitorContext.gains[0].gain.value).toBe(0);
    expect(virtualContext.gains[0].gain.value).toBe(1);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(stream.track.stop).not.toHaveBeenCalled();

    await engine.dispose();
  });

  it("restores the newest sink when restoration itself is superseded", async () => {
    const initialSettings = makeAudioSettings({
      micPassthrough: false,
      monitorMicToHeadphones: false,
      monitorDeviceId: "A"
    });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn() } });
    const engine = new AudioEngine(initialSettings, vi.fn(), vi.fn(), vi.fn());
    const monitorContext = FakeAudioContext.instances[0];
    await engine.configure(initialSettings, "");

    const sinkSwitches: Array<{ promise: Promise<void>; resolve: (value: void) => void }> = [];
    monitorContext.setSinkId.mockClear();
    monitorContext.setSinkId.mockImplementation(async (sinkId: string) => {
      const switchSink = deferred<void>();
      sinkSwitches.push(switchSink);
      await switchSink.promise;
      monitorContext.sinkId = sinkId;
    });

    const configureB = engine.configure({ ...initialSettings, monitorDeviceId: "B" }, "");
    await waitForMockCalls(monitorContext.setSinkId, 1);
    const configureC = engine.configure({ ...initialSettings, monitorDeviceId: "C" }, "");
    await waitForMockCalls(monitorContext.setSinkId, 2);

    sinkSwitches[0].resolve();
    await waitForMockCalls(monitorContext.setSinkId, 3);
    sinkSwitches[1].resolve();
    await configureC;

    const configureD = engine.configure({ ...initialSettings, monitorDeviceId: "D" }, "");
    await waitForMockCalls(monitorContext.setSinkId, 4);
    sinkSwitches[3].resolve();
    await configureD;

    sinkSwitches[2].resolve();
    await waitForMockCalls(monitorContext.setSinkId, 5);
    sinkSwitches[4].resolve();
    await configureB;

    expect(monitorContext.setSinkId).toHaveBeenLastCalledWith("D");
    expect(monitorContext.sinkId).toBe("D");
    expect(engine.getDeviceStatus().monitor).toEqual({
      state: "selected",
      requestedDeviceId: "D",
      activeDeviceId: "D"
    });

    await engine.dispose();
  });

  it("requests Chromium echo cancellation for live routing", async () => {
    const captured = fakeStream({ echoCancellation: true });
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const engine = new AudioEngine(makeAudioSettings({ echoCancellationEnabled: true }), vi.fn());

    await engine.configure(makeAudioSettings({ echoCancellationEnabled: true }), "cable-device");

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: expect.objectContaining({
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false
      })
    });

    await engine.dispose();
  });

  it("updates echo cancellation in place when the track supports constraints", async () => {
    const captured = fakeStream({ echoCancellation: false });
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const engine = new AudioEngine(makeAudioSettings({ echoCancellationEnabled: false }), vi.fn());
    await engine.configure(makeAudioSettings({ echoCancellationEnabled: false }), "cable-device");

    await engine.configure(makeAudioSettings({ echoCancellationEnabled: true }), "cable-device");
    await engine.configure(makeAudioSettings({ echoCancellationEnabled: true }), "cable-device");

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(captured.track.applyConstraints).toHaveBeenCalledOnce();
    expect(captured.track.applyConstraints).toHaveBeenCalledWith(expect.objectContaining({ echoCancellation: true }));
    expect(captured.track.stop).not.toHaveBeenCalled();

    await engine.dispose();
  });

  it("rebuilds the mic when an echo-cancellation update is superseded", async () => {
    const constraintUpdate = deferred<void>();
    const first = fakeStream({ echoCancellation: false });
    const second = fakeStream({ echoCancellation: false });
    first.track.applyConstraints.mockReturnValueOnce(constraintUpdate.promise);
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(first.stream)
      .mockResolvedValueOnce(second.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const disabled = makeAudioSettings({ echoCancellationEnabled: false });
    const engine = new AudioEngine(disabled, vi.fn());
    await engine.configure(disabled, "cable-device");

    const stale = engine.configure({ ...disabled, echoCancellationEnabled: true }, "cable-device");
    await waitForMockCalls(first.track.applyConstraints, 1);
    const latest = engine.configure(disabled, "cable-device");
    await latest;
    constraintUpdate.resolve();
    await stale;

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(first.track.stop).toHaveBeenCalledOnce();
    expect(liveMediaSources(FakeAudioContext.instances[1]).map((source) => source.stream)).toEqual([second.stream]);

    await engine.dispose();
  });

  it("processes the microphone once and shares that stream with monitor and virtual routes", async () => {
    const captured = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("window", {
      sounddeck: {
        getNoiseSuppressionAssets: vi.fn(async () => ({ wasm: new ArrayBuffer(8), model: new ArrayBuffer(8) }))
      }
    });
    const processedSettings = makeAudioSettings({
      monitorToHeadphones: true,
      monitorMicToHeadphones: true,
      noiseSuppressionEnabled: true
    });
    const processingStatus = vi.fn();
    const engine = new AudioEngine(processedSettings, vi.fn(), processingStatus);

    await engine.configure(processedSettings, "cable-device");
    await Promise.resolve();

    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    const processingContext = FakeAudioContext.instances[2];
    const processedStream = processingContext.mediaDestinations[0].stream;
    expect(processingContext.options).toEqual({ latencyHint: "interactive", sampleRate: 48000 });
    expect(processingContext.mediaSources.map((source) => source.stream)).toEqual([captured.stream]);
    expect(processingContext.workletNodes).toHaveLength(1);
    expect(FakeWorker.instances).toHaveLength(1);
    expect(monitorContext.mediaSources.map((source) => source.stream)).toEqual([processedStream]);
    expect(virtualContext.mediaSources.map((source) => source.stream)).toEqual([processedStream]);

    processingContext.workletNodes[0].port.onmessage?.({ data: { type: "underrun" } } as MessageEvent);
    expect(processingStatus).toHaveBeenLastCalledWith(expect.objectContaining({ noiseSuppression: "unavailable" }));
    processingContext.workletNodes[0].port.onmessage?.({ data: { type: "recovered" } } as MessageEvent);
    expect(processingStatus).toHaveBeenLastCalledWith(expect.objectContaining({ noiseSuppression: "active" }));

    await engine.configure({ ...processedSettings, noiseSuppressionAttenuationDb: 24 }, "cable-device");
    await engine.configure({ ...processedSettings, noiseSuppressionAttenuationDb: 24 }, "cable-device");
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(FakeWorker.instances[0].postMessage).toHaveBeenCalledWith({ type: "attenuation", value: 24 });
    expect(FakeWorker.instances[0].postMessage.mock.calls.filter(([message]) => message.type === "attenuation")).toHaveLength(1);

    await engine.configure({ ...processedSettings, noiseSuppressionModel: "fastenhancer-m" }, "cable-device");
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances).toHaveLength(3);
    expect(processingContext.mediaSources).toHaveLength(1);
    expect(FakeWorker.instances).toHaveLength(2);
    expect(window.sounddeck.getNoiseSuppressionAssets).toHaveBeenLastCalledWith("fastenhancer-m");
    expect(processingStatus).toHaveBeenLastCalledWith(expect.objectContaining({ noiseSuppression: "loading" }));
    FakeWorker.instances[1].onmessage?.({ data: { type: "ready", frameLength: 320 } } as MessageEvent);
    expect(processingStatus).toHaveBeenLastCalledWith(expect.objectContaining({ noiseSuppression: "active", latencyMs: 41.3 }));
    // Late messages from the retired model cannot overwrite the new status.
    FakeWorker.instances[0].onmessage?.({ data: { type: "error", message: "retired" } } as MessageEvent);
    expect(processingStatus).toHaveBeenLastCalledWith(expect.objectContaining({ noiseSuppression: "active" }));
    await engine.configure({ ...processedSettings, noiseSuppressionModel: "fastenhancer-m", noiseSuppressionAttenuationDb: 6 }, "cable-device");
    expect(FakeWorker.instances[1].postMessage.mock.calls.some(([message]) => message.type === "attenuation")).toBe(false);
    expect(FakeWorker.instances).toHaveLength(2);

    await engine.dispose();
  });

  it("routes noise-suppressed monitor-only capture only to headphones", async () => {
    const captured = fakeStream();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(captured.stream) } });
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("window", {
      sounddeck: {
        getNoiseSuppressionAssets: vi.fn(async () => ({ wasm: new ArrayBuffer(8), model: new ArrayBuffer(8) }))
      }
    });
    const monitorOnly = makeAudioSettings({
      micPassthrough: false,
      monitorMicToHeadphones: true,
      noiseSuppressionEnabled: true
    });
    const engine = new AudioEngine(monitorOnly, vi.fn());

    await engine.configure(monitorOnly, "cable-device");
    await Promise.resolve();

    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    const processingContext = FakeAudioContext.instances[2];
    expect(monitorContext.mediaSources.map((source) => source.stream)).toEqual([processingContext.mediaDestinations[0].stream]);
    expect(virtualContext.mediaSources).toHaveLength(0);
    expect(processingContext.mediaSources.map((source) => source.stream)).toEqual([captured.stream]);

    await engine.dispose();
  });

  it("routes raw audio and reports the filters unavailable when the chain context cannot start", async () => {
    class FailingProcessingAudioContext extends FakeAudioContext {
      constructor(options?: AudioContextOptions) {
        super(options);
        if (options?.sampleRate === 48000) this.resume.mockRejectedValue(new DOMException("cannot start", "InvalidStateError"));
      }
    }
    vi.stubGlobal("AudioContext", FailingProcessingAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    vi.stubGlobal("Worker", FakeWorker);
    vi.stubGlobal("window", { sounddeck: { getNoiseSuppressionAssets: vi.fn() } });
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => fakeStream().stream) } });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failedSettings = makeAudioSettings({
      monitorToHeadphones: true,
      monitorMicToHeadphones: true,
      noiseSuppressionEnabled: true
    });
    const processingStatus = vi.fn();
    const engine = new AudioEngine(failedSettings, vi.fn(), processingStatus);

    await engine.configure(failedSettings, "cable-device");

    const monitorContext = FakeAudioContext.instances[0];
    const virtualContext = FakeAudioContext.instances[1];
    const processingContext = FakeAudioContext.instances[2];
    const rawStream = monitorContext.mediaSources[0].stream;
    expect(virtualContext.mediaSources[0].stream).toBe(rawStream);
    expect(processingContext.close).toHaveBeenCalledOnce();
    expect(FakeWorker.instances).toHaveLength(0);
    expect(processingStatus).toHaveBeenLastCalledWith(expect.objectContaining({ noiseSuppression: "unavailable", filterChain: "unavailable" }));

    await engine.dispose();
  });
});

describe("AudioEngine mic filter chain", () => {
  const setCableFilterTimers = vi.fn(async (_active: boolean) => undefined);
  const highPass: MicFilter = { id: "hp", type: "highPass", enabled: true, params: { frequencyHz: 80, slope: 24 } };
  const gain: MicFilter = { id: "trim", type: "gain", enabled: true, params: { gainDb: 6 } };
  const compressor: MicFilter = {
    id: "comp",
    type: "compressor",
    enabled: true,
    params: { thresholdDb: -18, ratio: 3, kneeDb: 6, attackMs: 5, releaseMs: 120, makeupDb: 3 }
  };
  const noiseSlot = { id: "noise-suppression", type: "noiseSuppression" } as const;
  const routed = makeAudioSettings({ monitorMicToHeadphones: true });

  function liveStreams(context: FakeAudioContext) {
    return liveMediaSources(context).map((source) => source.stream);
  }

  beforeEach(() => {
    FakeAudioContext.instances = [];
    FakeWorker.instances = [];
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("OfflineAudioContext", FakeOfflineAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    vi.stubGlobal("Worker", FakeWorker);
    setCableFilterTimers.mockClear();
    vi.stubGlobal("window", {
      sounddeck: { setCableFilterTimers, getNoiseSuppressionAssets: vi.fn(async () => ({ wasm: new ArrayBuffer(8), model: new ArrayBuffer(8) })) }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("releases a live filter's speaker only while it conflicts with VB-CABLE", async () => {
    const mic = fakeStream();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(mic.stream) } });
    const filtered = makeAudioSettings({ micChain: [highPass] });
    const manual = makeAudioSettings({ ...filtered, virtualOutputMode: "manual", virtualBackend: "manual" });
    const engine = new AudioEngine(manual, vi.fn());
    await engine.configure(manual, "saved-output");
    const [, cable, chain] = FakeAudioContext.instances;
    const conflict = { deviceId: "other", isDefault: true };
    expect(setCableFilterTimers).not.toHaveBeenCalled();
    await engine.configure({ ...filtered, cableConflict: conflict }, "regular");
    expect(chain.sinkId).toEqual({ type: "none" });
    expect(setCableFilterTimers).toHaveBeenLastCalledWith(true);
    expect(liveStreams(cable)).toEqual([chain.mediaDestinations[0].stream]);
    await engine.configure({ ...filtered, cableConflict: { ...conflict, isDefault: false } }, "regular");
    expect(chain.sinkId).toBe("");
    expect(setCableFilterTimers).toHaveBeenLastCalledWith(false);
    expect(liveStreams(cable)).toEqual([chain.mediaDestinations[0].stream]);
    await engine.dispose();
  });

  it("keeps minimized cable filters in time only while the microphone is in use", async () => {
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => fakeStream().stream) } });
    const current = { ...makeAudioSettings({ micChain: [highPass] }), cableConflict: { deviceId: "other", isDefault: true } };
    const engine = new AudioEngine(current, vi.fn());
    await engine.configure(current, "regular");
    const [, cable, chain] = FakeAudioContext.instances;
    expect(chain.sinkId).toEqual({ type: "none" });
    expect(setCableFilterTimers).toHaveBeenCalledExactlyOnceWith(true);
    await engine.syncOutputDevices(() => false);
    await engine.syncOutputDevices(id => id === "regular");
    expect(chain.state).toBe("running");
    expect(liveStreams(cable)).toEqual([chain.mediaDestinations[0].stream]);
    await engine.setCableCaptureDemand(false);
    await engine.setCableCaptureDemand(true);
    await engine.dispose();
    expect(setCableFilterTimers.mock.calls).toEqual([[true], [false], [true], [false]]);
  });

  it("keeps a filter running if Windows reverses a speaker change before audio restarts", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn(async () => fakeStream().stream) } });
    const filtered = makeAudioSettings({ micChain: [highPass] });
    const engine = new AudioEngine(filtered, vi.fn());
    await engine.configure(filtered, "regular");
    const [, , chain] = FakeAudioContext.instances;
    // Chromium resolves setSinkId before restoring the previous running state.
    // Another switch in that interval sees a suspended context and leaves it so.
    chain.setSinkId.mockImplementation(async (id) => {
      const wasRunning = chain.state === "running";
      chain.sinkId = id;
      await chain.suspend();
      if (wasRunning) setTimeout(() => { if (chain.sinkId === id) void chain.resume(); }, 5);
    });
    await engine.configure({ ...filtered, cableConflict: { deviceId: "other", isDefault: true } }, "regular");
    const restored = engine.configure(filtered, "regular");
    await vi.advanceTimersByTimeAsync(100);
    await restored;
    expect(chain.sinkId).toBe("");
    expect(chain.state).toBe("running");
    await engine.dispose();
  });

  it("builds the chain on demand, updates it in place, and drops it when the mic closes", async () => {
    const captured = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const processingStatus = vi.fn();
    const off = { ...routed, micChain: [noiseSlot, { ...highPass, enabled: false }] };
    const engine = new AudioEngine(off, vi.fn(), processingStatus);
    await engine.configure(off, "cable-device");
    const [monitor, virtual] = FakeAudioContext.instances;
    expect(FakeAudioContext.instances).toHaveLength(2);
    expect(liveStreams(monitor)).toEqual([captured.stream]);

    await engine.configure({ ...off, micChain: [noiseSlot, highPass] }, "cable-device");
    const chainContext = FakeAudioContext.instances[2];
    const processed = chainContext.mediaDestinations[0].stream;
    expect(chainContext.options).toEqual({ latencyHint: "interactive", sampleRate: 48000 });
    expect(chainContext.mediaSources.map((source) => source.stream)).toEqual([captured.stream]);
    expect(chainContext.biquads.map((filter) => filter.type)).toEqual(["highpass", "highpass"]);
    expect(liveStreams(monitor)).toEqual([processed]);
    expect(liveStreams(virtual)).toEqual([processed]);
    expect(processingStatus).toHaveBeenLastCalledWith(expect.objectContaining({ filterChain: "active", noiseSuppression: "disabled" }));

    await engine.configure({ ...off, micChain: [noiseSlot, { ...highPass, params: { frequencyHz: 120, slope: 12 } }] }, "cable-device");
    expect(chainContext.biquads[0].frequency.setTargetAtTime).toHaveBeenLastCalledWith(120, 0, expect.any(Number));
    expect(chainContext.biquads[1].type).toBe("allpass");

    await engine.configure({ ...off, noiseSuppressionEnabled: true, micChain: [noiseSlot, { ...highPass, enabled: false }] }, "cable-device");
    expect(chainContext.workletNodes.map((node) => node.name)).toEqual(["sounddeck-deep-filter"]);
    expect(FakeWorker.instances).toHaveLength(1);

    // Switching everything off keeps the routes on the chain, so turning a filter back on is gapless.
    await engine.configure(off, "cable-device");
    await vi.waitFor(() => expect(FakeWorker.instances[0].terminate).toHaveBeenCalledOnce());
    expect(chainContext.close).not.toHaveBeenCalled();
    expect(liveStreams(monitor)).toEqual([processed]);
    expect(processingStatus).toHaveBeenLastCalledWith(expect.objectContaining({ filterChain: "disabled", noiseSuppression: "disabled", latencyMs: 0 }));
    expect(getUserMedia).toHaveBeenCalledOnce();

    await engine.configure({ ...off, monitorMicToHeadphones: false, micPassthrough: false }, "cable-device");
    expect(chainContext.close).toHaveBeenCalledOnce();
    expect(captured.track.stop).toHaveBeenCalled();
    await engine.dispose();
  });

  it("crossfades on/off switches in place and reorders behind a short fade", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(fakeStream().stream) } });
    const initial = { ...routed, micChain: [noiseSlot, highPass, gain, compressor] };
    const engine = new AudioEngine(initial, vi.fn());
    await engine.configure(initial, "cable-device");
    const chainContext = FakeAudioContext.instances[2];
    const [input, fade] = chainContext.gains;
    const [first, second] = chainContext.biquads;
    const trim = chainContext.gains.find((node) => Math.abs(node.gain.value - 10 ** (6 / 20)) < 1e-9)!;
    const worklet = chainContext.workletNodes[0];
    // Each filter sits in a slot: slot input → (dry | filter → wet) → slot output.
    const slotInput = (node: unknown) => chainContext.gains.find((candidate) => candidate !== node && candidate.connections.includes(node))!;
    const wetOf = (node: { connections: unknown[] }) => node.connections[0] as FakeGainNode;
    const slotOutput = (node: { connections: unknown[] }) => wetOf(node).connections[0] as FakeGainNode;
    expect(worklet.options?.processorOptions).toEqual({ params: compressor.params });
    expect(slotOutput(second).connect).toHaveBeenLastCalledWith(slotInput(trim));
    expect(slotOutput(trim).connect).toHaveBeenLastCalledWith(slotInput(worklet));
    expect(slotOutput(worklet).connect).toHaveBeenLastCalledWith(fade);

    const rewires = input.connect.mock.calls.length;
    await engine.configure({ ...initial, micChain: [noiseSlot, highPass, gain, { ...compressor, enabled: false }] }, "cable-device");
    expect(wetOf(worklet).gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0, expect.any(Number));
    expect(input.connect).toHaveBeenCalledTimes(rewires);
    vi.advanceTimersByTime(60);
    expect(worklet.disconnect).toHaveBeenCalled();

    await engine.configure({ ...initial, micChain: [noiseSlot, gain, highPass, compressor] }, "cable-device");
    const revived = chainContext.workletNodes[1];
    expect(fade.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(0, expect.any(Number));
    expect(slotOutput(trim).connect).not.toHaveBeenCalledWith(slotInput(first));
    vi.advanceTimersByTime(20);
    expect(slotOutput(trim).connect).toHaveBeenLastCalledWith(slotInput(first));
    expect(slotOutput(second).connect).toHaveBeenLastCalledWith(slotInput(revived));
    expect(fade.gain.linearRampToValueAtTime).toHaveBeenLastCalledWith(1, expect.any(Number));

    const louder = { ...compressor, params: { ...compressor.params, thresholdDb: -24 } };
    await engine.configure({ ...initial, micChain: [noiseSlot, gain, highPass, louder] }, "cable-device");
    expect(revived.port.postMessage).toHaveBeenLastCalledWith({ type: "params", params: louder.params });
    await engine.dispose();
  });

  it("crossfades only the headphones to the raw mic while bypass is held", async () => {
    const captured = fakeStream();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(captured.stream) } });
    const filtered = { ...routed, micMonitorVolume: 0.5, micChain: [noiseSlot, gain] };
    const engine = new AudioEngine(filtered, vi.fn());
    await engine.configure(filtered, "cable-device");
    const [monitor, virtual] = FakeAudioContext.instances;
    const processed = FakeAudioContext.instances[2].mediaDestinations[0].stream;
    const processedGain = monitor.mediaSources[0].connections[0] as FakeGainNode;

    engine.setMonitorBypass(true);
    const rawSource = monitor.mediaSources[1];
    const rawGain = rawSource.connections[0] as FakeGainNode;
    expect(rawSource.stream).toBe(captured.stream);
    expect(processedGain.gain.value).toBe(0);
    expect(rawGain.gain.value).toBe(0.5);
    expect(liveStreams(virtual)).toEqual([processed]);

    engine.setMonitorBypass(false);
    expect(processedGain.gain.value).toBe(0.5);
    expect(rawGain.gain.value).toBe(0);
    await engine.dispose();
  });

  it("opens the mic for a recording lease and records the chain output", async () => {
    const captured = fakeStream();
    const getUserMedia = vi.fn().mockResolvedValue(captured.stream);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const closed = makeAudioSettings({ micPassthrough: false, micChain: [noiseSlot] });
    const engine = new AudioEngine(closed, vi.fn());
    await engine.configure(closed, "cable-device");
    expect(getUserMedia).not.toHaveBeenCalled();

    const lease = await engine.acquireProcessedMic();
    const chainContext = FakeAudioContext.instances[2];
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(lease.stream).toBe(chainContext.mediaDestinations[0].stream);

    lease.release();
    await vi.waitFor(() => expect(captured.track.stop).toHaveBeenCalled());
    expect(chainContext.close).toHaveBeenCalledOnce();
    await engine.dispose();
  });

  it("shares a pending microphone open between the recorder and Devices meters while the cable is idle", async () => {
    const mic = fakeStream();
    const opening = deferred<MediaStream>();
    const getUserMedia = vi.fn(() => opening.promise);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    const engine = new AudioEngine(settings, vi.fn());
    await engine.setCableCaptureDemand(false);
    await engine.configure(settings, "cable-device");
    const readings = vi.fn();
    const unsubscribe = engine.subscribeMicMeters(readings);
    const recording = engine.acquireProcessedMic();
    opening.resolve(mic.stream);
    const lease = await recording;
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(FakeAudioContext.instances[1].state).toBe("suspended");
    lease.release();
    await vi.waitFor(() => expect(readings).toHaveBeenCalledWith(expect.objectContaining({ inputDb: expect.any(Number) })));
    expect(mic.track.stop).not.toHaveBeenCalled();
    unsubscribe();
    await vi.waitFor(() => expect(mic.track.stop).toHaveBeenCalledOnce());
    await engine.dispose();
  });

  it("reports levels and gain reduction to meter subscribers", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(fakeStream().stream) } });
    const filtered = { ...routed, micChain: [noiseSlot, compressor] };
    const engine = new AudioEngine(filtered, vi.fn());
    await engine.configure(filtered, "cable-device");
    const chainContext = FakeAudioContext.instances[2];
    const [inputAnalyser, outputAnalyser] = chainContext.analysers;
    inputAnalyser.level = 0.5;
    outputAnalyser.level = 0.25;
    const worklet = chainContext.workletNodes[0];
    const readings = vi.fn();

    const unsubscribe = engine.subscribeMicMeters(readings);
    expect(worklet.port.postMessage).toHaveBeenLastCalledWith({ type: "meter", enabled: true });
    worklet.port.onmessage?.({ data: { type: "gr", db: -4.5 } } as MessageEvent);
    vi.advanceTimersByTime(40);
    expect(readings).toHaveBeenLastCalledWith({
      inputDb: expect.closeTo(-6.02, 1),
      outputDb: expect.closeTo(-12.04, 1),
      gainReductionDb: { comp: -4.5 }
    });

    unsubscribe();
    expect(worklet.port.postMessage).toHaveBeenLastCalledWith({ type: "meter", enabled: false });
    const count = readings.mock.calls.length;
    vi.advanceTimersByTime(100);
    expect(readings).toHaveBeenCalledTimes(count);
    await engine.dispose();
  });
});

describe("AudioEngine live effects", () => {
  beforeEach(() => {
    FakeAudioContext.instances = [];
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("OfflineAudioContext", FakeOfflineAudioContext);
    vi.stubGlobal("window", {
      sounddeck: {
        readMedia: vi.fn(async () => new ArrayBuffer(8))
      },
      clearTimeout,
      setTimeout
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("builds a per-playback effect chain and applies effect parameters", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());

    await engine.play(makeSound({
      playbackRate: 1.25,
      effects: {
        pitchEnabled: true,
        pitchSemitones: 7,
        eq: { enabled: true, lowGainDb: 3, midGainDb: -2, highGainDb: 5 },
        compressor: { enabled: true, thresholdDb: -30, ratio: 4, attackMs: 10, releaseMs: 200 },
        limiter: { enabled: true, ceilingDb: -2 },
        reverb: { enabled: true, mix: 0.25, decaySec: 1.5 }
      }
    }));

    const monitorContext = FakeAudioContext.instances[0];
    const source = monitorContext.bufferSources[0];
    expect(source.playbackRate.value).toBe(1.25);
    expect(source.detune.value).toBe(700);
    expect(monitorContext.biquads.map((filter) => filter.type)).toEqual(["lowshelf", "peaking", "highshelf"]);
    expect(monitorContext.biquads.map((filter) => filter.gain.value)).toEqual([3, -2, 5]);
    expect(monitorContext.compressors[0].threshold.value).toBe(-30);
    expect(monitorContext.compressors[0].ratio.value).toBe(4);
    expect(monitorContext.compressors[1].threshold.value).toBe(-2);
    expect(monitorContext.compressors[1].ratio.value).toBe(20);
    expect(monitorContext.convolvers[0].buffer).toBeTruthy();
    expect(monitorContext.biquads[2].connections).toContain(monitorContext.compressors[0]);
    expect(monitorContext.compressors[0].connections).toContain(monitorContext.compressors[1]);
    expect(monitorContext.compressors[1].connections).toContain(monitorContext.convolvers[0]);

    await engine.dispose();
  });

  it("plays directly through the voice gain with effects off or a zero reverb mix", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const effects = getDefaultSoundEffects();
    await engine.play(makeSound({ effects }));
    await engine.play(makeSound({ id: "zero", effects: { ...effects, reverb: { enabled: true, mix: 0, decaySec: 2 } } }));

    const context = FakeAudioContext.instances[0];
    for (const source of context.bufferSources) {
      expect(source.connections).toHaveLength(1);
      const gain = source.connections[0] as FakeGainNode;
      expect(gain).toBeInstanceOf(FakeGainNode);
      expect(gain.connections).toEqual([context.gains[0]]);
    }
    expect(context.biquads).toHaveLength(0);
    expect(context.compressors).toHaveLength(0);
    expect(context.convolvers).toHaveLength(0);

    await engine.dispose();
  });

  it("smooths live effects back to bypass and cancels bypass if re-enabled", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const off = getDefaultSoundEffects();
      const on = getDefaultSoundEffects();
      on.eq = { enabled: true, lowGainDb: 6, midGainDb: -4, highGainDb: 2 };
      on.compressor.enabled = true;
      on.limiter.enabled = true;
      on.reverb = { enabled: true, mix: 0.5, decaySec: 0.5 };
      await engine.play(makeSound({ effects: off }));
      const context = FakeAudioContext.instances[0];
      const source = context.bufferSources[0];
      const gain = source.connections[0];

      engine.setSoundEffects("sound-1", on);
      const [low, mid, high] = context.biquads;
      expect(source.connections).toEqual([low]);
      expect(low.connections).toEqual([mid]);
      expect(mid.connections).toEqual([high]);
      const [compressor, limiter] = context.compressors;
      expect(high.connections).toEqual([compressor]);
      expect(compressor.connections).toEqual([limiter]);
      expect(limiter.connections).toContain(context.convolvers[0]);

      engine.setSoundEffects("sound-1", off);
      expect(low.gain.setTargetAtTime).toHaveBeenLastCalledWith(0, 0, 0.02);
      expect(high.connections).toContain(context.convolvers[0]);
      expect(compressor.connections).toHaveLength(0);
      expect(limiter.connections).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(50);
      engine.setSoundEffects("sound-1", on);
      await vi.advanceTimersByTimeAsync(250);
      expect(source.connections).toEqual([low]);
      expect(context.compressors).toHaveLength(2);
      expect(high.connections).toEqual([compressor]);
      expect(compressor.connections).toEqual([limiter]);

      engine.setSoundEffects("sound-1", off);
      // A sink switch may stall the audio clock while wall time keeps advancing.
      await engine.configure({ ...playbackSettings, monitorDeviceId: "other-output" }, "");
      await vi.advanceTimersByTimeAsync(250);
      expect(source.connections.includes(low)).toBe(true);
      // Moving another slider must not restart either fade.
      context.currentTime = 0.15;
      engine.setSoundEffects("sound-1", { ...off, pitchEnabled: true, pitchSemitones: 2 });
      context.currentTime = 0.2;
      await vi.advanceTimersByTimeAsync(75);
      expect(source.connections).toHaveLength(1);
      expect(source.connections[0]).toBe(gain);
      expect(context.convolvers[0].connections).toHaveLength(0);
      expect(source.start).toHaveBeenCalledOnce();
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["stop", "hold", "preview"] as const)("drops a pending bypass on %s cleanup without reconnecting the old source", async (action) => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const effects = getDefaultSoundEffects();
      effects.eq.enabled = true;
      effects.reverb = { enabled: true, mix: 0.5, decaySec: 0.5 };
      const sound = makeSound({ effects, fadeOutMs: 30, triggerMode: action === "hold" ? "hold" : "tap" });
      const context = FakeAudioContext.instances[0];
      const id = action === "preview" ? await engine.previewPlay(sound, 0, 1) : await engine.play(sound);
      const off = getDefaultSoundEffects();
      engine.setSoundEffects(sound.id, off);
      if (action === "preview") engine.previewPause();
      else if (action === "hold") engine.stopVoice(sound.id, id as string);
      else engine.stop(sound.id);
      const next = { ...sound, effects: off };
      if (action === "preview") await engine.previewPlay(next, 0, 1);
      else await engine.play(next);

      context.currentTime = 0.5;
      await vi.advanceTimersByTimeAsync(500);
      const [old, current] = context.bufferSources;
      expect(old.connections).toHaveLength(0);
      expect(context.convolvers[0].connections).toHaveLength(0);
      expect(current.connections).toHaveLength(1);
      expect(current.connections[0]).toBeInstanceOf(FakeGainNode);
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("updates active effect params without restarting playback", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.play(makeSound({
      effects: {
        pitchEnabled: false,
        pitchSemitones: 0,
        eq: { enabled: false, lowGainDb: 0, midGainDb: 0, highGainDb: 0 },
        compressor: { enabled: false, thresholdDb: -24, ratio: 3, attackMs: 3, releaseMs: 250 },
        limiter: { enabled: false, ceilingDb: -1 },
        reverb: { enabled: true, mix: 0.25, decaySec: 1.4 }
      }
    }));

    const monitorContext = FakeAudioContext.instances[0];
    const source = monitorContext.bufferSources[0];
    expect(monitorContext.convolvers[0].buffer).toBeTruthy();
    engine.setSoundEffects("sound-1", {
      pitchEnabled: true,
      pitchSemitones: -5,
      eq: { enabled: true, lowGainDb: -3, midGainDb: 2, highGainDb: 4 },
      compressor: { enabled: false, thresholdDb: -24, ratio: 3, attackMs: 3, releaseMs: 250 },
      limiter: { enabled: false, ceilingDb: -1 },
      reverb: { enabled: false, mix: 0.18, decaySec: 1.4 }
    });

    expect(source.start).toHaveBeenCalledTimes(1);
    expect(source.detune.setTargetAtTime).toHaveBeenLastCalledWith(-500, expect.any(Number), 0.02);
    expect(monitorContext.biquads[0].gain.value).toBe(-3);
    expect(monitorContext.biquads[1].gain.value).toBe(2);
    expect(monitorContext.biquads[2].gain.value).toBe(4);
    expect(source.connections).toEqual([monitorContext.biquads[0]]);

    await engine.dispose();
  });

  it("applies effects to preview playback", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.previewPlay(makeSound({
      effects: {
        pitchEnabled: true,
        pitchSemitones: 12,
        eq: { enabled: false, lowGainDb: 0, midGainDb: 0, highGainDb: 0 },
        compressor: { enabled: false, thresholdDb: -24, ratio: 3, attackMs: 3, releaseMs: 250 },
        limiter: { enabled: false, ceilingDb: -1 },
        reverb: { enabled: false, mix: 0.18, decaySec: 1.4 }
      }
    }), 0, 1);

    const monitorContext = FakeAudioContext.instances[0];
    expect(monitorContext.bufferSources[0].detune.value).toBe(1200);
    expect(monitorContext.biquads).toHaveLength(0);

    await engine.dispose();
  });

  it("lets a reverb fade finish when playback and preview reach the end of the clip", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const effects = getDefaultSoundEffects();
      effects.reverb.enabled = true;
      const sound = makeSound({ effects });
      await engine.play(sound);
      await engine.previewPlay(sound, 0, 1);
      const context = FakeAudioContext.instances[0];
      engine.setSoundEffects(sound.id, getDefaultSoundEffects());
      context.currentTime = 0.012;
      await vi.advanceTimersByTimeAsync(12);
      for (const source of context.bufferSources) source.onended?.();

      // The sink stalls just after the source ends.
      await vi.advanceTimersByTimeAsync(250);
      expect(engine.isPlaying(sound.id)).toBe(false);
      expect(context.convolvers).toHaveLength(2);
      for (const node of context.convolvers) expect(node.connections).toHaveLength(1);

      context.currentTime = 0.25;
      await vi.advanceTimersByTimeAsync(250);
      for (const source of context.bufferSources) expect(source.connections).toHaveLength(0);
      expect(engine.isPreviewing()).toBe(false);
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps reverb tails connected without reporting the sound as playing", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());

    try {
      await engine.play(makeSound({
        effects: {
          pitchEnabled: false,
          pitchSemitones: 0,
          eq: { enabled: false, lowGainDb: 0, midGainDb: 0, highGainDb: 0 },
          compressor: { enabled: false, thresholdDb: -24, ratio: 3, attackMs: 3, releaseMs: 250 },
          limiter: { enabled: false, ceilingDb: -1 },
          reverb: { enabled: true, mix: 0.25, decaySec: 1.5 }
        }
      }));

      const monitorContext = FakeAudioContext.instances[0];
      const source = monitorContext.bufferSources[0];
      source.onended?.();

      expect(engine.isPlaying("sound-1")).toBe(false);
      expect(monitorContext.convolvers[0].disconnect).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1499);
      expect(engine.isPlaying("sound-1")).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(engine.isPlaying("sound-1")).toBe(false);
      expect(monitorContext.convolvers[0].disconnect).toHaveBeenCalled();
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("lets stop clear a pending reverb tail", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());

    try {
      await engine.play(makeSound({
        effects: {
          pitchEnabled: false,
          pitchSemitones: 0,
          eq: { enabled: false, lowGainDb: 0, midGainDb: 0, highGainDb: 0 },
          compressor: { enabled: false, thresholdDb: -24, ratio: 3, attackMs: 3, releaseMs: 250 },
          limiter: { enabled: false, ceilingDb: -1 },
          reverb: { enabled: true, mix: 0.25, decaySec: 1.5 }
        }
      }));

      const monitorContext = FakeAudioContext.instances[0];
      monitorContext.bufferSources[0].onended?.();
      expect(monitorContext.convolvers[0].disconnect).not.toHaveBeenCalled();

      engine.stop("sound-1");

      expect(engine.isPlaying("sound-1")).toBe(false);
      expect(monitorContext.convolvers[0].disconnect).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1500);
      expect(monitorContext.convolvers[0].disconnect).toHaveBeenCalledTimes(1);
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("includes pitch detune in active playback position", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.play(makeSound({
      effects: {
        pitchEnabled: true,
        pitchSemitones: 12,
        eq: { enabled: false, lowGainDb: 0, midGainDb: 0, highGainDb: 0 },
        compressor: { enabled: false, thresholdDb: -24, ratio: 3, attackMs: 3, releaseMs: 250 },
        limiter: { enabled: false, ceilingDb: -1 },
        reverb: { enabled: false, mix: 0.18, decaySec: 1.4 }
      }
    }));

    now.mockReturnValue(1250);
    expect(engine.getPosition("sound-1")).toBeCloseTo(0.5);

    await engine.dispose();
  });

  it("keeps active playback position continuous when pitch changes", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.play(makeSound());

    now.mockReturnValue(1500);
    engine.setSoundEffects("sound-1", {
      pitchEnabled: true,
      pitchSemitones: 12,
      eq: { enabled: false, lowGainDb: 0, midGainDb: 0, highGainDb: 0 },
      compressor: { enabled: false, thresholdDb: -24, ratio: 3, attackMs: 3, releaseMs: 250 },
      limiter: { enabled: false, ceilingDb: -1 },
      reverb: { enabled: false, mix: 0.18, decaySec: 1.4 }
    });

    now.mockReturnValue(1750);
    expect(engine.getPosition("sound-1")).toBeCloseTo(1);

    await engine.dispose();
  });

  it("includes pitch detune in preview playback position", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.previewPlay(makeSound({
      effects: {
        pitchEnabled: true,
        pitchSemitones: 12,
        eq: { enabled: false, lowGainDb: 0, midGainDb: 0, highGainDb: 0 },
        compressor: { enabled: false, thresholdDb: -24, ratio: 3, attackMs: 3, releaseMs: 250 },
        limiter: { enabled: false, ceilingDb: -1 },
        reverb: { enabled: false, mix: 0.18, decaySec: 1.4 }
      }
    }), 0.25, 1);

    now.mockReturnValue(1250);
    expect(engine.getPreviewPosition()).toBeCloseTo(0.75);

    await engine.dispose();
  });

  it("leaves pitch neutral when the pitch module is unchecked", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.play(makeSound({
      effects: {
        pitchEnabled: false,
        pitchSemitones: 12,
        eq: { enabled: false, lowGainDb: 0, midGainDb: 0, highGainDb: 0 },
        compressor: { enabled: false, thresholdDb: -24, ratio: 3, attackMs: 3, releaseMs: 250 },
        limiter: { enabled: false, ceilingDb: -1 },
        reverb: { enabled: false, mix: 0.18, decaySec: 1.4 }
      }
    }));

    const monitorContext = FakeAudioContext.instances[0];
    expect(monitorContext.bufferSources[0].detune.value).toBe(0);

    await engine.dispose();
  });
});
