import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DecodedAudioCache } from "./decodedAudioCache";
import { HotkeyPreloader } from "./hotkeyPreloader";
import { deferred, makeSound } from "./testing/webAudioFakes";

const clip = (mediaPath: string) => makeSound({ id: mediaPath, mediaPath, hotkey: "A", duration: 15 });
const buffer = { length: 15 * 48000, numberOfChannels: 2 } as AudioBuffer;

function setup() {
  const hasPreloadMemory = vi.fn(() => true);
  vi.stubGlobal("window", { sounddeck: { hasPreloadMemory } });
  const decode = vi.fn(async (_path: string) => buffer);
  const cache = new DecodedAudioCache(path => decode(path), 512 * 1024 ** 2);
  return { cache, decode, hasPreloadMemory, preloader: new HotkeyPreloader(cache, 48000) };
}

describe("idle hotkey preloading", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("localStorage", { getItem: () => null });
    vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) =>
      setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 10 }), 1));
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
      makeSound({ duration: 15 }), { ...clip("short"), duration: 5 },
      { ...clip("long"), duration: 61, trimEndSec: 2 }, { ...clip("unknown"), duration: undefined },
      { ...clip("large"), size: 50 * 1024 ** 2 }, clip("missing"), { ...clip("ok"), duration: 60 }
    ]);
    await vi.advanceTimersByTimeAsync(800);
    expect(decode).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await cache.load("ok");
    await cache.load("missing");
    expect(decode.mock.calls.flat()).toEqual(["missing", "ok", "missing"]);
  });

  it("waits through startup and yields when the browser has no idle time left", async () => {
    const { preloader, decode } = setup();
    let remaining = 10;
    vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) =>
      setTimeout(() => callback({ didTimeout: false, timeRemaining: () => remaining }), 1));
    preloader.setSounds([clip("ready")]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(decode).not.toHaveBeenCalled();
    remaining = 0;
    await vi.advanceTimersByTimeAsync(1500);
    expect(decode).not.toHaveBeenCalled();
    remaining = 10;
    await vi.runAllTimersAsync();
    expect(decode.mock.calls.flat()).toEqual(["ready"]);
  });

  it("gives the last played clip priority on restart when only one minute fits", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
    const first = { ...clip("first"), duration: 60 };
    const last = { ...clip("last"), duration: 60 };
    const session = setup();
    session.preloader.played(first);
    session.preloader.played(last);
    expect(storage.size).toBe(0);
    session.preloader.dispose();

    const { preloader, decode } = setup();
    decode.mockResolvedValue({ length: 60 * 48000, numberOfChannels: 2 } as AudioBuffer);
    preloader.setSounds([first, last]);
    await vi.runAllTimersAsync();
    expect(decode.mock.calls.flat()).toEqual(["last"]);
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

  it("keeps an eligible read across edits but never makes a press join a discarded read", async () => {
    const { preloader, decode, cache } = setup();
    const first = deferred<AudioBuffer>();
    const stale = deferred<AudioBuffer>();
    decode.mockReturnValueOnce(first.promise).mockReturnValueOnce(stale.promise);
    preloader.setSounds([clip("a"), clip("b")]);
    await vi.runAllTimersAsync();
    preloader.setSounds([{ ...clip("a"), volume: 0.5 }, clip("b")]);
    first.resolve(buffer);
    await vi.runAllTimersAsync();
    expect(decode.mock.calls.flat()).toEqual(["a", "b"]);

    preloader.setSounds([]);
    const press = cache.load("b");
    expect(decode.mock.calls.flat()).toEqual(["a", "b", "b"]);
    expect(await press).toBe(buffer);
    stale.resolve(buffer);
    await vi.runAllTimersAsync();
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

  it("resumes the queue after a foreground load outlasts the quiet period", async () => {
    const { preloader, decode, cache } = setup();
    const pending = deferred<AudioBuffer>();
    decode.mockReturnValueOnce(pending.promise);
    preloader.setSounds([clip("queued")]);
    const foreground = cache.load("foreground");
    await vi.advanceTimersByTimeAsync(5500);
    expect(decode.mock.calls.flat()).toEqual(["foreground"]);
    pending.resolve(buffer);
    await foreground;
    await vi.runAllTimersAsync();
    expect(decode.mock.calls.flat()).toEqual(["foreground", "queued"]);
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
