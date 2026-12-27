import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudioEngine } from "./audioEngine";
import { analyzeImport, type ApplyAnalysis } from "./importAnalysis";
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
    vi.useRealTimers();
    await engine.dispose();
    vi.unstubAllGlobals();
  });

  it("publishes completed clips together while another read is stalled, then merges the last result", async () => {
    vi.useFakeTimers();
    const sounds = ["one", "two", "slow"].map(id => makeSound({ id, mediaPath: id + ".wav", duration: undefined }));
    const board = { ...makeBoard(1), sounds };
    const library = { version: 1, activeBoardId: board.id, boards: [board], settings };
    const slow = deferred<AudioBuffer>();
    const buffer = new FakeAudioBuffer(1, 48, 48) as unknown as AudioBuffer;
    const progress = vi.fn<(apply: ApplyAnalysis) => void>();
    const metadata = { duration: 120, waveform: Array(48).fill(0.25) };
    const analysis = analyzeImport(sounds, async sound => {
      if (sound.id === "slow") return slow.promise;
      return sound.id === "one" ? buffer : metadata;
    }, progress);

    await vi.advanceTimersByTimeAsync(2000);
    expect(progress).toHaveBeenCalledOnce();
    const partial = progress.mock.calls[0][0](library);
    expect(partial.boards[0].sounds.map(sound => sound.duration)).toEqual([1, 120, undefined]);
    expect(partial.boards[0].sounds[1].waveform).toEqual(metadata.waveform);
    expect(partial.boards[0].sounds[0].waveform).toHaveLength(48);
    slow.resolve(buffer);
    const complete = (await analysis)(partial);
    expect(complete.boards[0].sounds[0]).toBe(partial.boards[0].sounds[0]);
    expect(complete.boards[0].sounds[2].duration).toBe(1);
    await vi.runAllTimersAsync();
    expect(progress).toHaveBeenCalledOnce();
  });

  it("shares six decode slots across imports and keeps pad order when one decode fails", async () => {
    const sounds = Array.from({ length: 8 }, (_, i) => makeSound({ id: String(i), mediaPath: i + ".wav", duration: undefined }));
    const jobs = sounds.map(() => deferred<AudioBuffer>());
    const decode = FakeOfflineAudioContext.latest.decodeAudioData;
    for (const job of jobs) decode.mockReturnValueOnce(job.promise);
    const first = analyzeImport(sounds.slice(0, 4), (sound) => engine.preloadImport(sound, 4));
    const second = analyzeImport(sounds.slice(4), (sound) => engine.preloadImport(sound, 4));
    await waitForMockCalls(decode, 6);
    expect(window.sounddeck.readMedia).toHaveBeenCalledTimes(6);

    jobs[2].reject(new Error("unreadable"));
    await waitForMockCalls(decode, 7);
    expect(decode).toHaveBeenCalledTimes(7);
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
    expect(result.map((sound) => sound.duration)).toEqual([1, 2, undefined, 4, undefined, 6, 7, 8]);
    expect(result[2].waveform).toBeUndefined();
    expect(result[7].waveform).toEqual(Array(48).fill(0));
  });

  it("reuses a large WAV already decoded by playback before import analysis", async () => {
    const sound = makeSound({ mediaPath: "played.wav", size: 64 * 1024 * 1024 });
    Object.assign(FakeOfflineAudioContext.latest, { sampleRate: 48000 });
    window.sounddeck.readMediaRange = vi.fn();
    const played = await engine.preload(sound);

    expect(await engine.preloadImport(sound, 9)).toBe(played);
    expect(window.sounddeck.readMediaRange).not.toHaveBeenCalled();
  });

  it("uses the normal decoder when a large WAV cannot be probed", async () => {
    const sound = makeSound({ mediaPath: "large.wav", size: 64 * 1024 * 1024 });
    Object.assign(FakeOfflineAudioContext.latest, { sampleRate: 48000 });
    const readMediaRange = vi.fn().mockRejectedValue(new Error("failed range read"));
    window.sounddeck.readMediaRange = readMediaRange;

    const result = await engine.preloadImport(sound, 1);
    expect(readMediaRange).toHaveBeenCalled();
    expect(window.sounddeck.readMedia).toHaveBeenCalledWith(sound.mediaPath, false);
    expect(result).toBe(await engine.preload(sound));
  });

  it("keeps short clips warm past eight files without caching large decodes in the same batch", async () => {
    const short = makeSound();
    const long = makeSound({ mediaPath: "long.wav" });
    const decode = FakeOfflineAudioContext.latest.decodeAudioData;
    decode.mockResolvedValueOnce(new FakeAudioBuffer(2, 5 * 48000) as unknown as AudioBuffer);
    decode.mockResolvedValueOnce(new FakeAudioBuffer(2, 12 * 48000) as unknown as AudioBuffer);
    const cached = await engine.preloadImport(short, 9);
    const uncached = await engine.preloadImport(long, 9);
    expect(await engine.preload(short)).toBe(cached);
    expect(await engine.preload(long)).not.toBe(uncached);
  });
});
