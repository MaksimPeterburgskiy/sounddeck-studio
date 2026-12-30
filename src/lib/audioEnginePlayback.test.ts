import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { SoundSlot, PreloadSkipReason } from "../types";
import { AudioEngine } from "./audioEngine";
import { ClipDecoder, type ClipRegion } from "./clipDecoder";
import { normalizeSoundEffects } from "./model";
import { beginAudioConfiguration, waitForAudioConfiguration, watchAudioDeviceChanges } from "./controlReadiness";
import { createSoundPlayQueue } from "./soundPlayQueue";
import { FakeAudioBuffer, FakeAudioContext, FakeOfflineAudioContext, deferred, makeAudioSettings, makeSound, voiceGains, waitForMockCalls } from "./testing/webAudioFakes";
import { getDefaultSoundEffects } from "./model";
import { PressTracker } from "./pressTracker";
import { SoundTriggers } from "./soundTriggers";
import { makeWaveform } from "./waveform";

const playbackSettings = makeAudioSettings({
  micPassthrough: false,
  soundboardToVirtualMic: false,
  monitorToHeadphones: true,
  monitorMicToHeadphones: false
});

// Monitor + virtual routes both enabled; the virtual sink still needs a
// successful configure() before the engine will route to it.
const dualRouteSettings = makeAudioSettings({
  micPassthrough: false,
  soundboardToVirtualMic: true,
  monitorToHeadphones: true,
  monitorMicToHeadphones: false
});

function monitorContext() {
  return FakeAudioContext.instances[0];
}

function virtualContext() {
  return FakeAudioContext.instances[1];
}

function decodeContext() {
  return FakeOfflineAudioContext.latest;
}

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

describe("AudioEngine idle reads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) =>
      setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 10 }), 1));
    vi.stubGlobal("cancelIdleCallback", clearTimeout);
    vi.stubGlobal("localStorage", { getItem: () => null });
    window.sounddeck.hasPreloadMemory = () => true;
  });

  afterEach(() => { vi.useRealTimers(); });

  it("skips a suppressed transfer without retrying it or blocking the next clip", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const read = vi.mocked(window.sounddeck.readMedia).mockResolvedValueOnce("direct-mic");
      engine.preloadHotkeys([
        makeSound({ mediaPath: "large", hotkey: "A", duration: 60 }),
        makeSound({ mediaPath: "small", hotkey: "B", duration: 15 })
      ]);
      await vi.advanceTimersByTimeAsync(6000);
      expect(read.mock.calls.map(([path]) => path)).toEqual(["large", "small"]);
      expect(decodeContext().decodeAudioData).toHaveBeenCalledTimes(1);
    } finally {
      await engine.dispose();
    }
  });

  it("retries an interrupted idle read even when the foreground clip has already started", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const idle = deferred<ArrayBuffer | PreloadSkipReason>();
      const read = vi.mocked(window.sounddeck.readMedia).mockReturnValueOnce(idle.promise);
      engine.preloadHotkeys([makeSound({ mediaPath: "idle", hotkey: "A", duration: 15 })]);
      await vi.advanceTimersByTimeAsync(4100);
      await engine.play(makeSound({ mediaPath: "foreground" }));
      idle.resolve("playback");
      await vi.advanceTimersByTimeAsync(1200);
      expect(read.mock.calls.map(([path]) => path)).toEqual(["idle", "foreground", "idle"]);
    } finally {
      await engine.dispose();
    }
  });

  it.each([false, true])("prioritizes a cold press during an idle read (idle clip also pressed: %s)", async (joined) => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const idle = deferred<ArrayBuffer | PreloadSkipReason>();
      const foreground = deferred<ArrayBuffer>();
      const read = vi.mocked(window.sounddeck.readMedia);
      read.mockReturnValueOnce(idle.promise).mockReturnValueOnce(foreground.promise);
      const clip = makeSound({ id: "idle", mediaPath: "idle", hotkey: "A", duration: 15 });
      engine.preloadHotkeys([clip]);
      await vi.advanceTimersByTimeAsync(4100);
      const play = engine.play(makeSound({ mediaPath: "foreground" }));
      // The main process can suppress an idle IPC reply. A press that already
      // joined it must then get a foreground read without waiting for idle time.
      const second = joined && engine.play(clip);
      idle.resolve(joined ? "playback" : new ArrayBuffer(8));
      await vi.advanceTimersByTimeAsync(100);
      if (joined) expect(await second).toEqual(expect.any(String));
      else expect(decodeContext().decodeAudioData).not.toHaveBeenCalled();
      foreground.resolve(new ArrayBuffer(16));
      await play;
      await vi.advanceTimersByTimeAsync(1200);
      expect(read.mock.calls.map(([path]) => path)).toEqual(["idle", "foreground", "idle"]);
      expect(decodeContext().decodeAudioData).toHaveBeenCalledTimes(2);
    } finally {
      await engine.dispose();
    }
  });
});

describe("AudioEngine output routing", () => {
  it.each(["monitor", "virtual"] as const)("waits for a retry when a pending %s switch fails despite an unchanged device list", async (target) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const settings = { ...dualRouteSettings, monitorDeviceId: "preferred-output" };
    const engine = new AudioEngine(settings, vi.fn());
    await engine.configure(settings, "cable-device");
    const sink = deferred<void>();
    const output = target === "monitor" ? monitorContext() : virtualContext();
    output.setSinkId.mockReturnValueOnce(sink.promise);
    const configuration = { current: engine.configure(settings, "cable-device") };
    const devices = new EventTarget() as MediaDevices;
    vi.useFakeTimers();
    const cleanup = watchAudioDeviceChanges(devices, configuration, () => engine.configure(settings, "cable-device"), {
      outputsReady: () => engine.hasPreferredOutputs(),
      outputsUnchanged: async () => true
    });
    try {
      devices.dispatchEvent(new Event("devicechange"));
      const triggers = new SoundTriggers(() => engine, () => configuration.current);
      const play = triggers.trigger(makeSound({ outputTarget: target }), undefined, true);
      await vi.advanceTimersByTimeAsync(10);
      sink.reject(new DOMException("temporarily unavailable", "NotFoundError"));
      await vi.advanceTimersByTimeAsync(589);
      expect(output.bufferSources).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(await play).toEqual(expect.any(String));
      expect(output.sinkId).toBe(target === "monitor" ? "preferred-output" : "cable-device");
    } finally {
      cleanup();
      vi.useRealTimers();
      await engine.dispose();
    }
  });

  it.each([["decode", false], ["resume", false], ["decode", true], ["resume", true]])("waits for routing requested during %s before starting an external voice (cancelled: %s)", async (stage, cancelled) => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const configuration = { current: engine.configure(playbackSettings, "") };
    await configuration.current;
    const preparation = deferred<AudioBuffer>();
    const resume = deferred<void>();
    if (stage === "decode") decodeContext().decodeAudioData.mockReturnValueOnce(preparation.promise);
    else monitorContext().resume.mockImplementationOnce(async () => {
      await resume.promise;
      monitorContext().state = "running";
    });
    const cancellation = new AbortController();
    const play = engine.play(makeSound(), cancellation.signal, () => waitForAudioConfiguration(() => configuration.current));
    await waitForMockCalls(stage === "decode" ? decodeContext().decodeAudioData : monitorContext().resume, 1);
    const completeRouting = beginAudioConfiguration(configuration);
    preparation.resolve({ duration: 2 } as AudioBuffer);
    resume.resolve();
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    expect(monitorContext().bufferSources).toHaveLength(0);
    const routing = deferred<void>();
    completeRouting(routing.promise);
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    expect(monitorContext().bufferSources).toHaveLength(0);
    if (cancelled) cancellation.abort();
    routing.resolve();
    expect(await play).toEqual(cancelled ? false : expect.any(String));
    expect(monitorContext().bufferSources).toHaveLength(cancelled ? 0 : 1);
    expect(monitorContext().state).toBe(cancelled ? "suspended" : "running");
    await engine.dispose();
  });

  it.each(["play", "tap press", "hold press"].flatMap((operation) =>
    ["decode", "resume"].flatMap((stage) => [false, true].map((cancelled) => [operation, stage, cancelled] as const))
  ))("external %s honors routing changes during %s (cancelled: %s)", async (operation, stage, cancelled) => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const configuration = { current: engine.configure(playbackSettings, "") };
    await configuration.current;
    const sound = makeSound({ triggerMode: operation === "hold press" ? "hold" : "tap", fadeOutMs: 200 });
    const triggers = new SoundTriggers(() => engine, () => configuration.current);
    const preparation = deferred<AudioBuffer>();
    const resume = deferred<void>();
    if (stage === "decode") decodeContext().decodeAudioData.mockReturnValueOnce(preparation.promise);
    else monitorContext().resume.mockReturnValueOnce(resume.promise);
    const cancellation = new AbortController();
    const play = triggers.trigger(sound, operation === "play" ? undefined : "held", true, cancellation.signal);
    await waitForMockCalls(stage === "decode" ? decodeContext().decodeAudioData : monitorContext().resume, 1);
    const completeRouting = beginAudioConfiguration(configuration);
    preparation.resolve({ duration: 2 } as AudioBuffer);
    resume.resolve();
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    expect(monitorContext().bufferSources).toHaveLength(0);
    if (cancelled) cancellation.abort();
    completeRouting(Promise.resolve());
    expect(await play).toEqual(cancelled ? (operation === "hold press" ? null : false) : expect.any(String));
    expect(monitorContext().bufferSources).toHaveLength(cancelled ? 0 : 1);
    if (!cancelled && operation === "hold press") {
      triggers.release("held");
      expect(engine.isPlaying(sound.id)).toBe(false);
      expect(voiceGains(monitorContext())[0].gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(0.0001, monitorContext().currentTime + 0.2);
      expect(monitorContext().bufferSources[0].stop).not.toHaveBeenCalled();
    }
    await engine.dispose();
  });

  it("rejects an already cancelled solo restart without reading media or stopping active voices", async () => {
    const status = vi.fn();
    const engine = new AudioEngine(playbackSettings, status);
    try {
      await engine.play(makeSound());
      const source = monitorContext().bufferSources[0];
      const reads = vi.mocked(window.sounddeck.readMedia).mock.calls.length;
      const resumes = monitorContext().resume.mock.calls.length;
      status.mockClear();
      const cancellation = new AbortController();
      cancellation.abort();

      expect(await engine.play(makeSound({ soloPlay: true, retriggerMode: "restart" }), cancellation.signal)).toBe(false);
      expect(window.sounddeck.readMedia).toHaveBeenCalledTimes(reads);
      expect(monitorContext().resume).toHaveBeenCalledTimes(resumes);
      expect(monitorContext().bufferSources).toEqual([source]);
      expect(source.stop).not.toHaveBeenCalled();
      expect(engine.isPlaying("sound-1")).toBe(true);
      expect(status).not.toHaveBeenCalled();
    } finally {
      await engine.dispose();
    }
  });

  it("cancels a solo restart during resume without silencing itself or other sounds", async () => {
    const status = vi.fn();
    const engine = new AudioEngine(playbackSettings, status);
    const resumed = deferred<void>();
    try {
      await engine.play(makeSound());
      await engine.play(makeSound({ id: "other" }));
      const sources = [...monitorContext().bufferSources];
      const gains = voiceGains(monitorContext());
      status.mockClear();
      monitorContext().resume.mockReturnValueOnce(resumed.promise);
      const cancellation = new AbortController();
      const pending = engine.play(makeSound({ soloPlay: true, retriggerMode: "restart" }), cancellation.signal);
      await waitForMockCalls(monitorContext().resume, 3);
      cancellation.abort();
      resumed.resolve();

      expect(await pending).toBe(false);
      expect(monitorContext().bufferSources).toEqual(sources);
      expect(gains.map((gain) => gain.gain.value)).toEqual([1, 1]);
      expect(engine.isPlaying("sound-1")).toBe(true);
      expect(engine.isPlaying("other")).toBe(true);
      expect(status).not.toHaveBeenCalled();
    } finally {
      resumed.resolve();
      await engine.dispose();
    }
  });

  it.each([
    ["sound", "routing"], ["sound", "decode"], ["sound", "resume"],
    ["all", "routing"], ["all", "decode"], ["all", "resume"]
  ])("cancels pending and queued plays on %s stop during %s preparation", async (stop, preparation) => {
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    const sound = makeSound({ outputTarget: "virtual", retriggerMode: "restart" });
    const otherSound = makeSound({ id: "sound-2", mediaPath: "other.wav", outputTarget: "virtual" });
    const ready = deferred<void>();
    if (preparation === "routing") virtualContext().setSinkId.mockReturnValueOnce(ready.promise);
    const configuration = engine.configure(dualRouteSettings, "cable-device");
    if (preparation !== "routing") {
      await configuration;
      if (preparation === "decode") {
        const decode = decodeContext().decodeAudioData.getMockImplementation()!;
        decodeContext().decodeAudioData.mockImplementation(async () => {
          await ready.promise;
          return decode();
        });
      } else {
        virtualContext().resume.mockReturnValue(ready.promise);
      }
    }
    const queue = createSoundPlayQueue();
    const trigger = (slot = sound) => queue(slot.id, async (signal) => {
      if (signal.aborted) return false;
      await waitForAudioConfiguration(() => configuration);
      if (signal.aborted) return false;
      return engine.play(slot, signal);
    });
    const first = trigger();
    const queued = trigger();
    const other = trigger(otherSound);
    if (preparation === "routing") await waitForMockCalls(virtualContext().setSinkId, 1);
    else if (preparation === "decode") await waitForMockCalls(decodeContext().decodeAudioData, 2);
    else await waitForMockCalls(virtualContext().resume, 2);
    expect(virtualContext().bufferSources).toHaveLength(0);
    if (stop === "sound") {
      queue.cancel(sound.id);
      engine.stop(sound.id);
    } else {
      // External stop-all and the stop-all hotkey use this same renderer path.
      queue.cancelAll();
      engine.stopAll();
    }
    ready.resolve();
    expect(await Promise.all([first, queued, other])).toEqual([false, false, stop === "sound" ? expect.any(String) : false]);
    expect(virtualContext().bufferSources).toHaveLength(stop === "sound" ? 1 : 0);
    expect(engine.isPlaying(sound.id)).toBe(false);
    expect(engine.isPlaying(otherSound.id)).toBe(stop === "sound");
    expect(await trigger()).toEqual(expect.any(String));
    expect(engine.isPlaying(sound.id)).toBe(true);
    await engine.dispose();
  });

  it.each(["decode", "routing"])("serializes external and hotkey toggle plays while %s is pending", async (preparation) => {
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    const sound = makeSound({ outputTarget: "virtual", retriggerMode: "stop" });
    const ready = deferred<void>();
    let configuration: Promise<void>;
    if (preparation === "routing") {
      virtualContext().setSinkId.mockReturnValueOnce(ready.promise);
      configuration = engine.configure(dualRouteSettings, "cable-device");
    } else {
      configuration = engine.configure(dualRouteSettings, "cable-device");
      await configuration;
      const decode = decodeContext().decodeAudioData.getMockImplementation()!;
      decodeContext().decodeAudioData.mockImplementationOnce(async () => {
        await ready.promise;
        return decode();
      });
    }
    const queue = createSoundPlayQueue();
    const play = vi.spyOn(engine, "play");
    const trigger = (external: boolean) => queue(sound.id, async (signal) => {
      if (signal.aborted) return false;
      if (external) await waitForAudioConfiguration(() => configuration);
      if (signal.aborted) return false;
      if (engine.isPlaying(sound.id)) {
        engine.stop(sound.id);
        return true;
      }
      return engine.play(sound, signal);
    });
    const first = trigger(true);
    if (preparation === "decode") await waitForMockCalls(decodeContext().decodeAudioData, 1);
    else await waitForMockCalls(virtualContext().setSinkId, 1);
    const second = trigger(true);
    const third = trigger(true);
    expect(engine.isPlaying(sound.id)).toBe(false);
    ready.resolve();
    expect(await Promise.all([first, second, third])).toEqual([expect.any(String), true, expect.any(String)]);
    expect(play).toHaveBeenCalledTimes(2);
    expect(virtualContext().bufferSources).toHaveLength(2);
    expect(engine.isPlaying(sound.id)).toBe(true);
    // Hotkeys and external commands share the same queue and toggle semantics.
    expect(await Promise.all([trigger(false), trigger(true)])).toEqual([true, expect.any(String)]);
    expect(play).toHaveBeenCalledTimes(3);
    expect(engine.isPlaying(sound.id)).toBe(true);
    await engine.dispose();
  });

  it("cancels a disconnected play during decoding while allowing a later play to start", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const queue = createSoundPlayQueue();
    const decoded = deferred<void>();
    const decode = decodeContext().decodeAudioData.getMockImplementation()!;
    decodeContext().decodeAudioData.mockImplementationOnce(async () => {
      await decoded.promise;
      return decode();
    });
    const cancellation = new AbortController();
    const sound = makeSound({ retriggerMode: "stop" });
    const first = queue(sound.id, (signal) => engine.play(sound, signal), cancellation.signal);
    const later = queue(sound.id, (signal) => engine.play(sound, signal));
    await waitForMockCalls(decodeContext().decodeAudioData, 1);
    cancellation.abort();
    decoded.resolve();
    expect(await Promise.all([first, later])).toEqual([false, expect.any(String)]);
    expect(monitorContext().bufferSources).toHaveLength(1);
    expect(engine.isPlaying(sound.id)).toBe(true);
    await engine.dispose();
  });

  it.each([
    ["play", "none"], ["tap press", "none"], ["hold press", "none"],
    ["play", "stop"], ["hold press", "release"], ["hold press", "stop"]
  ])("acknowledges a %s decode deadline after %s before preparation settles and never starts that cancelled voice", async (operation, earlierCancellation) => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const triggers = new SoundTriggers(() => engine, () => null);
    const decoded = deferred<void>();
    const decode = decodeContext().decodeAudioData.getMockImplementation()!;
    decodeContext().decodeAudioData.mockImplementationOnce(async () => {
      await decoded.promise;
      return decode();
    });
    const controller = new AbortController();
    const sound = makeSound({ retriggerMode: "restart", triggerMode: operation === "hold press" ? "hold" : "tap" });
    const pressId = operation === "play" ? undefined : "held";
    const expired = triggers.trigger(sound, pressId, true, controller.signal);
    await waitForMockCalls(decodeContext().decodeAudioData, 1);
    if (earlierCancellation === "release") triggers.release("held");
    else if (earlierCancellation === "stop") triggers.stop(sound.id);
    controller.abort("operation-timeout");
    await expect(expired).rejects.toThrow("Control operation cancelled");
    expect(monitorContext().bufferSources).toHaveLength(0);
    // A retry with the same press ID must work while the expired decode hangs.
    expect(await triggers.trigger(sound, pressId, true)).toEqual(expect.any(String));
    const resumed = monitorContext().resume.mock.calls.length;
    decoded.resolve();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(monitorContext().resume).toHaveBeenCalledTimes(resumed);
    expect(monitorContext().bufferSources).toHaveLength(1);
    expect(engine.isPlaying(sound.id)).toBe(true);
    if (pressId) triggers.release(pressId);
    await engine.dispose();
  });

  it("lets an already started voice complete after its client disconnects", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const cancellation = new AbortController();
    const sound = makeSound();
    expect(await engine.play(sound, cancellation.signal)).toEqual(expect.any(String));
    const source = monitorContext().bufferSources[0];
    cancellation.abort();
    expect(engine.isPlaying(sound.id)).toBe(true);
    expect(source.stop).not.toHaveBeenCalled();
    source.onended?.();
    expect(engine.isPlaying(sound.id)).toBe(false);
    await engine.dispose();
  });

  it("waits for a delayed virtual sink before accepting the first external play command", async () => {
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    const sink = deferred<void>();
    virtualContext().setSinkId.mockReturnValueOnce(sink.promise);
    const configuration = engine.configure(dualRouteSettings, "cable-device");
    const ready = vi.fn(() => engine.play(makeSound({ outputTarget: "virtual" })));
    const pending = waitForAudioConfiguration(() => configuration).then(ready);
    await waitForMockCalls(virtualContext().setSinkId, 1);
    expect(ready).not.toHaveBeenCalled();
    expect(virtualContext().bufferSources).toHaveLength(0);
    sink.resolve();
    expect(await pending).toEqual(expect.any(String));
    expect(virtualContext().bufferSources).toHaveLength(1);
    expect(engine.isPlaying("sound-1")).toBe(true);
    await engine.dispose();
  });

  it("waits for virtual routing to be enabled after startup without dropping external plays", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.configure(playbackSettings, "");
    const sink = deferred<void>();
    virtualContext().setSinkId.mockReturnValueOnce(sink.promise);
    const configuration = engine.configure(dualRouteSettings, "cable-device");
    const play = vi.fn(() => engine.play(makeSound({ outputTarget: "virtual", retriggerMode: "overlap" })));
    const pending = [1, 2].map(() => waitForAudioConfiguration(() => configuration).then(play));
    await waitForMockCalls(virtualContext().setSinkId, 1);
    expect(play).not.toHaveBeenCalled();
    expect(virtualContext().bufferSources).toHaveLength(0);
    sink.resolve();
    expect(await Promise.all(pending)).toEqual([expect.any(String), expect.any(String)]);
    expect(virtualContext().bufferSources).toHaveLength(2);
    await engine.dispose();
  });

  it("reports playback failure if reconfiguration leaves no enabled route", async () => {
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    await engine.configure(dualRouteSettings, "cable-device");
    const configuration = engine.configure({ ...playbackSettings, monitorToHeadphones: false }, "");
    const started = await waitForAudioConfiguration(() => configuration).then(() => engine.play(makeSound({ outputTarget: "virtual" })));
    expect(started).toBe(false);
    expect(virtualContext().bufferSources).toHaveLength(0);
    await engine.dispose();
  });

  it.each([false, true])("waits from devicechange through debounce, refresh and the monitor fallback (fallback succeeds: %s)", async (fallbackSucceeds) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const settings = { ...playbackSettings, monitorDeviceId: "preferred-output" };
    const engine = new AudioEngine(settings, vi.fn());
    const configuration = { current: engine.configure(settings, "") };
    await configuration.current;
    vi.useFakeTimers();
    const refresh = deferred<void>();
    const fallback = deferred<void>();
    monitorContext().setSinkId.mockReturnValueOnce(fallback.promise);
    const devices = new EventTarget() as MediaDevices;
    const retry = vi.fn(() => refresh.promise.then(() => engine.retryPreferredDevices({ recheckMonitor: true })));
    const cleanup = watchAudioDeviceChanges(devices, configuration, retry);
    devices.dispatchEvent(new Event("devicechange"));
    const play = vi.fn(() => engine.play(makeSound({ outputTarget: "monitor" })));
    const result = vi.fn();
    const pending = waitForAudioConfiguration(() => configuration.current).then(play).then(result);
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(play).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(599);
      expect(retry).not.toHaveBeenCalled();
      expect(monitorContext().bufferSources).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(retry).toHaveBeenCalledOnce();
      expect(play).not.toHaveBeenCalled();
      refresh.resolve();
      await waitForMockCalls(monitorContext().setSinkId, 2);
      expect(monitorContext().setSinkId).toHaveBeenLastCalledWith("");
      expect(play).not.toHaveBeenCalled();
      expect(result).not.toHaveBeenCalled();
      expect(monitorContext().bufferSources).toHaveLength(0);
      if (fallbackSucceeds) fallback.resolve();
      else fallback.reject(new DOMException("default unavailable", "NotFoundError"));
      await pending;
      expect(result).toHaveBeenCalledExactlyOnceWith(fallbackSucceeds ? expect.any(String) : false);
      expect(engine.getDeviceStatus().monitor.state).toBe(fallbackSucceeds ? "fallback" : "unavailable");
      expect(monitorContext().bufferSources).toHaveLength(fallbackSucceeds ? 1 : 0);
      expect(engine.isPlaying("sound-1")).toBe(fallbackSucceeds);
    } finally {
      cleanup();
      refresh.resolve();
      fallback.resolve();
      await pending;
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("mutes soundboard buses independently, including preview, and restores their saved gains", async () => {
    const initial = { ...dualRouteSettings, soundboardMonitorVolume: 0.3, soundboardVirtualVolume: 0.7, soundboardVirtualMuted: true };
    const engine = new AudioEngine(initial, vi.fn());
    await engine.configure(initial, "cable-device");
    const [monitorBus, previewBus] = monitorContext().gains;
    const virtualBus = virtualContext().gains[0];
    expect(monitorBus.gain.value).toBe(0.3);
    expect(virtualBus.gain.value).toBe(0);
    await engine.play(makeSound());
    await engine.configure({ ...initial, soundboardMonitorMuted: true, soundboardVirtualMuted: false }, "cable-device");
    expect(monitorBus.gain.value).toBe(0);
    expect(previewBus.gain.value).toBe(0);
    expect(virtualBus.gain.value).toBe(0.7);
    await engine.configure({ ...initial, soundboardVirtualMuted: false }, "cable-device");
    expect(monitorBus.gain.value).toBe(0.3);
    expect(previewBus.gain.value).toBe(0.3);
    expect(virtualBus.gain.value).toBe(0.7);
    expect(engine.isPlaying("sound-1")).toBe(true);
    await engine.dispose();
  });

  it("routes a monitor-target sound to the monitor context only", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());

    await engine.play(makeSound({ outputTarget: "monitor" }));

    expect(monitorContext().bufferSources).toHaveLength(1);
    expect(virtualContext().bufferSources).toHaveLength(0);

    await engine.dispose();
  });

  it.each([
    ["monitor", true], ["monitor", false], ["virtual", true]
  ] as const)("recovers a lost %s output (default available: %s)", async (route, defaultAvailable) => {
    const settings = { ...dualRouteSettings, monitorDeviceId: "headphones" };
    const engine = new AudioEngine(settings, vi.fn());
    await engine.configure(settings, "cable-device");
    const context = route === "monitor" ? monitorContext() : virtualContext();
    const lost = route === "monitor" ? "headphones" : "cable-device";
    const other = route === "monitor" ? virtualContext() : monitorContext();
    if (!defaultAvailable) {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      context.setSinkId.mockRejectedValueOnce(new DOMException("default unavailable", "NotFoundError"));
    }
    // Chromium never settles resume() on an output that has gone. It settles
    // once the context is resumed on another one.
    const resumed = deferred<void>();
    let available = false;
    vi.spyOn(context, "resume").mockImplementation(async () => {
      if (!available && context.sinkId === lost) return resumed.promise;
      resumed.resolve();
    });
    const sync = async () => {
      await engine.syncOutputDevices((deviceId) => available || deviceId !== lost);
      await engine.retryPreferredDevices({ recheckMonitor: route === "monitor" && !available });
    };
    const duringLoss = engine.play(makeSound({ outputTarget: "both" }));
    await waitForMockCalls(vi.mocked(context.resume), 1);
    await sync();

    expect(await duringLoss).toEqual(expect.any(String));
    expect(await engine.play(makeSound({ outputTarget: "both" }))).toEqual(expect.any(String));
    expect(context.sinkId).toEqual(route === "monitor" && defaultAvailable ? "" : { type: "none" });
    expect(other.bufferSources).toHaveLength(2);
    // Losing the cable must not send its sound to the speakers.
    expect(await engine.play(makeSound({ outputTarget: "virtual" }))).toEqual(route === "monitor" ? expect.any(String) : false);

    available = true;
    await sync();
    expect(context.sinkId).toBe(lost);
    expect(await engine.play(makeSound({ outputTarget: route }))).toEqual(expect.any(String));
    await engine.dispose();
  });

  it("keeps a manual output playable after a transient error without a device change", async () => {
    const settings = makeAudioSettings({ ...dualRouteSettings, virtualOutputMode: "manual", virtualBackend: "manual" });
    const engine = new AudioEngine(settings, vi.fn());
    await engine.configure(settings, "saved-output");
    virtualContext().dispatchEvent(new Event("error"));

    expect(await engine.play(makeSound({ outputTarget: "virtual" }))).toEqual(expect.any(String));
    expect(await engine.play(makeSound({ outputTarget: "both" }))).toEqual(expect.any(String));
    expect(virtualContext().bufferSources).toHaveLength(2);
    expect(monitorContext().bufferSources).toHaveLength(1);
    await engine.dispose();
  });

  it("releases a play stuck on an output that returned before the device scan", async () => {
    const settings = { ...dualRouteSettings, monitorDeviceId: "headphones" };
    const engine = new AudioEngine(settings, vi.fn());
    await engine.configure(settings, "cable-device");
    const monitor = monitorContext();
    const resumed = deferred<void>();
    monitor.suspend.mockClear();
    monitor.resume.mockImplementation(async () => {
      if (monitor.suspend.mock.calls.length) resumed.resolve();
      return resumed.promise;
    });
    monitor.dispatchEvent(new Event("error"));
    const play = engine.play(makeSound({ outputTarget: "both" }));
    await waitForMockCalls(monitor.resume, 1);
    await engine.syncOutputDevices(() => true);
    expect(monitor.sinkId).toBe("headphones");
    expect(await play).toEqual(expect.any(String));
    await engine.dispose();
  });

  it.each(["monitor", "both"] as const)("rejects a %s play after the monitor and its fallback fail and allows playback after retry", async (outputTarget) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const settings = { ...playbackSettings, monitorDeviceId: "preferred-output" };
    const status = vi.fn();
    const engine = new AudioEngine(settings, status);
    const sound = makeSound({ outputTarget });
    await engine.configure(settings, "");
    monitorContext().setSinkId.mockRejectedValueOnce(new DOMException("default unavailable", "NotFoundError"));

    await engine.retryPreferredDevices({ recheckMonitor: true });

    expect(engine.getDeviceStatus().monitor.state).toBe("unavailable");
    expect(await engine.play(sound)).toBe(false);
    expect(window.sounddeck.readMedia).not.toHaveBeenCalled();
    expect(monitorContext().bufferSources).toHaveLength(0);
    expect(virtualContext().bufferSources).toHaveLength(0);
    expect(engine.isPlaying(sound.id)).toBe(false);
    expect(status).not.toHaveBeenCalled();

    monitorContext().setSinkId.mockRejectedValueOnce(new DOMException("output still unavailable", "NotFoundError"));
    await engine.retryPreferredDevices();

    expect(engine.getDeviceStatus().monitor.state).toBe("fallback");
    expect(monitorContext().setSinkId).toHaveBeenLastCalledWith("");
    expect(await engine.play(sound)).toEqual(expect.any(String));
    expect(monitorContext().bufferSources).toHaveLength(1);

    await engine.retryPreferredDevices();

    expect(engine.getDeviceStatus().monitor.state).toBe("selected");
    expect(monitorContext().setSinkId).toHaveBeenLastCalledWith("preferred-output");
    expect(await engine.play(sound)).toEqual(expect.any(String));
    expect(monitorContext().bufferSources).toHaveLength(2);

    await engine.dispose();
  });

  it("routes a virtual-target sound to the virtual context once the sink is ready", async () => {
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    await engine.configure(dualRouteSettings, "cable-device");

    await engine.play(makeSound({ outputTarget: "virtual" }));

    expect(monitorContext().bufferSources).toHaveLength(0);
    expect(virtualContext().bufferSources).toHaveLength(1);

    await engine.dispose();
  });

  it("plays nothing on a virtual-only target when the sink is not ready", async () => {
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    // No configure(): the virtual sink was never established.

    await engine.play(makeSound({ outputTarget: "virtual" }));

    expect(monitorContext().bufferSources).toHaveLength(0);
    expect(virtualContext().bufferSources).toHaveLength(0);
    expect(engine.isPlaying("sound-1")).toBe(false);

    await engine.dispose();
  });

  it("plays nothing when both routes are disabled", async () => {
    const status = vi.fn();
    const engine = new AudioEngine(makeAudioSettings({
      micPassthrough: false,
      soundboardToVirtualMic: false,
      monitorToHeadphones: false,
      monitorMicToHeadphones: false
    }), status);

    const started = await engine.play(makeSound({ outputTarget: "both" }));

    expect(monitorContext().bufferSources).toHaveLength(0);
    expect(virtualContext().bufferSources).toHaveLength(0);
    expect(engine.isPlaying("sound-1")).toBe(false);
    expect(status).not.toHaveBeenCalled();
    expect(started).toBe(false);

    await engine.dispose();
  });

  it("does not reroute a disabled monitor target to an enabled virtual route", async () => {
    const monitorDisabled = makeAudioSettings({
      micPassthrough: false,
      soundboardToVirtualMic: true,
      monitorToHeadphones: false,
      monitorMicToHeadphones: false
    });
    const engine = new AudioEngine(monitorDisabled, vi.fn());
    await engine.configure(monitorDisabled, "cable-device");

    await engine.play(makeSound({ outputTarget: "monitor" }));

    expect(monitorContext().bufferSources).toHaveLength(0);
    expect(virtualContext().bufferSources).toHaveLength(0);
    expect(engine.isPlaying("sound-1")).toBe(false);

    await engine.dispose();
  });

  it("creates both-target routes while the disabled monitor bus stays muted", async () => {
    const monitorDisabled = makeAudioSettings({
      micPassthrough: false,
      soundboardToVirtualMic: true,
      monitorToHeadphones: false,
      monitorMicToHeadphones: false
    });
    const engine = new AudioEngine(monitorDisabled, vi.fn());
    await engine.configure(monitorDisabled, "cable-device");

    const started = await engine.play(makeSound({ outputTarget: "both" }));

    expect(monitorContext().bufferSources).toHaveLength(1);
    expect(virtualContext().bufferSources).toHaveLength(1);
    expect(monitorContext().gains[0].gain.value).toBe(0);
    expect(engine.isPlaying("sound-1")).toBe(true);
    expect(started).toEqual(expect.any(String));

    await engine.dispose();
  });

  it("routes a both-target sound to monitor and virtual as one voice", async () => {
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    await engine.configure(dualRouteSettings, "cable-device");

    await engine.play(makeSound({ outputTarget: "both", volume: 0.8 }));

    expect(monitorContext().bufferSources).toHaveLength(1);
    expect(virtualContext().bufferSources).toHaveLength(1);
    // One voice, two routes: stopping the sound silences both.
    engine.stop("sound-1");
    expect(engine.isPlaying("sound-1")).toBe(false);

    await engine.dispose();
  });

  it("mutes the monitor bus when monitoring is disabled during playback", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.play(makeSound({ outputTarget: "monitor" }));
    const monitorBus = monitorContext().gains[0];

    await engine.configure({ ...playbackSettings, monitorToHeadphones: false }, "");

    expect(engine.isPlaying("sound-1")).toBe(true);
    // Disabled routes are silenced with an immediate value, never a decaying target.
    expect(monitorBus.gain.setValueAtTime).toHaveBeenLastCalledWith(0, monitorContext().currentTime);
    expect(monitorBus.gain.value).toBe(0);

    await engine.dispose();
  });

  it("silences a disabled route immediately even while its context is suspended", async () => {
    const engine = new AudioEngine(makeAudioSettings({
      micPassthrough: false,
      soundboardToVirtualMic: true,
      monitorToHeadphones: false,
      monitorMicToHeadphones: false
    }), vi.fn());
    const context = monitorContext();
    const monitorBus = context.gains[0];
    context.state = "suspended";
    monitorBus.gain.value = 1;
    monitorBus.gain.setValueAtTime.mockClear();
    monitorBus.gain.setTargetAtTime.mockClear();

    await engine.configure(makeAudioSettings({ monitorToHeadphones: false, soundboardToVirtualMic: true }), "cable-device");

    expect(monitorBus.gain.setValueAtTime).toHaveBeenCalledWith(0, context.currentTime);
    expect(monitorBus.gain.setTargetAtTime).not.toHaveBeenCalled();
    expect(monitorBus.gain.value).toBe(0);

    await engine.dispose();
  });

  it("assigns an enabled route's volume directly while its context is suspended", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const context = monitorContext();
    const monitorBus = context.gains[0];
    context.state = "suspended";
    monitorBus.gain.setValueAtTime.mockClear();

    await engine.configure({ ...playbackSettings, soundboardMonitorVolume: 0.6 }, "");

    expect(monitorBus.gain.setValueAtTime).toHaveBeenLastCalledWith(0.6, context.currentTime);
    expect(monitorBus.gain.value).toBe(0.6);

    await engine.dispose();
  });

  it("unmutes an existing both-target monitor voice when monitoring is enabled mid-play", async () => {
    const monitorDisabled = makeAudioSettings({
      micPassthrough: false,
      soundboardToVirtualMic: true,
      monitorToHeadphones: false,
      monitorMicToHeadphones: false,
      soundboardMonitorVolume: 0.7
    });
    const engine = new AudioEngine(monitorDisabled, vi.fn());
    await engine.configure(monitorDisabled, "cable-device");
    await engine.play(makeSound({ outputTarget: "both" }));
    const monitorBus = monitorContext().gains[0];
    const monitorSource = monitorContext().bufferSources[0];

    await engine.configure({ ...monitorDisabled, monitorToHeadphones: true }, "cable-device");

    expect(monitorBus.gain.value).toBe(0.7);
    expect(monitorContext().bufferSources).toEqual([monitorSource]);
    expect(monitorSource.stop).not.toHaveBeenCalled();
    expect(engine.isPlaying("sound-1")).toBe(true);

    await engine.dispose();
  });

  it("unmutes an existing both-target virtual voice when its sink becomes ready", async () => {
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    await engine.play(makeSound({ outputTarget: "both" }));
    const virtualBus = virtualContext().gains[0];
    const virtualSource = virtualContext().bufferSources[0];
    expect(virtualBus.gain.value).toBe(0);

    await engine.configure(dualRouteSettings, "cable-device");

    expect(virtualBus.gain.value).toBe(1);
    expect(virtualContext().bufferSources).toEqual([virtualSource]);
    expect(virtualSource.stop).not.toHaveBeenCalled();
    expect(engine.isPlaying("sound-1")).toBe(true);

    await engine.dispose();
  });
});

describe("AudioEngine solo and retrigger semantics", () => {
  it("restart mode stops the prior voice of the same sound", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const sound = makeSound({ retriggerMode: "restart" });

    await engine.play(sound);
    await engine.play(sound);

    expect(monitorContext().bufferSources).toHaveLength(2);
    // The first voice's gain was slammed to silence; the second still plays.
    const gains = voiceGains(monitorContext());
    expect(gains[0].gain.value).toBeCloseTo(0.0001);
    expect(gains[1].gain.value).toBe(1);
    expect(engine.isPlaying("sound-1")).toBe(true);

    await engine.dispose();
  });

  it("overlap mode stacks voices and stop silences them all", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const sound = makeSound({ retriggerMode: "overlap" });

    await engine.play(sound);
    await engine.play(sound);
    expect(engine.isPlaying("sound-1")).toBe(true);

    const gains = voiceGains(monitorContext());
    expect(gains.map((gain) => gain.gain.value)).toEqual([1, 1]);

    engine.stop("sound-1");
    expect(engine.isPlaying("sound-1")).toBe(false);
    expect(gains.map((gain) => gain.gain.value)).toEqual([0.0001, 0.0001]);

    await engine.dispose();
  });

  it("solo play stops other sounds but not other voices of itself", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());

    await engine.play(makeSound({ id: "other", soloPlay: false }));
    await engine.play(makeSound({ id: "solo", soloPlay: true, retriggerMode: "overlap" }));
    await engine.play(makeSound({ id: "solo", soloPlay: true, retriggerMode: "overlap" }));

    expect(engine.isPlaying("other")).toBe(false);
    expect(engine.isPlaying("solo")).toBe(true);
    const gains = voiceGains(monitorContext());
    // Voice order: other (silenced), solo #1, solo #2 (both still audible).
    expect(gains[0].gain.value).toBeCloseTo(0.0001);
    expect(gains[1].gain.value).toBe(1);
    expect(gains[2].gain.value).toBe(1);

    await engine.dispose();
  });

  it("does not stop an active sound when a solo sound has no live route", async () => {
    const status = vi.fn();
    const engine = new AudioEngine(playbackSettings, status);
    await engine.play(makeSound({ id: "active" }));
    const activeSource = monitorContext().bufferSources[0];
    const statusCallsBeforeTrigger = status.mock.calls.length;

    const started = await engine.play(makeSound({
      id: "muted-solo",
      outputTarget: "virtual",
      soloPlay: true
    }));

    expect(started).toBe(false);
    expect(engine.isPlaying("active")).toBe(true);
    expect(engine.isPlaying("muted-solo")).toBe(false);
    expect(activeSource.stop).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledTimes(statusCallsBeforeTrigger);

    await engine.dispose();
  });

  it("does not stop other sounds or start a voice when the route is disabled while decoding", async () => {
    const status = vi.fn();
    const engine = new AudioEngine(playbackSettings, status);
    await engine.play(makeSound({ id: "active" }));
    const activeSource = monitorContext().bufferSources[0];
    const statusCallsBeforeTrigger = status.mock.calls.length;
    const media = deferred<ArrayBuffer>();
    (window.sounddeck.readMedia as ReturnType<typeof vi.fn>).mockReturnValue(media.promise);

    const pending = engine.play(makeSound({ id: "late-solo", mediaPath: "late.wav", outputTarget: "monitor", soloPlay: true }));
    await engine.configure({ ...playbackSettings, monitorToHeadphones: false }, "");
    media.resolve(new ArrayBuffer(8));
    const started = await pending;

    expect(started).toBe(false);
    expect(engine.isPlaying("late-solo")).toBe(false);
    expect(engine.isPlaying("active")).toBe(true);
    expect(activeSource.stop).not.toHaveBeenCalled();
    expect(monitorContext().bufferSources).toHaveLength(1);
    expect(status).toHaveBeenCalledTimes(statusCallsBeforeTrigger);

    await engine.dispose();
  });

  it("does not stop other sounds when the route is disabled while the contexts resume", async () => {
    const status = vi.fn();
    const engine = new AudioEngine(playbackSettings, status);
    await engine.play(makeSound({ id: "active" }));
    const activeSource = monitorContext().bufferSources[0];
    const statusCallsBeforeTrigger = status.mock.calls.length;
    const resumed = deferred<void>();
    monitorContext().resume.mockReturnValueOnce(resumed.promise);

    const pending = engine.play(makeSound({ id: "late-solo", outputTarget: "monitor", soloPlay: true }));
    await Promise.resolve();
    await engine.configure({ ...playbackSettings, monitorToHeadphones: false }, "");
    resumed.resolve();
    const started = await pending;

    expect(started).toBe(false);
    expect(engine.isPlaying("late-solo")).toBe(false);
    expect(engine.isPlaying("active")).toBe(true);
    expect(activeSource.stop).not.toHaveBeenCalled();
    expect(monitorContext().bufferSources).toHaveLength(1);
    expect(status).toHaveBeenCalledTimes(statusCallsBeforeTrigger);

    await engine.dispose();
  });

  it("does not restart an active sound when its route is no longer live", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const sound = makeSound({ retriggerMode: "restart" });
    await engine.play(sound);
    const activeSource = monitorContext().bufferSources[0];
    await engine.configure({ ...playbackSettings, monitorToHeadphones: false }, "");

    const started = await engine.play(sound);

    expect(started).toBe(false);
    expect(engine.isPlaying(sound.id)).toBe(true);
    expect(monitorContext().bufferSources).toEqual([activeSource]);
    expect(activeSource.stop).not.toHaveBeenCalled();

    await engine.dispose();
  });
});

describe("AudioEngine trim and loop math", () => {
  it("starts playback at the trim window", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());

    await engine.play(makeSound({ trimStartSec: 0.5, trimEndSec: 1.5 }));

    expect(monitorContext().bufferSources[0].start).toHaveBeenCalledWith(0, 0.5, 1);

    await engine.dispose();
  });

  it("clamps trim values to the buffer duration", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());

    // Fake decoded buffers are 2 seconds long.
    await engine.play(makeSound({ trimStartSec: 5, trimEndSec: 9 }));

    expect(monitorContext().bufferSources[0].start).toHaveBeenCalledWith(0, 2, 0.01);

    await engine.dispose();
  });

  it("loops within the trim window without an end time", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());

    await engine.play(makeSound({ loop: true, trimStartSec: 0.5, trimEndSec: 1.5 }));

    const source = monitorContext().bufferSources[0];
    expect(source.loop).toBe(true);
    expect(source.loopStart).toBe(0.5);
    expect(source.loopEnd).toBe(1.5);
    expect(source.start).toHaveBeenCalledWith(0, 0.5);

    await engine.dispose();
  });

  it("wraps the reported position for looping sounds and clamps it otherwise", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    const engine = new AudioEngine(playbackSettings, vi.fn());

    await engine.play(makeSound({ id: "looping", loop: true, trimStartSec: 0.5, trimEndSec: 1.5 }));
    await engine.play(makeSound({ id: "oneshot", trimStartSec: 0.5, trimEndSec: 1.5 }));

    now.mockReturnValue(3200); // 2.2s elapsed on a 1s clip
    expect(engine.getPosition("looping")).toBeCloseTo(0.7);
    expect(engine.getPosition("oneshot")).toBeCloseTo(1.5);
    expect(engine.getPosition("missing")).toBeNull();

    await engine.dispose();
  });

  it("tells playhead subscribers when a voice starts, retriggers, changes speed or stops", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const sound = makeSound({ loop: true, trimStartSec: 0.5, trimEndSec: 1.5, retriggerMode: "restart" });
    let playhead: ReturnType<AudioEngine["getPlayhead"]> = null;
    const unsubscribe = engine.subscribePlayback(() => { playhead = engine.getPlayhead(sound.id); });

    await engine.play(sound);
    expect(playhead).toEqual({ position: 0.5, start: 0.5, end: 1.5, rate: 1, loop: true });

    now.mockReturnValue(1250);
    engine.setSoundEffects(sound.id, normalizeSoundEffects({ pitchEnabled: true, pitchSemitones: 12 }));
    expect(playhead).toEqual({ position: 0.75, start: 0.5, end: 1.5, rate: 2, loop: true });

    await engine.play(sound);
    expect(playhead).toEqual({ position: 0.5, start: 0.5, end: 1.5, rate: 1, loop: true });

    engine.stop(sound.id);
    expect(playhead).toBeNull();

    unsubscribe();
    await engine.play(sound);
    expect(playhead).toBeNull();

    await engine.dispose();
  });
});

describe("AudioEngine reverb overlap", () => {
  function wetSound(id: string, decaySec = 0.5, mix = 0.25) {
    return makeSound({ id, outputTarget: "both", effects: normalizeSoundEffects({ reverb: { enabled: true, decaySec, mix } }) });
  }

  function outputs(context: FakeAudioContext, node: { connections: unknown[] }) {
    return context.gains.filter((gain) => node.connections.includes(gain));
  }

  it("keeps a muted copy quiet if Stop All cancels its scheduled start gain", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const sound = { ...wetSound("tap"), outputTarget: "monitor" as const, volume: 0 };
      const context = monitorContext();
      // Future automation doesn't change the current AudioParam value yet.
      const createGain = context.createGain.bind(context);
      vi.spyOn(context, "createGain").mockImplementation(() => {
        const node = createGain();
        context.gains.at(-1)!.gain.setValueAtTime.mockImplementation((value, time = 0) => {
          if (time <= context.currentTime) node.gain.value = value;
        });
        return node;
      });
      for (let i = 0; i < 4; i++) await engine.play(sound);
      engine.stopAll();
      for (const { gain } of voiceGains(context)) {
        expect(gain.setValueAtTime).toHaveBeenLastCalledWith(0.0001, context.currentTime);
      }
    } finally {
      await engine.dispose();
    }
  });

  it("balances the wet return by each copy's volume and mix on each output", async () => {
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    try {
      await engine.configure(dualRouteSettings, "cable-device");
      for (const id of ["one", "two", "three"]) await engine.play(wetSound(id));
      await engine.configure({ ...dualRouteSettings, monitorDeviceId: "another" }, "new-cable");
      await engine.play(wetSound("four", 0.5, 0.75));
      await engine.play(wetSound("long", 1));
      engine.setSoundVolume("three", 0.4);
      for (const context of [monitorContext(), virtualContext()]) {
        const [, , shared, long] = context.convolvers;
        const [balance] = outputs(context, shared);
        const returns = outputs(context, balance);
        expect(returns.map((wet) => wet.gain.value)).toEqual([0.25, 0.75]);
        expect(returns.map((wet) => outputs(context, wet)[0].gain.value)).toEqual([0.4, 1]);
        expect(balance.gain.value * (0.1 + 0.75)).toBeCloseTo(Math.hypot(0.1, 0.75));
        expect(long.buffer?.duration).toBe(1);
      }

      engine.setSoundEffects("three", wetSound("three", 0.5, 0.5).effects);
      engine.setSoundEffects("four", normalizeSoundEffects({ ...wetSound("four").effects, pitchEnabled: true, pitchSemitones: 2 }));
      for (const context of [monitorContext(), virtualContext()]) {
        const [balance] = outputs(context, context.convolvers[2]);
        expect(balance.gain.value).toBe(1);
        expect(outputs(context, balance).map((wet) => wet.gain.value)).toEqual([0.5]);
        expect(context.bufferSources.some((source) => source.detune.value === 200 && source.connections.includes(context.convolvers[4]))).toBe(true);
      }

      // Flat EQ on the last copy must keep the existing wet envelope and tail.
      const context = monitorContext();
      const shared = context.convolvers[2];
      const [wet] = outputs(context, outputs(context, shared)[0]);
      engine.setSoundEffects("three", normalizeSoundEffects({ ...wetSound("three", 0.5, 0.5).effects, eq: { enabled: true } }));
      expect(shared.connections[0]).toBe(wet);
      expect(wet.gain.value).toBe(0.5);
    } finally {
      await engine.dispose();
    }
  });

  it("keeps independent wet power for fifty synchronized copies", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const sound = { ...wetSound("tap", 0.5, 1), outputTarget: "monitor" as const };
      for (let i = 0; i < 50; i++) await engine.play(sound);
      const context = monitorContext();
      // A one-quantum offset between private and grouped sources can
      // cancel the dry signal even when all taps arrive on the same frame.
      const starts = context.bufferSources.map((source) => source.start.mock.calls[0][0]);
      expect(new Set(starts).size).toBe(1);
      const groups = context.convolvers.slice(2).map((node) => outputs(context, node)[0]);
      expect(groups.map((gain) => gain.connections.length)).toEqual([16, 16, 16]);
      const powers = groups.map((gain) => (gain.gain.value * gain.connections.length) ** 2);
      expect(powers.reduce((sum, power) => sum + power, 2)).toBeCloseTo(50);
    } finally {
      await engine.dispose();
    }
  });

  it("isolates different inputs, live processing and later starts", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const sound = { ...wetSound("tap"), outputTarget: "monitor" as const };
      for (let i = 0; i < 3; i++) await engine.play(sound);
      const context = monitorContext();
      for (const patch of [
        { mediaPath: "other.wav" }, { trimStartSec: 0.1 }, { trimEndSec: 1 }, { playbackRate: 2 },
        { effects: normalizeSoundEffects({ ...sound.effects, eq: { enabled: true } }) }
      ]) await engine.play({ ...sound, ...patch });
      context.currentTime += 0.1;
      await engine.play(sound);
      expect(context.convolvers).toHaveLength(9);
      expect(outputs(context, context.convolvers[2])[0].connections).toHaveLength(1);
    } finally {
      await engine.dispose();
    }
  });

  it("finishes the original wet fade when an input edit arrives during bypass", async () => {
    vi.useFakeTimers();
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const sound = { ...wetSound("tap"), outputTarget: "monitor" as const };
      for (const id of ["one", "two", "three", "four"]) await engine.play({ ...sound, id });
      const context = monitorContext();
      const [balance] = outputs(context, context.convolvers[2]);
      const off = getDefaultSoundEffects();
      engine.setSoundEffects("three", off);
      context.currentTime = 0.15;
      await vi.advanceTimersByTimeAsync(150);
      engine.setSoundEffects("three", { ...off, pitchEnabled: true, pitchSemitones: 2 });
      expect(balance.connections).toHaveLength(2);
      expect(context.convolvers).toHaveLength(3);
      context.currentTime = 0.21;
      await vi.advanceTimersByTimeAsync(60);
      expect(balance.connections).toHaveLength(1);
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps explicit release and replacement modes independent of ringing overlap taps", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const sound = { ...wetSound("tap"), outputTarget: "monitor" as const };
      for (let i = 0; i < 3; i++) await engine.play(sound);
      const context = monitorContext();
      const shared = context.convolvers[2];
      const modes = [
        { soloPlay: true }, { loop: true }, { triggerMode: "hold" },
        { retriggerMode: "stop" }, { retriggerMode: "restart", id: "other" }
      ] as const;
      for (const mode of modes) await engine.play({ ...sound, ...mode });
      // A live mix change must keep these voices on private paths.
      engine.setSoundEffects("tap", wetSound("tap", 0.5, 0.75).effects);
      expect(context.convolvers).toHaveLength(3 + modes.length);
      expect(outputs(context, shared)[0].connections).toHaveLength(1);
    } finally {
      await engine.dispose();
    }
  });

  it("stops one tap or voice independently and reuses freed capacity without moving live taps", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const sound = { ...wetSound("first"), outputTarget: "monitor" as const };
      const first = await engine.play(sound);
      await engine.play(sound);
      await engine.play({ ...sound, id: "other" });
      const context = monitorContext();
      const [one, two, three] = context.convolvers;
      expect(context.convolvers).toHaveLength(3);
      engine.stopVoice(sound.id, first as string);
      await vi.advanceTimersByTimeAsync(21);
      expect(one.connections).toHaveLength(0);
      expect(two.connections).toHaveLength(1);
      expect(three.connections).toHaveLength(1);

      await engine.play({ ...sound, id: "next" });
      expect(context.convolvers).toHaveLength(4);
      engine.stop(sound.id);
      await vi.advanceTimersByTimeAsync(15);
      engine.stop(sound.id);
      await vi.advanceTimersByTimeAsync(6);
      expect(two.connections).toHaveLength(0);
      expect(three.connections).toHaveLength(1);
      expect(context.convolvers[3].connections).toHaveLength(1);
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["playing", "ringing", "stalled"] as const)("waits for shared reverb on Stop All with %s audio", async (phase) => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const sound = { ...wetSound("tap"), outputTarget: "monitor" as const };
      for (let i = 0; i < 6; i++) await engine.play(sound);
      const context = monitorContext();
      const shared = context.convolvers[2];
      let played = 1;
      Object.assign(context, { getOutputTimestamp: () => ({ contextTime: played }) });
      if (phase === "ringing") {
        for (const source of context.bufferSources) source.onended?.();
      }
      context.currentTime = 1;
      engine.stopAll();
      expect(engine.isPlaying(sound.id)).toBe(false);
      for (const convolver of context.convolvers) expect(convolver.connections).toHaveLength(1);

      // Rendering has finished the 30 ms ramp, but the sink still has 20 ms queued.
      context.currentTime = 1.05;
      played = 1.01;
      await vi.advanceTimersByTimeAsync(51);
      expect(shared.connections).toHaveLength(1);
      expect(context.state).toBe("running");

      if (phase === "stalled") {
        // Do not keep a lost output alive indefinitely.
        await vi.advanceTimersByTimeAsync(300);
      } else {
        context.currentTime = 1.09;
        played = 1.05;
        await vi.advanceTimersByTimeAsync(50);
      }
      expect(shared.connections).toHaveLength(0);
      // The output may still have frames queued after the return disconnects.
      if (phase !== "stalled") played = context.currentTime;
      await vi.advanceTimersByTimeAsync(phase === "stalled" ? 300 : 50);
      expect(context.state).toBe("suspended");
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("fades just the stopped copy, including its tail, and retires the input with the last copy", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const sound = { ...wetSound("tap"), outputTarget: "monitor" as const, fadeOutMs: 500 };
      await engine.play(sound);
      await engine.play(sound);
      const third = await engine.play(sound);
      await engine.play(sound);
      const context = monitorContext();
      const shared = context.convolvers[2];
      const input = context.bufferSources.find((source) => source.connections.includes(shared))!;
      const [balance] = outputs(context, shared);
      const [left, right] = outputs(context, balance);
      const [firstVolume] = outputs(context, left);
      const [secondVolume] = outputs(context, right);
      engine.stopVoice("tap", third as string);
      expect(firstVolume.gain.exponentialRampToValueAtTime).toHaveBeenLastCalledWith(0.0001, 0.5);
      expect(secondVolume.gain.value).toBe(1);
      // Halfway through the exponential fade, the first copy is at -40 dB.
      // The survivor should be near solo level already, before disconnection.
      firstVolume.gain.value = 0.01;
      await vi.advanceTimersByTimeAsync(250);
      expect(balance.gain.value * 1.01).toBeCloseTo(Math.hypot(1, 0.01));
      await vi.advanceTimersByTimeAsync(271);
      expect(balance.connections).toEqual([right]);
      expect(balance.gain.value).toBe(1);
      expect(input.connections).toEqual([shared]);

      engine.stopAll();
      expect(secondVolume.gain.exponentialRampToValueAtTime).toHaveBeenLastCalledWith(0.0001, 0.03);
      await engine.play(sound);
      const current = context.convolvers[3];
      await vi.advanceTimersByTimeAsync(51);
      expect(input.connections).toHaveLength(0);
      expect(input.buffer).toBeNull();
      expect(shared.connections).toHaveLength(0);
      expect(current.connections).toHaveLength(1);
      context.bufferSources.find((source) => source.onended)?.onended?.();
      await vi.advanceTimersByTimeAsync(501);
      expect(current.connections).toHaveLength(0);
      expect(context.state).toBe("suspended");
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });
});

describe("AudioEngine fades", () => {
  it.each([
    ["stop", 200, 300], ["stopAll", 200, 30], ["stopAll", 490, 10], ["solo", 200, 30]
  ] as const)("%s preserves a released Hold fade after %i ms, with %i ms remaining", async (stop, elapsedMs, remainingMs) => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    const tracker = new PressTracker();
    try {
      await engine.configure(dualRouteSettings, "cable-device");
      const sound = makeSound({ loop: true, fadeOutMs: 500, outputTarget: "both" });
      await tracker.press("held", (signal) => engine.play(sound, signal, { fresh: true }), (voiceId) => engine.stopVoice(sound.id, voiceId));
      const sources = [monitorContext().bufferSources[0], virtualContext().bufferSources[0]];
      tracker.release("held");
      await vi.advanceTimersByTimeAsync(elapsedMs);
      clock.mockReturnValue(1000 + elapsedMs);
      monitorContext().currentTime = virtualContext().currentTime = elapsedMs / 1000;

      if (stop === "stop") engine.stop(sound.id);
      else if (stop === "stopAll") engine.stopAll();
      else await engine.play(makeSound({ id: "solo", soloPlay: true }));

      for (const context of [monitorContext(), virtualContext()]) {
        expect(voiceGains(context)[0].gain.exponentialRampToValueAtTime).toHaveBeenLastCalledWith(0.0001, (elapsedMs + remainingMs) / 1000);
      }
      for (const source of sources) expect(source.stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(remainingMs + 19);
      for (const source of sources) expect(source.stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      for (const source of sources) {
        expect(source.stop).toHaveBeenCalledOnce();
        expect(source.disconnect).toHaveBeenCalledOnce();
      }
      await vi.advanceTimersByTimeAsync(600);
      for (const source of sources) expect(source.stop).toHaveBeenCalledOnce();
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["stop", "stopAll"] as const)("%s fades a still-held loop before forgetting its press", async (stop) => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const triggers = new SoundTriggers(() => engine, () => null);
    try {
      const sound = makeSound({ triggerMode: "hold", loop: true, fadeOutMs: 500 });
      await triggers.trigger(sound, "held");
      const source = monitorContext().bufferSources[0];
      if (stop === "stop") triggers.stop(sound.id);
      else triggers.stopAll();
      triggers.release("held");
      const fadeMs = stop === "stop" ? 500 : 30;
      expect(voiceGains(monitorContext())[0].gain.exponentialRampToValueAtTime).toHaveBeenLastCalledWith(0.0001, fadeMs / 1000);
      expect(source.stop).not.toHaveBeenCalled();
      expect(engine.isPlaying(sound.id)).toBe(false);
      await vi.advanceTimersByTimeAsync(fadeMs + 21);
      expect(source.stop).toHaveBeenCalledOnce();
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it.each([0, 500])("releases only the press's reverb tail with a %i ms fade", async (fadeOutMs) => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());
    try {
      const sound = makeSound({ fadeOutMs, effects: { ...getDefaultSoundEffects(), reverb: { enabled: true, mix: 0.25, decaySec: 1.5 } } });
      const releasedId = await engine.play(sound, undefined, { fresh: true });
      await engine.play(sound, undefined, { fresh: true });
      await engine.play(sound, undefined, { fresh: true });
      const [released, overlappingTail, held] = monitorContext().bufferSources;
      released.onended?.();
      await vi.advanceTimersByTimeAsync(1400);
      overlappingTail.onended?.();
      const [releasedGain, tailGain, heldGain] = voiceGains(monitorContext());

      engine.stopVoice(sound.id, releasedId as string);
      if (fadeOutMs > 0) expect(releasedGain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(0.0001, fadeOutMs / 1000);
      else expect(releasedGain.gain.setValueAtTime).toHaveBeenLastCalledWith(0.0001, 0);
      expect(tailGain.gain.cancelScheduledValues).not.toHaveBeenCalled();
      expect(heldGain.gain.cancelScheduledValues).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(fadeOutMs + 19);
      expect(released.disconnect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(released.stop).toHaveBeenCalledOnce();
      expect(released.disconnect).toHaveBeenCalledOnce();
      expect(overlappingTail.disconnect).not.toHaveBeenCalled();
      expect(held.stop).not.toHaveBeenCalled();
      expect(engine.isPlaying(sound.id)).toBe(true);
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("fades only the released voice while another held loop keeps playing", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const status = vi.fn();
    const engine = new AudioEngine(playbackSettings, status);
    try {
      const sound = makeSound({ loop: true, retriggerMode: "restart", fadeOutMs: 500 });
      const first = await engine.play(sound, undefined, { fresh: true });
      const second = await engine.play(sound, undefined, { fresh: true });
      expect(first).toEqual(expect.any(String));
      expect(second).not.toBe(first);
      expect(status.mock.lastCall?.[2]).toHaveLength(2);
      engine.stopVoice(sound.id, first as string);
      engine.stopVoice(sound.id, "unknown");
      const [released, held] = monitorContext().bufferSources;
      expect(voiceGains(monitorContext())[0].gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(0.0001, 0.5);
      expect(voiceGains(monitorContext())[1].gain.exponentialRampToValueAtTime).not.toHaveBeenCalled();
      expect(engine.isPlaying(sound.id)).toBe(true);
      expect(status.mock.lastCall?.[2]).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(521);
      expect(released.stop).toHaveBeenCalledOnce();
      expect(held.stop).not.toHaveBeenCalled();
      engine.stopVoice(sound.id, second as string);
      await vi.advanceTimersByTimeAsync(521);
      expect(held.stop).toHaveBeenCalledOnce();
      expect(status).toHaveBeenLastCalledWith("idle", [], []);
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("cancels a held start during decode before it can silence other sounds", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.play(makeSound({ id: "other", soloPlay: false }));
    const media = deferred<ArrayBuffer>();
    (window.sounddeck.readMedia as ReturnType<typeof vi.fn>).mockReturnValue(media.promise);
    const cancellation = new AbortController();
    const pending = engine.play(makeSound({ mediaPath: "late.wav", soloPlay: true }), cancellation.signal, { fresh: true });
    cancellation.abort();
    media.resolve(new ArrayBuffer(8));
    expect(await pending).toBe(false);
    expect(monitorContext().bufferSources).toHaveLength(1);
    expect(engine.isPlaying("other")).toBe(true);
    await engine.dispose();
  });

  it("ramps up from silence when a fade-in is set", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());

    await engine.play(makeSound({ fadeInMs: 500, volume: 0.8 }));

    const gain = voiceGains(monitorContext())[0];
    expect(gain.gain.setValueAtTime).toHaveBeenCalledWith(0.0001, 0);
    expect(gain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(0.8, 0.5);

    await engine.dispose();
  });

  it("fades out on stop and defers stopping the source", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());

    try {
      await engine.play(makeSound({ fadeOutMs: 1000 }));
      const source = monitorContext().bufferSources[0];
      const gain = voiceGains(monitorContext())[0];
      gain.gain.setValueAtTime.mockClear();

      engine.stop("sound-1");

      expect(gain.gain.setValueAtTime).toHaveBeenLastCalledWith(1, 0);
      expect(gain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(0.0001, 1);
      expect(source.stop).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1021);
      expect(source.stop).toHaveBeenCalledTimes(1);
      expect(source.disconnect).toHaveBeenCalled();
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });
});

describe("AudioEngine preview lifecycle", () => {
  it("preserves preview position during live pitch updates without publishing it as soundboard playback", async () => {
    const status = vi.fn();
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    const engine = new AudioEngine(playbackSettings, status);
    const sound = makeSound({ trimStartSec: 0.25, trimEndSec: 1.75 });
    try {
      await engine.previewPlay(sound, 0.5, 1);
      const source = monitorContext().bufferSources[0];
      now.mockReturnValue(1250);
      engine.setSoundEffects("other", normalizeSoundEffects({ pitchEnabled: true, pitchSemitones: 12 }));
      expect(source.detune.value).toBe(0);
      engine.setSoundEffects(sound.id, normalizeSoundEffects({ pitchEnabled: true, pitchSemitones: 12 }));
      expect(engine.getPreviewPosition()).toBe(0.75);
      expect(source.detune.value).toBe(1200);
      now.mockReturnValue(1500);
      expect(engine.getPreviewPosition()).toBe(1.25);
      expect(source.start).toHaveBeenCalledOnce();
      expect(status).not.toHaveBeenCalled();
      expect(engine.isPlaying(sound.id)).toBe(false);

      await engine.previewRestart(sound, 0.5);
      expect(source.stop).toHaveBeenCalledOnce();
      expect(monitorContext().bufferSources[1].start).toHaveBeenCalledWith(0, 0.25, 1.5);
      expect(engine.getPreviewPosition()).toBe(0.25);
    } finally {
      await engine.dispose();
    }
  });

  it("finishes a preview once after its reverb tail and ignores a stale completion after restart", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const sound = makeSound({
      trimStartSec: 0.25,
      trimEndSec: 1.75,
      effects: normalizeSoundEffects({ reverb: { enabled: true, mix: 0.25, decaySec: 0.1 } })
    });
    try {
      await engine.previewPlay(sound, 0.25, 1);
      const staleEnded = monitorContext().bufferSources[0].onended!;
      await engine.previewRestart(sound, 1);
      staleEnded();
      expect(engine.getPreviewPosition()).toBe(0.25);
      const source = monitorContext().bufferSources[1];
      const convolver = monitorContext().convolvers[1];
      const ended = source.onended!;
      now.mockReturnValue(2500);
      ended();
      ended();
      expect(engine.getPreviewPosition()).toBe(1.75);
      expect(convolver.disconnect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(99);
      expect(engine.isPreviewing()).toBe(true);
      expect(monitorContext().state).toBe("running");
      await vi.advanceTimersByTimeAsync(1);
      expect(monitorContext().state).toBe("suspended");
      expect(engine.isPreviewing()).toBe(false);
      expect(engine.getPreviewPosition()).toBe(1.75);
      expect(convolver.disconnect).toHaveBeenCalledOnce();
      expect(source.disconnect).toHaveBeenCalledOnce();
      expect(source.stop).not.toHaveBeenCalled();
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps editor preview audible when soundboard monitoring is disabled", async () => {
    const previewSettings = makeAudioSettings({
      micPassthrough: false,
      soundboardToVirtualMic: false,
      monitorToHeadphones: false,
      monitorMicToHeadphones: false,
      soundboardMonitorVolume: 0.65
    });
    const engine = new AudioEngine(previewSettings, vi.fn());

    await engine.previewPlay(makeSound(), 0, 1);

    const context = monitorContext();
    const [monitorBus, previewBus] = context.gains;
    const previewVoiceGain = context.gains.find((gain) => gain.connections.includes(previewBus));
    expect(context.bufferSources).toHaveLength(1);
    expect(monitorBus.gain.value).toBe(0);
    expect(previewBus.gain.value).toBe(0.65);
    expect(previewBus.connections).toContain(context.destination);
    expect(previewVoiceGain).toBeDefined();

    await engine.dispose();
  });

  it("can pause a pending preview at the requested offset while the monitor resumes", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const resume = deferred<void>();
    monitorContext().resume.mockReturnValueOnce(resume.promise);

    const pending = engine.previewPlay(makeSound(), 0.75, 1);
    expect(engine.isPreviewing()).toBe(true);
    await waitForMockCalls(monitorContext().resume, 1);
    expect(engine.isPreviewing()).toBe(true);
    engine.previewPause();
    expect(engine.isPreviewing()).toBe(false);
    expect(engine.getPreviewPosition()).toBe(0.75);
    resume.resolve();
    await pending;

    expect(monitorContext().bufferSources).toHaveLength(0);
    expect(monitorContext().state).toBe("suspended");
    await engine.dispose();
  });

  it("starts with edits made to the preview while it loads", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const sound = makeSound({ volume: 1 });
    const pending = engine.previewPlay(sound, 0, 1);
    engine.setSoundEffects(sound.id, normalizeSoundEffects({ pitchEnabled: true, pitchSemitones: 12 }));
    engine.setSoundVolume(sound.id, 0.4);
    engine.setSoundEffects("other", undefined);
    await pending;

    const monitor = monitorContext();
    expect(monitor.bufferSources[0].detune.value).toBe(1200);
    expect(monitor.gains.find((gain) => gain.connections.includes(monitor.gains[1]))?.gain.value).toBe(0.4);
    expect(sound.volume).toBe(1);
    await engine.dispose();
  });

  it.each(["decode", "resume"])("clears a failed %s and allows a preview retry", async (stage) => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const failure = new Error(stage);
    if (stage === "decode") decodeContext().decodeAudioData.mockRejectedValueOnce(failure);
    else monitorContext().resume.mockRejectedValueOnce(failure);

    await expect(engine.previewPlay(makeSound(), 0, 1)).rejects.toBe(failure);
    expect(engine.isPreviewing()).toBe(false);
    await engine.previewPlay(makeSound(), 0, 1);
    expect(monitorContext().bufferSources).toHaveLength(1);
    engine.previewPause();
    expect(monitorContext().state).toBe("suspended");
    await engine.dispose();
  });

  it("ignores a late failure from the previous sound while a new preview is loading", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const first = deferred<ArrayBuffer>();
    const second = deferred<ArrayBuffer>();
    vi.mocked(window.sounddeck.readMedia).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const stale = engine.previewPlay(makeSound(), 0, 1);
    const current = engine.previewPlay(makeSound({ id: "next", mediaPath: "next.wav" }), 1, 1);
    first.reject(new Error("missing"));
    await stale;
    expect(engine.isPreviewing()).toBe(true);
    expect(engine.getPreviewPosition()).toBe(1);
    second.resolve(new ArrayBuffer(8));
    await current;
    expect(monitorContext().bufferSources[0].start).toHaveBeenCalledWith(0, 1, 1);
    await engine.dispose();
  });

  it("replaces the playing source when seeking into a new trim range", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.previewPlay(makeSound(), 0, 1);
    const seek = engine.previewSeek(makeSound({ trimStartSec: 1, trimEndSec: 1.5 }), 1.25, true, 1);
    expect(engine.getPreviewPosition()).toBe(1.25);
    await seek;

    const [old, current] = monitorContext().bufferSources;
    expect(old.stop).toHaveBeenCalledOnce();
    expect(current.start).toHaveBeenCalledWith(0, 1.25, 0.25);
    await engine.dispose();
  });

  it("cancels a preview start that resolves after the preview was stopped", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const media = deferred<ArrayBuffer>();
    (window.sounddeck.readMedia as ReturnType<typeof vi.fn>).mockReturnValue(media.promise);

    const pending = engine.previewPlay(makeSound(), 0, 1);
    engine.previewStop();
    media.resolve(new ArrayBuffer(8));
    await pending;

    expect(monitorContext().bufferSources).toHaveLength(0);
    expect(engine.isPreviewing()).toBe(false);

    await engine.dispose();
  });

  it("only stores the offset when seeking while paused", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());

    await engine.previewSeek(makeSound(), 1.2, false, 1);

    expect(monitorContext().bufferSources).toHaveLength(0);
    expect(engine.getPreviewPosition()).toBe(1.2);

    await engine.dispose();
  });

  it("pause keeps the current position for the next play", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    const engine = new AudioEngine(playbackSettings, vi.fn());

    await engine.previewPlay(makeSound(), 0.2, 1);
    now.mockReturnValue(1400);
    engine.previewPause();

    expect(engine.isPreviewing()).toBe(false);
    expect(engine.getPreviewPosition()).toBeCloseTo(0.6);

    await engine.dispose();
  });

  it("applies live per-sound volume changes to the matching preview", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.previewPlay(makeSound({ volume: 0.8 }), 0, 1);
    const previewBus = monitorContext().gains[1];
    const previewGain = monitorContext().gains.find((gain) => gain.connections.includes(previewBus));

    engine.setSoundVolume("sound-1", 0.45);

    expect(previewGain?.gain.cancelScheduledValues).toHaveBeenCalledWith(0);
    expect(previewGain?.gain.setTargetAtTime).toHaveBeenCalledWith(0.45, 0, 0.02);
    expect(previewGain?.gain.value).toBe(0.45);

    await engine.dispose();
  });
});

describe("AudioEngine long clips", () => {
  const long = (patch: Partial<SoundSlot> = {}) => makeSound({ duration: 600, ...patch });
  let closed: ReturnType<typeof vi.fn<() => void>>;
  let openDecoder: MockInstance<typeof ClipDecoder.open>;

  beforeEach(() => {
    closed = vi.fn();
    openDecoder = vi.spyOn(ClipDecoder, "open").mockImplementation(async () => ({
      async *chunks(_region: ClipRegion, rate: number) {
        try {
          while (true) yield { buffer: {} as AudioBuffer, frames: rate };
        } finally {
          closed();
        }
      }
    }) as unknown as ClipDecoder);
  });

  it("plays on every output without reading the whole file", async () => {
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    await engine.configure(dualRouteSettings, "cable");
    expect(await engine.play(long({ outputTarget: "both", trimStartSec: 30, trimEndSec: 90 }))).toEqual(expect.any(String));
    expect(window.sounddeck.readMedia).not.toHaveBeenCalled();
    expect(monitorContext().bufferSources.length).toBeGreaterThan(0);
    expect(virtualContext().bufferSources.length).toBeGreaterThan(0);
    expect(engine.getPosition("sound-1")).toBeGreaterThanOrEqual(30);

    engine.stopAll();
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(2));
    await engine.dispose();
  });

  it("decodes the whole clip when streaming fails, and doesn't try streaming it again", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    openDecoder.mockRejectedValue(new Error("unsupported"));
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.configure(playbackSettings, "");
    expect(await engine.play(long())).toEqual(expect.any(String));
    expect(await engine.play(long())).toEqual(expect.any(String));
    expect(openDecoder).toHaveBeenCalledTimes(1);
    expect(window.sounddeck.readMedia).toHaveBeenCalledTimes(1);
    await engine.dispose();
  });

  it("decodes the whole clip when opening it for streaming gets stuck", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    openDecoder.mockReturnValue(new Promise(() => undefined));
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.configure(playbackSettings, "");
    vi.useFakeTimers();
    const play = engine.play(long());
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    expect(await play).toEqual(expect.any(String));
    expect(window.sounddeck.readMedia).toHaveBeenCalledTimes(1);
    await engine.dispose();
  });

  it("decodes the whole clip once and keeps playing on every output when streaming fails partway", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    openDecoder.mockImplementation(async () => ({
      async *chunks(_region: ClipRegion, rate: number) {
        yield { buffer: {} as AudioBuffer, frames: rate };
        throw new Error("damaged");
      }
    }) as unknown as ClipDecoder);
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    await engine.configure(dualRouteSettings, "cable");
    const sound = long({ outputTarget: "both", trimEndSec: 5 });
    await engine.play(sound);
    await vi.waitFor(() => expect(monitorContext().bufferSources.length + virtualContext().bufferSources.length).toBe(4));
    expect(window.sounddeck.readMedia).toHaveBeenCalledTimes(1);
    expect(engine.isPlaying(sound.id)).toBe(true);
    await engine.dispose();
  });

  describe("with one output finishing before the other", () => {
    const playUntilMonitorEnds = async () => {
      openDecoder.mockImplementation(async () => ({
        async *chunks(_region: ClipRegion, rate: number) {
          yield { buffer: {} as AudioBuffer, frames: rate };
        }
      }) as unknown as ClipDecoder);
      const engine = new AudioEngine(dualRouteSettings, vi.fn());
      await engine.configure(dualRouteSettings, "cable");
      await engine.play(long({ outputTarget: "both", trimEndSec: 1 }));
      await new Promise((resolve) => setTimeout(resolve));
      vi.useFakeTimers();
      monitorContext().bufferSources[0].onended?.();
      return engine;
    };

    it("lets the other one play to the end", async () => {
      const engine = await playUntilMonitorEnds();
      const [other] = virtualContext().bufferSources;
      for (let second = 1; second <= 3; second += 1) {
        virtualContext().currentTime = second;
        await vi.advanceTimersByTimeAsync(1000);
      }
      expect(engine.isPlaying("sound-1")).toBe(true);
      expect(other.stop).not.toHaveBeenCalled();
      other.onended?.();
      expect(engine.isPlaying("sound-1")).toBe(false);
      vi.useRealTimers();
      await engine.dispose();
    });

    it("doesn't wait for an output that has stopped running", async () => {
      const engine = await playUntilMonitorEnds();
      await vi.advanceTimersByTimeAsync(1000);
      expect(engine.isPlaying("sound-1")).toBe(false);
      vi.useRealTimers();
      await engine.dispose();
    });
  });

  it("uses the decoded clip when there already is one", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.configure(playbackSettings, "");
    await engine.preload(long());
    await engine.play(long());
    expect(openDecoder).not.toHaveBeenCalled();
    await engine.dispose();
  });

  describe("in the clip editor", () => {
    let regions: ClipRegion[];

    beforeEach(() => {
      regions = [];
      openDecoder.mockImplementation(async () => ({
        async *chunks(region: ClipRegion, rate: number) {
          regions.push(region);
          try {
            for (let at = region.startSec; at < region.endSec; at += 1) yield { buffer: {} as AudioBuffer, frames: Math.round(Math.min(1, region.endSec - at) * rate) };
          } finally {
            closed();
          }
        },
        waveform: async (_rate: number, buckets: number) => Array(buckets).fill(0.5)
      }) as unknown as ClipDecoder);
    });

    it("previews the trimmed clip from the playhead, once, without reading the whole file", async () => {
      const engine = new AudioEngine(playbackSettings, vi.fn());
      const sound = long({ trimStartSec: 30, trimEndSec: 45, loop: true });
      const starting = engine.previewPlay(sound, 40, 1);
      // Pausable from the start: the editor would otherwise show it as stopped.
      expect(engine.isPreviewing()).toBe(true);
      await starting;
      expect(regions).toEqual([{ startSec: 40, endSec: 45, loop: false }]);
      expect(engine.isPreviewing()).toBe(true);
      expect(engine.getPreviewPosition()).toBeCloseTo(40, 1);
      engine.previewPause();
      expect(engine.isPreviewing()).toBe(false);
      await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));

      // Dropping the playhead on the end plays the last moment, like a decoded clip.
      await engine.previewPlay(sound, 45, 1);
      expect(regions[1]).toEqual({ startSec: 44.99, endSec: 45, loop: false });
      expect(window.sounddeck.readMedia).not.toHaveBeenCalled();
      await engine.dispose();
    });

    it("stops at the end of the clip and lets the output sleep", async () => {
      const engine = new AudioEngine(playbackSettings, vi.fn());
      await engine.previewPlay(long({ trimEndSec: 1 }), 0, 1);
      await new Promise((resolve) => setTimeout(resolve));
      monitorContext().bufferSources.forEach((source) => source.onended?.());
      await vi.waitFor(() => expect(engine.isPreviewing()).toBe(false));
      expect(engine.getPreviewPosition()).toBe(1);
      expect(monitorContext().state).toBe("suspended");
      await engine.dispose();
    });

    it("closes a preview that is paused while it opens, without a sound", async () => {
      const engine = new AudioEngine(playbackSettings, vi.fn());
      const starting = engine.previewPlay(long(), 40, 1);
      engine.previewPause();
      await starting;
      expect(engine.isPreviewing()).toBe(false);
      expect(engine.getPreviewPosition()).toBe(40);
      expect(monitorContext().bufferSources).toHaveLength(0);
      await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
      await engine.dispose();
    });

    it("draws the clip without reading the whole file", async () => {
      const engine = new AudioEngine(playbackSettings, vi.fn());
      expect(await engine.waveform(long(), 120, new AbortController().signal)).toEqual({ duration: 600, peaks: Array(120).fill(0.5) });
      expect(window.sounddeck.readMedia).not.toHaveBeenCalled();
      await engine.dispose();
    });

    it("draws and previews the completely decoded clip when it can't be streamed", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      openDecoder.mockRejectedValue(new Error("unsupported"));
      const engine = new AudioEngine(playbackSettings, vi.fn());
      const { duration, peaks } = await engine.waveform(long(), 120, new AbortController().signal);
      expect([duration, peaks.length]).toEqual([2, 120]);
      await engine.previewPlay(long(), 0.5, 1);
      expect(monitorContext().bufferSources[0].start).toHaveBeenCalledWith(0, 0.5, 1.5);
      expect(window.sounddeck.readMedia).toHaveBeenCalledTimes(1);
      await engine.dispose();
    });

    it("doesn't fall back to a complete decode when the editor closes", async () => {
      const engine = new AudioEngine(playbackSettings, vi.fn());
      const editor = new AbortController();
      const drawing = engine.waveform(long(), 120, editor.signal);
      editor.abort();
      await expect(drawing).rejects.toThrow();
      expect(window.sounddeck.readMedia).not.toHaveBeenCalled();
      await engine.play(long());
      expect(openDecoder).toHaveBeenCalledTimes(1);
      await engine.dispose();
    });
  });

  describe("after a cut", () => {
    const cut = (duration: number) => long({ mediaPath: "/media/cut.mp3", duration });

    it("checks all of a long clip without decoding it into memory", async () => {
      const waveform = vi.fn(async (_rate: number, buckets: number) => Array(buckets).fill(0.5));
      openDecoder.mockImplementation(async () => ({ duration: () => 299.99, waveform }) as unknown as ClipDecoder);
      const engine = new AudioEngine(playbackSettings, vi.fn());
      expect(await engine.inspect(cut(300))).toEqual({ duration: 299.99, peaks: Array(48).fill(0.5) });
      // The length has to come from the new file, not from the requested cut.
      expect(openDecoder).toHaveBeenCalledWith("/media/cut.mp3", undefined);
      expect(window.sounddeck.readMedia).not.toHaveBeenCalled();
      await engine.dispose();
    });

    it.each(["opening it", "decoding it"])("leaves the verdict to a complete decode when %s fails", async (step) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const failed = async () => { throw new Error("damaged"); };
      openDecoder.mockImplementation(step === "opening it" ? failed : async () => ({ duration: () => 300, waveform: failed }) as unknown as ClipDecoder);
      const engine = new AudioEngine(playbackSettings, vi.fn());
      const { duration, peaks } = await engine.inspect(cut(300));
      expect([duration, peaks.length]).toEqual([2, 48]);

      vi.mocked(window.sounddeck.readMedia).mockRejectedValueOnce(new Error("unreadable"));
      await expect(engine.inspect({ ...cut(300), mediaPath: "/media/other.mp3" })).rejects.toThrow("unreadable");
      await engine.dispose();
    });

    it("decodes a short clip completely, ready to play", async () => {
      const engine = new AudioEngine(playbackSettings, vi.fn());
      expect((await engine.inspect(cut(30))).duration).toBe(2);
      expect(openDecoder).not.toHaveBeenCalled();
      await engine.dispose();
    });
  });

  it("keeps the original file after a permanent cut until the last streaming pad stops", async () => {
    const remove = vi.fn(async () => ({ ok: true }));
    window.sounddeck.deleteMedia = remove;
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const sound = long();
    await engine.play(sound);
    const first = monitorContext().bufferSources[0];
    const second = engine.play({ ...sound, id: "other" });
    engine.deleteAfterCut(sound.mediaPath);
    await second;
    expect(remove).not.toHaveBeenCalled();
    engine.stop(sound.id);
    await vi.waitFor(() => expect(first.stop).toHaveBeenCalled());
    expect(remove).not.toHaveBeenCalled();
    engine.stop("other");
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith(sound.mediaPath));
    expect(window.sounddeck.readMedia).not.toHaveBeenCalled();
    await engine.dispose();
    expect(remove).toHaveBeenCalledOnce();
  });

  it("closes the clip without a sound when the press is cancelled while it opens", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    await engine.configure(playbackSettings, "");
    const cancellation = new AbortController();
    const play = engine.play(long(), cancellation.signal);
    cancellation.abort();
    expect(await play).toBe(false);
    await vi.waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    expect(monitorContext().bufferSources).toHaveLength(0);
    expect(monitorContext().state).toBe("suspended");
    await engine.dispose();
  });
});

describe("AudioEngine lifecycle and cache", () => {
  it("keeps idle outputs suspended through sink selection and decoding, and resumes only the targeted output", async () => {
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    const sound = makeSound({ outputTarget: "virtual" });
    await engine.configure(dualRouteSettings, "cable-device");
    await engine.preload(sound);
    expect(monitorContext().state).toBe("suspended");
    expect(virtualContext().state).toBe("suspended");

    await engine.play(sound);
    expect(monitorContext().state).toBe("suspended");
    expect(virtualContext().state).toBe("running");
    virtualContext().bufferSources[0].onended!();
    await vi.waitFor(() => expect(virtualContext().state).toBe("suspended"));

    await engine.previewPlay(sound, 0, 1);
    expect(monitorContext().state).toBe("running");
    expect(virtualContext().state).toBe("suspended");
    engine.previewPause();
    expect(monitorContext().state).toBe("suspended");
    await engine.dispose();
  });

  it("waits for the last rendered frame and cancels a pending suspend on replay", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const context = monitorContext();
    let played = 0.02;
    Object.assign(context, { getOutputTimestamp: () => ({ contextTime: played }) });
    const sound = makeSound({ outputTarget: "monitor" });
    try {
      await engine.play(sound);
      context.currentTime = 0.06;
      context.bufferSources[0].onended!();
      await vi.advanceTimersByTimeAsync(10);
      expect(engine.isPlaying(sound.id)).toBe(false);
      expect(context.state).toBe("running");

      await engine.play(sound);
      played = 0.06;
      await vi.advanceTimersByTimeAsync(300);
      expect(context.state).toBe("running");

      context.currentTime = 0.12;
      context.bufferSources[1].onended!();
      await vi.advanceTimersByTimeAsync(25);
      expect(context.state).toBe("running");
      context.currentTime = 0.16;
      played = 0.12;
      await vi.advanceTimersByTimeAsync(50);
      expect(context.state).toBe("suspended");
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["finished", "stalled"])("lets the slower output render its own ending before draining (%s)", async (result) => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    try {
      await engine.configure(dualRouteSettings, "cable-device");
      const monitor = monitorContext();
      const cable = virtualContext();
      let played = 0.03;
      Object.assign(cable, { getOutputTimestamp: () => ({ contextTime: played }) });
      const sound = makeSound({ outputTarget: "both" });
      await engine.play(sound);
      monitor.currentTime = 0.064;
      cable.currentTime = 0.053;
      monitor.bufferSources[0].onended!();
      await vi.advanceTimersByTimeAsync(10);
      expect(engine.isPlaying(sound.id)).toBe(false);
      expect(cable.bufferSources[0].stop).not.toHaveBeenCalled();

      if (result === "finished") {
        cable.currentTime = 0.064;
        cable.bufferSources[0].onended!();
        played = 0.053;
        await vi.advanceTimersByTimeAsync(25);
        expect(cable.state).toBe("running");
        played = 0.064;
        await vi.advanceTimersByTimeAsync(20);
      } else {
        await vi.advanceTimersByTimeAsync(550);
      }
      expect(cable.bufferSources[0].disconnect).toHaveBeenCalledOnce();
      expect(cable.state).toBe("suspended");
      expect(monitor.state).toBe("suspended");
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("keeps the compressor and limiter connected after the slower source ends", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    try {
      await engine.configure(dualRouteSettings, "cable-device");
      const effects = getDefaultSoundEffects();
      effects.compressor.enabled = effects.limiter.enabled = true;
      await engine.play(makeSound({ outputTarget: "both", effects }));
      virtualContext().bufferSources[0].onended!();
      await vi.advanceTimersByTimeAsync(30);
      monitorContext().bufferSources[0].onended!();
      await vi.advanceTimersByTimeAsync(11);
      expect(monitorContext().state).toBe("running");
      expect(monitorContext().bufferSources[0].disconnect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20);
      expect(monitorContext().state).toBe("suspended");
      expect(virtualContext().state).toBe("suspended");
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("bounds the wait for an output whose playback timestamp stops advancing", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const context = monitorContext();
    Object.assign(context, { getOutputTimestamp: () => ({ contextTime: 0 }) });
    try {
      await engine.play(makeSound({ outputTarget: "monitor" }));
      context.currentTime = 0.06;
      context.bufferSources[0].onended!();
      await vi.advanceTimersByTimeAsync(249);
      expect(context.state).toBe("running");
      // The first 20 ms check after the 250 ms deadline must end the wait.
      await vi.advanceTimersByTimeAsync(11);
      expect(context.state).toBe("suspended");
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("drains Stop All independently across a sink switch and cancels pending work on disposal", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const engine = new AudioEngine(dualRouteSettings, vi.fn());
    try {
      await engine.configure(dualRouteSettings, "cable-device");
      const monitor = monitorContext();
      const cable = virtualContext();
      let played = 0.02;
      Object.assign(monitor, { getOutputTimestamp: () => ({ contextTime: played }) });
      Object.assign(cable, { getOutputTimestamp: () => ({ contextTime: 0 }) });
      await engine.play(makeSound({ outputTarget: "both" }));
      engine.stopAll();
      monitor.currentTime = cable.currentTime = 0.05;
      await vi.advanceTimersByTimeAsync(51);
      expect(monitor.state).toBe("running");
      expect(cable.state).toBe("running");

      await engine.configure({ ...dualRouteSettings, monitorDeviceId: "replacement" }, "cable-device");
      engine.stopAll();
      played = 0.05;
      await vi.advanceTimersByTimeAsync(20);
      expect(monitor.sinkId).toBe("replacement");
      expect(monitor.state).toBe("suspended");
      expect(cable.state).toBe("running");

      await engine.dispose();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(300);
      expect(cable.state).toBe("closed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("dispose closes all contexts and makes configure a no-op", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const monitor = monitorContext();

    await engine.dispose();

    expect(FakeAudioContext.instances.map((context) => context.close.mock.calls.length)).toEqual([1, 1]);
    await engine.configure(playbackSettings, "cable-device");
    expect(monitor.setSinkId).not.toHaveBeenCalled();

    await engine.dispose();
  });

  it("caches decoded buffers by media path across sounds until invalidated", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());

    await engine.play(makeSound({ id: "a", mediaPath: "shared.wav" }));
    await engine.play(makeSound({ id: "b", mediaPath: "shared.wav" }));
    expect(decodeContext().decodeAudioData).toHaveBeenCalledTimes(1);

    engine.invalidate("shared.wav");
    await engine.play(makeSound({ id: "a", mediaPath: "shared.wav" }));
    expect(decodeContext().decodeAudioData).toHaveBeenCalledTimes(2);

    await engine.dispose();
  });

  it.each(["cut.wav", "original.wav"])("computes fresh waveform peaks when a slot uses decoded media at %s", async (mediaPath) => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const sound = makeSound({ mediaPath: "original.wav" });
    const original = await engine.preload(sound);
    const replacement = new FakeAudioBuffer(1, 120);
    replacement.getChannelData(0).fill(1);
    decodeContext().decodeAudioData.mockResolvedValueOnce(replacement as unknown as AudioBuffer);

    expect(makeWaveform(original, 120)).toEqual(Array(120).fill(0));

    // A cut gets a new path. Reusing a path requires invalidating its decode first.
    if (mediaPath === sound.mediaPath) engine.invalidate(sound.mediaPath);
    const decoded = await engine.preload({ ...sound, mediaPath });

    expect(makeWaveform(decoded, 120)).toEqual(Array(120).fill(1));
    expect(makeWaveform(original, 120)).toEqual(Array(120).fill(0));

    await engine.dispose();
  });

  it("reports playing and idle states through the status callback", async () => {
    const status = vi.fn();
    const engine = new AudioEngine(playbackSettings, status);

    await engine.play(makeSound());
    expect(status).toHaveBeenLastCalledWith("playing", ["sound-1"], [expect.objectContaining({ soundId: "sound-1", duration: 2, loop: false })]);

    monitorContext().bufferSources[0].onended?.();
    expect(status).toHaveBeenLastCalledWith("idle", [], []);

    await engine.dispose();
  });

  it("reads and decodes a file once when two sounds sharing it start together", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());

    await Promise.all(["a", "b"].map((id) => engine.play(makeSound({ id, mediaPath: "shared.wav" }))));

    expect(window.sounddeck.readMedia).toHaveBeenCalledTimes(1);
    expect(decodeContext().decodeAudioData).toHaveBeenCalledTimes(1);
    expect(monitorContext().bufferSources).toHaveLength(2);
    await engine.dispose();
  });

  it("keeps a clip ready for repeat playback when another decode finishes during output startup", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());
    const sound = makeSound({ mediaPath: "a.wav" });
    const resume = deferred<void>();
    monitorContext().resume.mockReturnValueOnce(resume.promise);
    // Simulate two clips that can't fit together without allocating the samples.
    decodeContext().decodeAudioData.mockImplementation(async () =>
      ({ duration: 2000, length: 96000000, numberOfChannels: 2 }) as AudioBuffer
    );
    const starting = engine.play(sound);
    await waitForMockCalls(monitorContext().resume, 1);
    await engine.preload(makeSound({ mediaPath: "b.wav" }));
    resume.resolve();
    await starting;
    await engine.play(sound);

    expect(decodeContext().decodeAudioData).toHaveBeenCalledTimes(2);
    await engine.dispose();
  });

  it.each(["voice", "loop", "preview"])("holds decoded audio through a stopped %s's fade, then lets go of it", async (kind) => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    try {
      const engine = new AudioEngine(playbackSettings, vi.fn());
      const sound = makeSound({ loop: kind === "loop", fadeOutMs: 200 });
      if (kind === "preview") await engine.previewPlay(sound, 0, 1);
      else await engine.play(sound);
      const source = monitorContext().bufferSources[0];
      expect(source.buffer).not.toBeNull();

      if (kind === "preview") engine.previewStop();
      else {
        engine.stop(sound.id);
        vi.advanceTimersByTime(200);
        expect(source.buffer).not.toBeNull();
        vi.advanceTimersByTime(20);
      }
      expect(source.buffer).toBeNull();
      await engine.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports every overlapping voice with an epoch timestamp and effective trimmed duration", async () => {
    const status = vi.fn();
    const engine = new AudioEngine(playbackSettings, status);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    const sound = makeSound({ retriggerMode: "overlap", trimStartSec: 0.25, trimEndSec: 1.75, playbackRate: 2, loop: true });
    await engine.play(sound);
    clock.mockReturnValue(1700000000200);
    await engine.play(sound);

    expect(status.mock.lastCall?.[2]).toEqual([
      { soundId: "sound-1", startedAt: 1700000000000, duration: 0.75, loop: true },
      { soundId: "sound-1", startedAt: 1700000000200, duration: 0.75, loop: true }
    ]);
    engine.stop("sound-1");
    expect(status.mock.lastCall?.[2]).toEqual([]);
    await engine.dispose();
  });

  it("removes only the completed overlapping voice from control state across both routes", async () => {
    vi.useFakeTimers();
    window.setTimeout = setTimeout;
    window.clearTimeout = clearTimeout;
    const status = vi.fn();
    const engine = new AudioEngine(dualRouteSettings, status);
    const epoch = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    const sound = makeSound({ outputTarget: "both", effects: normalizeSoundEffects({
      reverb: { enabled: true, mix: 0.25, decaySec: 0.1 }
    }) });
    try {
      await engine.configure(dualRouteSettings, "cable-device");
      await engine.play(sound);
      epoch.mockReturnValue(1700000000200);
      await engine.play(sound);
      expect(status.mock.lastCall?.[2]).toHaveLength(2);

      monitorContext().bufferSources[0].onended!();
      const notifications = status.mock.calls.length;
      virtualContext().bufferSources[0].onended!();
      expect(status).toHaveBeenCalledTimes(notifications);
      expect(status).toHaveBeenLastCalledWith("playing", [sound.id], [
        { soundId: sound.id, startedAt: 1700000000200, duration: 2, loop: false }
      ]);
      expect(engine.isPlaying(sound.id)).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(monitorContext().bufferSources[0].disconnect).toHaveBeenCalledOnce();
      expect(virtualContext().bufferSources[0].disconnect).toHaveBeenCalledOnce();
      expect(monitorContext().bufferSources[1].disconnect).not.toHaveBeenCalled();
      expect(virtualContext().state).toBe("running");

      engine.stopAll();
      expect(virtualContext().state).toBe("running");
      expect(status).toHaveBeenLastCalledWith("idle", [], []);
      await vi.advanceTimersByTimeAsync(50);
      expect(monitorContext().bufferSources[1].stop).toHaveBeenCalledOnce();
      expect(virtualContext().bufferSources[1].stop).toHaveBeenCalledOnce();
      expect(virtualContext().state).toBe("suspended");
    } finally {
      await engine.dispose();
      vi.useRealTimers();
    }
  });

  it("rebases each overlapping voice independently through repeated live pitch changes", async () => {
    const status = vi.fn();
    const engine = new AudioEngine(playbackSettings, status);
    const epoch = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    const now = vi.spyOn(performance, "now").mockReturnValue(1000);
    const sound = makeSound({ loop: true, trimStartSec: 0.25, trimEndSec: 1.75 });
    try {
      await engine.play(sound);
      now.mockReturnValue(1200);
      epoch.mockReturnValue(1700000000200);
      await engine.play(sound);
      now.mockReturnValue(1400);
      epoch.mockReturnValue(1700000000400);
      engine.setSoundEffects(sound.id, normalizeSoundEffects({ pitchEnabled: true, pitchSemitones: 12 }));
      expect(status.mock.lastCall?.[2]).toEqual([
        { soundId: sound.id, startedAt: 1700000000200, duration: 0.75, loop: true },
        { soundId: sound.id, startedAt: 1700000000300, duration: 0.75, loop: true }
      ]);
      expect(engine.getPosition(sound.id)).toBeCloseTo(0.45);

      now.mockReturnValue(1600);
      epoch.mockReturnValue(1700000000600);
      engine.setSoundEffects(sound.id, undefined);
      expect(status.mock.lastCall?.[2]).toEqual([
        { soundId: sound.id, startedAt: 1699999999800, duration: 1.5, loop: true },
        { soundId: sound.id, startedAt: 1700000000000, duration: 1.5, loop: true }
      ]);
      expect(engine.getPosition(sound.id)).toBeCloseTo(0.85);
      expect(monitorContext().bufferSources.map((source) => source.detune.value)).toEqual([0, 0]);
      for (const source of monitorContext().bufferSources) expect(source.start).toHaveBeenCalledOnce();
    } finally {
      await engine.dispose();
    }
  });

  it("updates effective duration and preserves progress when live pitch changes playback speed", async () => {
    const status = vi.fn();
    const engine = new AudioEngine(playbackSettings, status);
    const epoch = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(1000);
    const sound = makeSound({ trimStartSec: 0.25, trimEndSec: 1.75, playbackRate: 2 });
    await engine.play(sound);
    monotonic.mockReturnValue(1250);
    epoch.mockReturnValue(1700000000250);
    engine.setSoundEffects(sound.id, { ...sound.effects!, pitchEnabled: true, pitchSemitones: 12 });

    const voice = status.mock.lastCall?.[2][0];
    expect(voice.duration).toBe(0.375);
    expect(voice.startedAt).toBe(1700000000125);
    expect((Date.now() - voice.startedAt) / (voice.duration * 1000)).toBeCloseTo(1 / 3);
    await engine.dispose();
  });

  it("applies live per-sound volume changes to active voices", async () => {
    const engine = new AudioEngine(playbackSettings, vi.fn());

    await engine.play(makeSound());
    engine.setSoundVolume("sound-1", 0.5);

    expect(voiceGains(monitorContext())[0].gain.value).toBe(0.5);

    await engine.dispose();
  });
});
