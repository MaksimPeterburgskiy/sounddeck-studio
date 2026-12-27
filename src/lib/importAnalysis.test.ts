import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudioEngine } from "./audioEngine";
import { analyzeImport } from "./importAnalysis";
import { makeBoard } from "./model";
import { deferred, FakeAudioBuffer, FakeAudioContext, FakeOfflineAudioContext, makeAudioSettings, makeSound, waitForMockCalls } from "./testing/webAudioFakes";

describe("import analysis", () => {
  const settings = makeAudioSettings();
  let engine: AudioEngine;

  beforeEach(() => {
    FakeAudioContext.instances = [];
    vi.stubGlobal("AudioContext", FakeAudioContext);
    vi.stubGlobal("OfflineAudioContext", FakeOfflineAudioContext);
    vi.stubGlobal("window", { sounddeck: { readMedia: vi.fn(async () => new ArrayBuffer(8)) } });
    engine = new AudioEngine(settings, vi.fn());
  });

  afterEach(async () => {
    await engine.dispose();
    vi.unstubAllGlobals();
  });

  it("shares four decode slots across imports and keeps pad order when one decode fails", async () => {
    const sounds = Array.from({ length: 6 }, (_, i) => makeSound({ id: String(i), mediaPath: i + ".wav", duration: undefined }));
    const jobs = sounds.map(() => deferred<AudioBuffer>());
    const decode = FakeOfflineAudioContext.latest.decodeAudioData;
    for (const job of jobs) decode.mockReturnValueOnce(job.promise);
    const first = analyzeImport(sounds.slice(0, 3), (sound) => engine.preloadImport(sound, 3));
    const second = analyzeImport(sounds.slice(3), (sound) => engine.preloadImport(sound, 3));
    await waitForMockCalls(decode, 4);
    expect(window.sounddeck.readMedia).toHaveBeenCalledTimes(4);

    jobs[2].reject(new Error("unreadable"));
    await waitForMockCalls(decode, 5);
    expect(decode).toHaveBeenCalledTimes(5);
    for (const [i, job] of jobs.entries()) {
      job.resolve(new FakeAudioBuffer(1, 48 * (i + 1), 48) as unknown as AudioBuffer);
    }
    const current = [...sounds];
    current[0] = { ...current[0], title: "Edited" };
    current[4] = { ...current[4], mediaPath: "replacement.wav" };
    const board = { ...makeBoard(1), sounds: current };
    const library = { version: 1, activeBoardId: board.id, boards: [board], settings };
    const applyFirst = await first;
    const applySecond = await second;
    const result = applySecond(applyFirst(library)).boards[0].sounds;
    expect(result[0].title).toBe("Edited");
    expect(result.map((sound) => sound.duration)).toEqual([1, 2, undefined, 4, undefined, 6]);
    expect(result[2].waveform).toBeUndefined();
    expect(result[5].waveform).toEqual(Array(48).fill(0));
  });

  it("only warms the playback cache for small imports", async () => {
    const small = makeSound();
    const bulk = makeSound({ mediaPath: "bulk.wav" });
    const cached = await engine.preloadImport(small, 1);
    const uncached = await engine.preloadImport(bulk, 50);
    expect(await engine.preload(small)).toBe(cached);
    expect(await engine.preload(bulk)).not.toBe(uncached);
  });
});
