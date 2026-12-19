import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioSettings, DirectMicConfig, DirectMicInput, DirectMicOutput, DirectMicStatus } from "../types";
import { AudioEngine } from "./audioEngine";
import { SoundTriggers } from "./soundTriggers";
import { createMicFilter } from "./micFilters";
import {
  FakeAudioContext, FakeAudioWorkletNode, FakeGainNode, FakeOfflineAudioContext, FakeWorker,
  deferred, fakeStream, makeAudioSettings, makeSound, waitForMockCalls
} from "./testing/webAudioFakes";

const mic = "{0.0.1.00000000}.{12345678-abcd-4321-9898-123456789abc}";
const ref = "{0.0.0.00000000}.{98765432-abcd-4321-9898-123456789abc}";
const clip = makeSound({ outputTarget: "virtual", loop: true });
const active: DirectMicStatus = { state: "active", endpointId: mic, listening: true, echoCancellation: "disabled" };
const off: DirectMicStatus = { ...active, state: "off", endpointId: "", listening: false };
const waiting: DirectMicStatus = { ...active, state: "waiting", listening: false };

function direct(patch: Partial<AudioSettings> = {}) {
  return makeAudioSettings({ virtualBackend: "windows-apo", directMicEndpointId: mic, ...patch });
}

let dispose: () => Promise<void>;

function setup(initial = direct(), status = active) {
  const inputs = new Set<(packet: DirectMicInput) => void>();
  const statuses = new Set<(status: DirectMicStatus) => void>();
  const configure = vi.fn(async (config: DirectMicConfig): Promise<DirectMicStatus> =>
    config.active ? { ...status, endpointId: config.endpointId } : off);
  const send = vi.fn((_packet: DirectMicOutput) => {});
  const browser = fakeStream();
  const getUserMedia = vi.fn(async () => browser.stream);
  const assets = vi.fn(async () => ({ wasm: new ArrayBuffer(8), model: new ArrayBuffer(8) }));
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("window", {
    setTimeout, clearTimeout,
    sounddeck: {
      readMedia: vi.fn(async () => new ArrayBuffer(8)),
      getNoiseSuppressionAssets: assets,
      getPlatformSync: () => "win32",
      configureDirectMic: configure,
      onDirectMicAudio: (callback: (packet: DirectMicInput) => void) => {
        inputs.add(callback);
        return () => inputs.delete(callback);
      },
      onDirectMicStatus: (callback: (status: DirectMicStatus) => void) => {
        statuses.add(callback);
        return () => statuses.delete(callback);
      },
      sendDirectMicAudio: send
    }
  });
  const processing = vi.fn();
  const engine = new AudioEngine(initial, vi.fn(), processing);
  dispose = async () => {
    const calls = configure.mock.calls.length;
    await engine.dispose();
    expect(inputs.size + statuses.size).toBe(0);
    expect(configure).toHaveBeenCalledTimes(calls); // a reload must never restore the raw mic
  };
  const [headphones, board] = FakeAudioContext.instances;
  return {
    engine, configure, send, browser, getUserMedia, assets, processing, headphones, board,
    status(value: DirectMicStatus) {
      for (const callback of statuses) callback(value);
    },
    input(sequence: number, generation = 1, samples = new Float32Array(960).fill(0.125), receivedAtMs?: number) {
      for (const callback of inputs) callback({ sequence, generation, samples, receivedAtMs });
    }
  };
}

async function start(settings = direct(), status = active) {
  const fixture = setup(settings, status);
  await fixture.engine.configure(settings, "obsolete-cable");
  return { ...fixture, graph: FakeAudioContext.instances[2] };
}

function tap(context: FakeAudioContext) {
  return [...context.workletNodes].reverse().find((node) => node.name === "sounddeck-direct-return")!;
}

// A fake graph cannot run the real filters. Return a known graph sample for
// this request, independently for each clock and in arbitrary arrival order.
function completion(node: FakeAudioWorkletNode, sample: number) {
  const { id } = node.port.postMessage.mock.lastCall![0] as { id: number };
  const respond = node.port.onmessage!;
  return () => respond({ data: { id, samples: new Float32Array(960).fill(sample) } } as MessageEvent);
}

function expectOutput(result: DirectMicOutput, sequence: number, voice: number, clips: number) {
  expect(result.sequence).toBe(sequence);
  expect(result.voice.length).toBe(960);
  expect(result.clips.length).toBe(960);
  expect(result.voice.every((value) => value === voice)).toBe(true);
  expect(result.clips.every((value) => value === clips)).toBe(true);
}

describe("AudioEngine direct microphone", () => {
  beforeEach(() => {
    FakeAudioContext.instances = [];
    FakeWorker.instances = [];
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("OfflineAudioContext", FakeOfflineAudioContext);
    vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
    vi.stubGlobal("Worker", FakeWorker);
  });

  afterEach(async () => {
    await dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("uses only native input and terminal return taps, leaving bypass, recording and preview local", async () => {
    const settings = direct({
      monitorMicToHeadphones: true, micVirtualVolume: 0.625, soundboardVirtualVolume: 0.75,
      echoCancellationEnabled: true, directMicReferenceId: ref, micChain: [createMicFilter("gain")]
    });
    const { engine, configure, processing, getUserMedia, headphones, board, graph, input, send } =
      await start(settings, { ...active, echoCancellation: "active" });
    expect(configure).toHaveBeenCalledExactlyOnceWith({
      active: true, endpointId: mic, referenceId: ref, capture: true, voice: true, clips: true,
      echoCancellation: true, lease: true
    });
    expect(engine.getDeviceStatus().microphone).toEqual({ state: "selected", requestedDeviceId: mic, activeDeviceId: mic });
    expect(processing).toHaveBeenLastCalledWith(expect.objectContaining({ echoCancellation: "active", filterChain: "active" }));
    expect(board.setSinkId).not.toHaveBeenCalled();
    expect(board.gains[0].connections).not.toContain(board.destination);
    expect(board.gains[0].gain.value).toBe(0.75);
    expect(graph.mediaSources).toHaveLength(0);
    expect(graph.gains.find((gain) => gain.connections.includes(tap(graph)))?.gain.value).toBe(0.625);
    expect([tap(graph), tap(board)].every((node) => node.options?.numberOfOutputs === 0)).toBe(true);
    const recording = await engine.acquireProcessedMic();
    expect(headphones.mediaSources[0].stream).toBe(recording.stream);
    engine.setMonitorBypass(true);
    const [processed, raw] = headphones.mediaSources;
    expect((processed.connections[0] as FakeGainNode).gain.value).toBe(0);
    expect((raw.connections[0] as FakeGainNode).gain.value).toBe(1);
    expect(raw.stream).not.toBe(recording.stream);
    await engine.previewPlay(clip, 0, 1);
    expect(headphones.bufferSources).toHaveLength(1);
    expect(board.bufferSources).toHaveLength(0);
    await engine.play(clip);
    input(12);
    const voice = completion(tap(graph), 0.125);
    const clips = completion(tap(board), -0.25);
    clips();
    expect(send).not.toHaveBeenCalled();
    voice();
    expectOutput(send.mock.calls[0][0], 12, 0.125, -0.25);
    expect(getUserMedia).not.toHaveBeenCalled();
    recording.release();
  });

  it("allows a browser mic only for local use before setup and keeps a recorder across selection", async () => {
    const { engine, getUserMedia, browser, configure, board } = await start(direct({ directMicEndpointId: "" }));
    const stopMeters = engine.subscribeMicMeters(() => undefined);
    await Promise.resolve();
    expect(getUserMedia).not.toHaveBeenCalled();
    stopMeters();
    expect(configure).not.toHaveBeenCalled();
    expect(await engine.play(clip)).toBe(false);
    const first = await engine.acquireProcessedMic();
    expect(getUserMedia).toHaveBeenCalledOnce();
    await engine.configure(direct(), "");
    browser.endTrack();
    expect(browser.track.stop).toHaveBeenCalledOnce();
    const second = await engine.acquireProcessedMic();
    expect(second.stream).toBe(first.stream);
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(board.mediaSources).toHaveLength(0);
    first.release();
    second.release();
  });

  it("ignores cable demand, starts on listener activity and releases idle mic processing", async () => {
    const { engine, configure, status, getUserMedia, board } = setup(direct(), waiting);
    await engine.setCableCaptureDemand(false);
    await engine.configure(direct(), "");
    expect(configure).toHaveBeenCalledWith(expect.objectContaining({ lease: false, capture: true, voice: true }));
    expect(engine.getDeviceStatus().microphone.state).toBe("closed");
    expect(board.state).toBe("suspended");
    status(active);
    await vi.waitFor(() => expect(engine.getDeviceStatus().microphone.state).toBe("selected"));
    const graph = FakeAudioContext.instances[2];
    await engine.setCableCaptureDemand(true);
    await engine.setCableCaptureDemand(false);
    expect(graph.close).not.toHaveBeenCalled();
    status(waiting);
    expect(graph.close).toHaveBeenCalledOnce();
    expect(board.state).toBe("suspended");
    await engine.configure(direct({ micPassthroughAlwaysOn: true }), "");
    expect(configure).toHaveBeenLastCalledWith(expect.objectContaining({ capture: true, lease: true }));
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("holds one native lease for metering and recording, waiting for the effect to wake", async () => {
    vi.useFakeTimers();
    const { engine, configure, status, getUserMedia } = await start(direct({ micPassthrough: false, soundboardToVirtualMic: false }), waiting);
    expect(configure).toHaveBeenCalledWith(expect.objectContaining({ active: true, capture: false, voice: false, clips: false, lease: false }));
    const open = engine.acquireProcessedMic();
    const recordingStarted = vi.fn();
    void open.then(recordingStarted);
    const meter = vi.fn();
    const stopMeter = engine.subscribeMicMeters(meter);
    await vi.advanceTimersByTimeAsync(100);
    expect(recordingStarted).not.toHaveBeenCalled();
    expect(configure).toHaveBeenCalledTimes(2);
    expect(configure).toHaveBeenLastCalledWith(expect.objectContaining({ capture: true, voice: false, lease: true }));
    status(active);
    const recording = await open;
    await vi.advanceTimersByTimeAsync(40);
    expect(meter).toHaveBeenLastCalledWith(expect.objectContaining({ inputDb: -100, outputDb: -100 }));
    stopMeter();
    recording.release();
    recording.release();
    await vi.advanceTimersByTimeAsync(1);
    expect(configure).toHaveBeenCalledTimes(3);
    expect(configure).toHaveBeenLastCalledWith(expect.objectContaining({ capture: false, lease: false }));
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("waits for a newer send configuration while a recording lease is opening", async () => {
    const settings = direct({ micPassthrough: false });
    const { engine, configure } = await start(settings);
    const opening = deferred<DirectMicStatus>();
    const replacement = deferred<DirectMicStatus>();
    configure.mockReturnValueOnce(opening.promise).mockReturnValueOnce(replacement.promise);
    const recording = engine.acquireProcessedMic();
    const update = engine.configure({ ...settings, soundboardVirtualMuted: true }, "");
    expect(configure).toHaveBeenLastCalledWith(expect.objectContaining({ clips: false, lease: true, capture: true }));
    opening.resolve(waiting);
    const settled = vi.fn();
    void recording.then(settled, settled);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).not.toHaveBeenCalled();
    replacement.resolve(active);
    await update;
    const lease = await recording;
    expect(lease.stream).toBeTruthy();
    lease.release();
  });

  it("preserves in-flight voice and clips as listeners leave and join a monitoring lease", async () => {
    const { input, status, board, send, graph } = await start(direct({ monitorMicToHeadphones: true }));
    for (const [sequence, listening] of [false, true].entries()) {
      input(sequence);
      const voice = completion(tap(graph), 0.5);
      const clips = completion(tap(board), -0.25);
      (listening ? clips : voice)();
      status({ ...active, listening });
      (listening ? voice : clips)();
      expectOutput(send.mock.calls[sequence][0], sequence, 0.5, -0.25);
    }
  });

  it("does not feed a local capture lease or send old packets while waiting for a listener", async () => {
    const { input, status, board, send, graph } = await start(direct({ monitorMicToHeadphones: true }));
    input(0);
    const oldVoice = completion(tap(graph), 1);
    const oldClips = completion(tap(board), 1);
    status(waiting);
    input(1);
    oldVoice();
    oldClips();
    expect(tap(graph).port.postMessage.mock.lastCall?.[0]).toBeNull();
    expect(send).toHaveBeenCalledOnce();
    expectOutput(send.mock.lastCall![0], 1, 0, 0);
    status(active);
    input(2);
    completion(tap(graph), 0.125)();
    completion(tap(board), -0.125)();
    expectOutput(send.mock.lastCall![0], 2, 0.125, -0.125);
  });

  it("plays clips alone without opening the mic and respects virtual send mute and zero volume", async () => {
    const settings = direct({ micPassthrough: false });
    const { engine, input, configure, send, board, getUserMedia } = await start(settings);
    expect(configure).toHaveBeenCalledWith(expect.objectContaining({ active: true, capture: false, voice: false, clips: true }));
    expect(typeof await engine.play(clip)).toBe("string");
    input(0);
    completion(tap(board), 0.5)();
    expectOutput(send.mock.calls[0][0], 0, 0, 0.5);
    await engine.configure({ ...settings, soundboardVirtualMuted: true }, "");
    input(1);
    expectOutput(send.mock.calls[1][0], 1, 0, 0);
    await engine.configure({ ...settings, soundboardVirtualVolume: 0 }, "");
    expect(configure).toHaveBeenLastCalledWith(expect.objectContaining({ clips: false }));
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(engine.isPlaying(clip.id)).toBe(true);
  });

  it("preserves both sends while opening meters and ignores an older configure acknowledgement", async () => {
    const { engine, input, configure, status, send, board, graph } = await start();
    input(0);
    const finishVoice = completion(tap(graph), 0.25);
    completion(tap(board), 0.5)();
    const response = deferred<DirectMicStatus>();
    configure.mockReturnValueOnce(response.promise);
    const unsubscribe = engine.subscribeMicMeters(() => {});
    await waitForMockCalls(configure, 2);
    finishVoice();
    expectOutput(send.mock.lastCall![0], 0, 0.25, 0.5);
    status({ ...active, serial: 7 });
    response.resolve({ ...waiting, serial: 6 });
    await engine.configure(direct(), "");
    input(1);
    completion(tap(graph), 0.125)();
    const finishBoard = completion(tap(board), 0.25);
    unsubscribe();
    finishBoard();
    expectOutput(send.mock.lastCall![0], 1, 0.125, 0.25);
  });

  it("only gates speech when an echo reference drops or returns mid-packet", async () => {
    const unavailable = { ...active, echoCancellation: "unavailable" } as const;
    const ready = { ...active, echoCancellation: "active" } as const;
    const { input, status, send, board, graph, processing } = await start(direct({ echoCancellationEnabled: true }), unavailable);
    expect(processing).toHaveBeenLastCalledWith(expect.objectContaining({ echoCancellation: "unavailable" }));
    for (const [i, change] of [null, ready, unavailable, ready].entries()) {
      input(i);
      const clips = completion(tap(board), 0.5);
      if (change) {
        status(change);
        tap(graph).port.onmessage?.({ data: null } as MessageEvent); // filter reset acknowledged
      }
      clips();
      expectOutput(send.mock.calls[i][0], i, 0, 0.5);
    }
    input(4);
    completion(tap(graph), 0.25)();
    completion(tap(board), 0.125)();
    expectOutput(send.mock.calls[4][0], 4, 0.25, 0.125);
  });

  it("mutes each send mid-packet without interrupting the other send or the monitor", async () => {
    const settings = direct({ monitorMicToHeadphones: true });
    const { engine, input, configure, send, board, headphones, graph } = await start(settings);
    input(1);
    const staleMic = completion(tap(graph), 1);
    const finishClip = completion(tap(board), 0.125);
    const monitorSwitch = deferred<void>();
    headphones.setSinkId.mockReturnValueOnce(monitorSwitch.promise);
    const muted = engine.configure({ ...settings, micVirtualMuted: true }, "");
    expect(configure).toHaveBeenLastCalledWith(expect.objectContaining({ capture: true, voice: false, clips: true }));
    expect(board.gains[0].gain.value).toBe(settings.soundboardVirtualVolume);
    monitorSwitch.resolve();
    await muted;
    finishClip();
    expectOutput(send.mock.lastCall![0], 1, 0, 0.125);
    input(2);
    completion(tap(graph), 1)();
    completion(tap(board), 0.5)();
    expectOutput(send.mock.lastCall![0], 2, 0, 0.5);
    await engine.configure(settings, "");
    staleMic();
    input(3);
    completion(tap(board), -0.25)();
    completion(tap(graph), 0.25)();
    expectOutput(send.mock.lastCall![0], 3, 0.25, -0.25);
    expect(send.mock.calls.every(([block]) => block.voice[0] !== 1 && block.clips[0] !== 1)).toBe(true);
    input(4);
    const speech = completion(tap(graph), 0.25);
    await engine.configure({ ...settings, soundboardVirtualMuted: true }, "");
    speech();
    expectOutput(send.mock.lastCall![0], 4, 0.25, 0);
    expect(headphones.mediaSources).toHaveLength(1);
  });

  it("ignores invalid or stale generations and resumes after a host failure without falling back", async () => {
    const { engine, input, send, getUserMedia, status, board, graph } = await start();
    input(0, 7);
    const old = completion(tap(graph), 1);
    const boardOld = completion(tap(board), 1);
    input(0, 8);
    old();
    boardOld();
    completion(tap(graph), 0.5)();
    completion(tap(board), -0.125)();
    expectOutput(send.mock.lastCall![0], 0, 0.5, -0.125);
    expect(send.mock.lastCall![0].generation).toBe(8);
    const sent = send.mock.calls.length;
    input(1, 7);
    input(0, 8);
    input(1, 8, new Float32Array(959));
    input(1, NaN);
    expect(send).toHaveBeenCalledTimes(sent);
    status({ ...active, state: "reconnecting" });
    expect(await engine.play(clip)).toBe(false);
    expect(graph.close).toHaveBeenCalled();
    status({ ...active, endpointId: "wrong-mic" });
    expect(await engine.play(clip)).toBe(false);
    status(active);
    await vi.waitFor(() => expect(engine.getDeviceStatus().microphone.state).toBe("selected"));
    expect(typeof await engine.play(clip)).toBe("string");
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("restarts a frozen clip clock even while its worklet is still answering", async () => {
    vi.useFakeTimers();
    const { board, input, send, status } = await start(direct({ micPassthrough: false }));
    board.resume.mockClear();
    board.suspend.mockClear();
    const render = (id: number, sample: number) => {
      input(id);
      completion(tap(board), sample)();
      vi.advanceTimersByTime(10);
    };
    for (let i = 0; i < 12; ++i) render(i, 0);
    expect(board.state).toBe("running");
    expect(board.suspend).not.toHaveBeenCalled();
    input(12);
    await vi.advanceTimersByTimeAsync(10);
    expect(board.suspend).toHaveBeenCalledOnce();
    expect(board.resume).toHaveBeenCalledOnce();
    for (let i = 13; i < 120; ++i) {
      board.currentTime += .01;
      render(i, .5);
    }
    expectOutput(send.mock.lastCall![0], 119, 0, .5);
    expect(board.resume).toHaveBeenCalledOnce();
    // Losing the listener during a recovery must keep an idle context idle.
    const suspended = deferred<void>();
    board.suspend.mockReturnValueOnce(suspended.promise);
    for (let i = 120; i < 132; ++i) render(i, 0);
    expect(board.suspend).toHaveBeenCalledTimes(2);
    status(waiting);
    suspended.resolve();
    await vi.advanceTimersByTimeAsync(100);
    expect(board.resume).toHaveBeenCalledOnce();
  });

  it("waits for native setup before accepting external play and ignores a superseded endpoint", async () => {
    const { engine, configure, board } = setup();
    const first = deferred<DirectMicStatus>();
    const second = deferred<DirectMicStatus>();
    configure.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const stale = engine.configure(direct(), "stale-cable");
    const next = { ...active, endpointId: "another-endpoint" };
    const current = engine.configure(direct({ directMicEndpointId: next.endpointId }), "");
    const triggers = new SoundTriggers(() => engine, () => current);
    const play = triggers.trigger(clip, undefined, true);
    await Promise.resolve();
    expect(board.bufferSources).toHaveLength(0);
    second.resolve(next);
    expect(typeof await play).toBe("string");
    first.resolve(active);
    await stale;
    expect(engine.getDeviceStatus().microphone.activeDeviceId).toBe(next.endpointId);
    expect(board.bufferSources).toHaveLength(1);
    expect(board.setSinkId).not.toHaveBeenCalled();
  });

  it("keeps a running clip and recorder across cable switches and stops obsolete microphone tracks", async () => {
    const settings = direct({ monitorMicToHeadphones: true });
    const { engine, getUserMedia, configure, browser, board } = await start(settings);
    const lease = await engine.acquireProcessedMic();
    const voice = await engine.play(clip);
    const release = deferred<DirectMicStatus>();
    configure.mockReturnValueOnce(release.promise);
    const cable = engine.configure({ ...settings, virtualBackend: "windows-vbcable" }, "cable");
    await waitForMockCalls(configure, 2);
    expect(configure).toHaveBeenLastCalledWith(expect.objectContaining({ active: false }));
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(board.gains[0].gain.value).toBe(0);
    release.resolve(off);
    await cable;
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(board.sinkId).toBe("cable");
    expect(board.mediaSources.at(-1)?.stream).toBe(lease.stream);
    const cableSource = board.mediaSources.at(-1)!;
    await engine.configure(settings, "cable");
    expect(browser.track.stop).toHaveBeenCalledOnce();
    expect(cableSource.disconnect).toHaveBeenCalled();
    expect(board.bufferSources).toHaveLength(1);
    expect(board.bufferSources[0].stop).not.toHaveBeenCalled();
    const after = await engine.acquireProcessedMic();
    expect(after.stream).toBe(lease.stream);
    expect(typeof voice).toBe("string");
    expect(board.sinkId).toEqual({ type: "none" });
    lease.release();
    after.release();
  });

  it("waits for an explicit release before cable capture and can retry a failed release", async () => {
    const { engine, configure, getUserMedia } = await start();
    await engine.setCableCaptureDemand(false);
    configure.mockResolvedValueOnce({ ...active, state: "reconnecting" });
    const cable = direct({ virtualBackend: "windows-vbcable" });
    await expect(engine.configure(cable, "cable")).rejects.toThrow(/release/);
    expect(engine.getDeviceStatus().microphone.state).toBe("unavailable");
    await expect(engine.acquireProcessedMic()).rejects.toThrow();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(await engine.play(clip)).toBe(false);
    await engine.retryPreferredDevices();
    expect(configure).toHaveBeenCalledTimes(3);
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(typeof await engine.play(clip)).toBe("string");
  });

  it("drops a pending browser capture when an endpoint is selected and rejects its late fallback", async () => {
    const cable = makeAudioSettings({ monitorMicToHeadphones: true });
    const { engine, getUserMedia } = setup(cable);
    const opening = deferred<MediaStream>();
    getUserMedia.mockReturnValueOnce(opening.promise);
    const stale = engine.configure(cable, "cable");
    await waitForMockCalls(getUserMedia, 1);
    await engine.configure(direct(), "");
    opening.reject(new Error("obsolete capture"));
    await stale;
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(engine.getDeviceStatus().microphone.activeDeviceId).toBe(mic);
  });

  it("keeps a loaded suppressor across discontinuities and gates its queued speech on unmute", async () => {
    vi.useFakeTimers();
    const settings = direct({ noiseSuppressionEnabled: true, monitorMicToHeadphones: true, soundboardToVirtualMic: false });
    const { engine, assets, input, send, processing, graph } = await start(settings);
    const voice = tap(graph);
    const worker = FakeWorker.instances[0];
    worker.onmessage?.({ data: { type: "ready" } } as MessageEvent);
    expect(processing).toHaveBeenLastCalledWith(expect.objectContaining({ noiseSuppression: "active", latencyMs: 70 }));
    input(0);
    completion(voice, 0.375)();
    expectOutput(send.mock.lastCall![0], 0, 0.375, 0);
    await engine.configure({ ...settings, micVirtualMuted: true }, "");
    input(0, 2);
    completion(voice, 1)();
    await engine.configure(settings, "");
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(10);
      input(i, 3);
      completion(voice, 0.5)();
      expectOutput(send.mock.lastCall![0], i, i < 7 ? 0 : 0.5, 0);
    }
    expect(assets).toHaveBeenCalledOnce();
    expect(worker.terminate).not.toHaveBeenCalled();
  });

  it("preserves speech delivered at 40 ms during a burst of five inputs", async () => {
    vi.useFakeTimers();
    const { input, send, board, graph } = await start();
    const voice = tap(graph);
    const finishVoice = [];
    for (let i = 0; i < 5; i++) {
      if (i) vi.advanceTimersByTime(i === 4 ? 12 : 8);
      input(i);
      finishVoice.push(completion(voice, 0.125));
      completion(tap(board), 0.25)();
    }
    vi.advanceTimersByTime(4);
    for (const finish of finishVoice) finish();
    expect(send).toHaveBeenCalledTimes(5);
    send.mock.calls.forEach(([packet], index) => expectOutput(packet, index, 0.125, 0.25));
  });

  it("bounds queued messages even when every other sequence is missing during a stall", async () => {
    const { input, graph } = await start();
    const voice = tap(graph);
    for (let i = 0; i < 100; i++) input(2 * i);
    expect(voice.port.postMessage.mock.calls.length).toBeLessThan(12);
  });

  it("bounds stalled worklet requests, silences late responses and keeps the other lane moving", async () => {
    vi.useFakeTimers();
    const { input, send, board, graph } = await start();
    const voice = tap(graph);
    input(0);
    const delayed = completion(voice, 1);
    completion(tap(board), 0.25)();
    for (let i = 1; i < 20; i++) {
      vi.advanceTimersByTime(10);
      board.currentTime += .01; // Only the voice worklet is stalled.
      input(i);
      completion(tap(board), 0.25)();
    }
    delayed();
    expect(voice.port.postMessage.mock.calls.length).toBeLessThan(10);
    expect(send.mock.calls.length).toBeGreaterThan(15);
    for (const [packet] of send.mock.calls) expectOutput(packet, packet.sequence, 0, 0.25);
    voice.port.onmessage?.({ data: null } as MessageEvent);
    input(20);
    completion(voice, 0.25)();
    completion(tap(board), -0.5)();
    expectOutput(send.mock.lastCall![0], 20, 0.25, -0.5);
    // No following packet arrives to wake a stalled lane.
    input(21);
    completion(tap(board), 0.25)();
    vi.advanceTimersByTime(45);
    expectOutput(send.mock.lastCall![0], 21, 0, 0.25);
  });

  it("discards the queued IPC burst after a stall before it can enter a monitor or recording", async () => {
    vi.useFakeTimers();
    const { input, send, graph } = await start(direct({ monitorMicToHeadphones: true, soundboardToVirtualMic: false }));
    const voice = tap(graph);
    input(0);
    const delayed = completion(voice, 1);
    const beforeStall = Date.now();
    vi.advanceTimersByTime(500);
    for (let i = 1; i <= 8; i++) input(i, 1, undefined, beforeStall + 10 * i);
    delayed();
    expect(voice.port.postMessage.mock.lastCall?.[0]).toBeNull();
    expect(send).toHaveBeenCalledTimes(8);
    for (const [packet] of send.mock.calls) expectOutput(packet, packet.sequence, 0, 0);
    input(9, 1, undefined, Date.now() - 30);
    vi.advanceTimersByTime(20);
    completion(voice, 1)();
    expectOutput(send.mock.lastCall![0], 9, 0, 0);
    input(10, 1, undefined, Date.now());
    completion(voice, 0.5)();
    expectOutput(send.mock.lastCall![0], 10, 0.5, 0);
  });

  it("keeps a surviving lane live on a processor failure and can rebuild the failed lane", async () => {
    vi.useFakeTimers();
    const { engine, input, send, board, getUserMedia, processing, graph } = await start(direct({ micChain: [createMicFilter("gain")] }));
    tap(graph).onprocessorerror?.();
    input(0);
    completion(tap(board), 0.5)();
    expectOutput(send.mock.lastCall![0], 0, 0, 0.5);
    await vi.advanceTimersByTimeAsync(10);
    expect(processing).toHaveBeenLastCalledWith(expect.objectContaining({ filterChain: "unavailable" }));
    await engine.retryPreferredDevices();
    expect(processing).toHaveBeenLastCalledWith(expect.objectContaining({ filterChain: "active" }));
    tap(board).onprocessorerror?.();
    expect(await engine.play(clip)).toBe(false);
    input(1);
    completion(tap(graph), -0.25)();
    expectOutput(send.mock.lastCall![0], 1, -0.25, 0);
    await engine.retryPreferredDevices();
    expect(typeof await engine.play(clip)).toBe("string");
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("keeps voice usable when loading the clip worklet fails, and retries that output", async () => {
    const { engine, board, input, send } = setup();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    board.audioWorklet.addModule.mockRejectedValueOnce(new Error("clip module unavailable"));
    await engine.configure(direct(), "");
    expect(await engine.play(clip)).toBe(false);
    input(0);
    completion(tap(FakeAudioContext.instances[2]), 0.375)();
    expectOutput(send.mock.lastCall![0], 0, 0.375, 0);
    await engine.retryPreferredDevices();
    expect(typeof await engine.play(clip)).toBe("string");
  });

  it.each([waiting, { ...active, muted: true }])("releases a failed recording lease on $state without fallback", async (state) => {
    vi.useFakeTimers();
    const { engine, configure, getUserMedia } = await start(direct({ micPassthrough: false }), state);
    const recording = expect(engine.acquireProcessedMic()).rejects.toThrow(/Direct microphone/);
    await vi.advanceTimersByTimeAsync(2200);
    await recording;
    expect(configure).toHaveBeenLastCalledWith(expect.objectContaining({ lease: false, capture: false }));
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it.each(["unavailable", "rejected"])("keeps local playback and allows retry when the host is %s", async (failure) => {
    const settings = direct({ monitorToHeadphones: true });
    const { engine, configure, getUserMedia } = setup(settings);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    if (failure === "rejected") configure.mockRejectedValueOnce(new Error("worker not installed"));
    else configure.mockResolvedValue({ ...active, state: "unavailable" });
    await engine.configure(settings, "");
    expect(engine.getDeviceStatus().microphone.state).toBe("unavailable");
    expect(await engine.play(clip)).toBe(false);
    expect(typeof await engine.play(makeSound())).toBe("string");
    if (failure === "unavailable") await expect(engine.acquireProcessedMic()).rejects.toThrow(/Direct microphone/);
    configure.mockResolvedValue(active);
    await engine.retryPreferredDevices();
    expect(typeof await engine.play(clip)).toBe("string");
    expect(getUserMedia).not.toHaveBeenCalled();
  });
});
