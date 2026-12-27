import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DecodedAudioCache } from "./decodedAudioCache";
import { HotkeyPreloader } from "./hotkeyPreloader";
import { deferred, makeSound } from "./testing/webAudioFakes";

const clip = (mediaPath: string) => makeSound({ mediaPath, hotkey: "A" });
const buffer = { length: 96000, numberOfChannels: 2 } as AudioBuffer;

function setup() {
  const hasPreloadMemory = vi.fn(() => true);
  vi.stubGlobal("window", { sounddeck: { hasPreloadMemory } });
  const decode = vi.fn(async (_path: string) => buffer);
  const cache = new DecodedAudioCache(decode, 128 * 1024 ** 2);
  return { cache, decode, hasPreloadMemory, preloader: new HotkeyPreloader(cache, 48000) };
}

describe("idle hotkey preloading", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestIdleCallback", (callback: () => void) => setTimeout(callback, 1));
    vi.stubGlobal("cancelIdleCallback", clearTimeout);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("only reads bounded hotkeyed sources after edits settle, and skips failed reads", async () => {
    const { preloader, decode, cache } = setup();
    preloader.setSounds([clip("removed")]);
    await vi.advanceTimersByTimeAsync(800);
    decode.mockRejectedValueOnce(new Error("missing"));
    preloader.setSounds([
      makeSound(), { ...clip("long"), duration: 61, trimEndSec: 2 }, { ...clip("unknown"), duration: undefined },
      { ...clip("large"), size: 50 * 1024 ** 2 }, clip("missing"), { ...clip("ok"), duration: 60 }
    ]);
    await vi.advanceTimersByTimeAsync(800);
    expect(decode).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await cache.load("ok");
    await cache.load("missing");
    expect(decode.mock.calls.flat()).toEqual(["missing", "ok", "missing"]);
  });

  it("switches queues without overlapping decodes or retaining the previous board's results", async () => {
    const { preloader, decode, cache } = setup();
    const pending = deferred<AudioBuffer>();
    decode.mockReturnValueOnce(pending.promise);
    preloader.setSounds([clip("old"), clip("skip")]);
    await vi.runAllTimersAsync();
    preloader.setSounds([clip("new")]);
    await vi.runAllTimersAsync();
    expect(decode.mock.calls.flat()).toEqual(["old"]);
    pending.resolve(buffer);
    await vi.runAllTimersAsync();
    expect(decode.mock.calls.flat()).toEqual(["old", "new"]);
    await cache.load("new");
    await cache.load("old");
    expect(decode.mock.calls.flat()).toEqual(["old", "new", "old"]);
  });

  it("shares an in-flight decode with a press and postpones the next read", async () => {
    const { preloader, decode, cache } = setup();
    const pending = deferred<AudioBuffer>();
    decode.mockReturnValueOnce(pending.promise);
    preloader.setSounds([clip("first"), clip("second")]);
    await vi.runAllTimersAsync();
    preloader.defer();
    const press = cache.load("first");
    pending.resolve(buffer);
    expect(await press).toBe(buffer);
    await vi.advanceTimersByTimeAsync(500);
    expect(decode.mock.calls.flat()).toEqual(["first"]);
    await vi.runAllTimersAsync();
    preloader.setSounds([]);
    await cache.load("first");
    await cache.load("second");
    expect(decode.mock.calls.flat()).toEqual(["first", "second", "second"]);
  });

  it("does no work when disabled or short of memory", async () => {
    const { preloader, decode, hasPreloadMemory } = setup();
    preloader.setSounds([clip("disabled")]);
    preloader.setSounds([]);
    await vi.runAllTimersAsync();
    hasPreloadMemory.mockReturnValue(false);
    preloader.setSounds([clip("low")]);
    await vi.runAllTimersAsync();
    expect(decode).not.toHaveBeenCalled();
  });
});
