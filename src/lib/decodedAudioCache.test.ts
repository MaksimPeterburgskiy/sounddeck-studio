import { describe, expect, it, vi } from "vitest";
import { DecodedAudioCache, LONG_CLIP_IDLE_MS, decodedAudioBudget } from "./decodedAudioCache";
import { deferred } from "./testing/webAudioFakes";

/** A cache with a 100-byte budget whose clips have the given decoded sizes. */
function makeCache(sizes: Record<string, number>) {
  const decode = vi.fn(async (mediaPath: string) => ({ length: sizes[mediaPath] / 4, numberOfChannels: 1 }) as AudioBuffer);
  const cache = new DecodedAudioCache(decode, 100);
  /** Whether each clip replays without another decode. A miss reloads the clip. */
  const isCached = async (mediaPath: string) => {
    const before = decode.mock.calls.length;
    await cache.load(mediaPath);
    return decode.mock.calls.length === before;
  };
  return { cache, decode, isCached };
}

describe("DecodedAudioCache", () => {
  it("evicts the least recently used clip once the budget is exceeded", async () => {
    const { cache, isCached } = makeCache({ a: 40, b: 40, c: 40 });
    await cache.load("a");
    await cache.load("b");
    await cache.load("a");
    await cache.load("c");

    expect(await isCached("a")).toBe(true);
    expect(await isCached("c")).toBe(true);
    expect(await isCached("b")).toBe(false);
  });

  it("limits idle reads by both estimated and actual bytes, yielding space to playback first", async () => {
    const { cache, decode, isCached } = makeCache({ a: 60, b: 40, large: 40, underestimated: 32, fits: 20, extra: 12 });
    const candidates = new Map([["large", 40], ["underestimated", 20], ["fits", 20], ["extra", 12]]).entries();
    const signal = new AbortController().signal;
    await cache.load("a");
    await cache.prefetchNext(candidates, signal);
    await cache.prefetchNext(candidates, signal);
    await cache.prefetchNext(candidates, signal);
    expect(decode.mock.calls.flat()).toEqual(["a", "underestimated", "fits"]);

    await cache.load("b");
    await cache.prefetchNext(new Map([["extra", 12]]).entries(), signal);
    expect(decode).toHaveBeenCalledTimes(4);
    expect(await isCached("a")).toBe(true);
    expect(await isCached("b")).toBe(true);
    expect(await isCached("fits")).toBe(false);
  });

  it("keeps clips that exactly fill the budget", async () => {
    const { cache, isCached } = makeCache({ a: 60, b: 40 });
    await cache.load("a");
    await cache.load("b");

    expect(await isCached("a")).toBe(true);
    expect(await isCached("b")).toBe(true);
  });

  it("never evicts a playing clip, and applies the budget again when its last voice ends", async () => {
    const { cache, decode, isCached } = makeCache({ playing: 60, b: 60, c: 60 });
    const buffer = await cache.load("playing");
    cache.retain(buffer);
    cache.retain(buffer);
    await cache.load("b");
    await cache.load("c");
    cache.release(buffer);
    expect(await isCached("playing")).toBe(true);

    await cache.load("c");
    cache.release(buffer);
    decode.mockClear();
    expect(await isCached("c")).toBe(true);
    expect(await isCached("playing")).toBe(false);
  });

  it("keeps the latest clip larger than the budget alongside the others", async () => {
    const { cache, isCached } = makeCache({ a: 60, b: 40, long: 500, longer: 600 });
    await cache.load("a");
    await cache.load("long");
    await cache.load("b");
    expect(await isCached("long")).toBe(true);
    expect(await isCached("a")).toBe(true);
    expect(await isCached("b")).toBe(true);

    await cache.load("longer");
    expect(await isCached("a")).toBe(true);
    expect(await isCached("longer")).toBe(true);
    expect(await isCached("long")).toBe(false);
  });

  it("drops a clip larger than the budget once it has been idle, counting from the end of playback", async () => {
    vi.useFakeTimers();
    try {
      const { cache, isCached } = makeCache({ small: 40, long: 500 });
      await cache.load("small");
      const buffer = await cache.load("long");
      cache.retain(buffer);
      vi.advanceTimersByTime(LONG_CLIP_IDLE_MS * 2);
      cache.release(buffer);
      vi.advanceTimersByTime(LONG_CLIP_IDLE_MS - 1);
      expect(await isCached("long")).toBe(true);

      vi.advanceTimersByTime(LONG_CLIP_IDLE_MS);
      expect(await isCached("small")).toBe(true);
      expect(await isCached("long")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the long clip that just stopped ahead of one preloaded during playback", async () => {
    vi.useFakeTimers();
    try {
      const { cache, isCached } = makeCache({ playing: 500, idle: 600 });
      const playing = await cache.load("playing");
      cache.retain(playing);
      await cache.load("idle");
      vi.advanceTimersByTime(LONG_CLIP_IDLE_MS / 2);
      cache.release(playing);
      vi.advanceTimersByTime(LONG_CLIP_IDLE_MS / 2);
      expect(await isCached("playing")).toBe(true);
      expect(await isCached("idle")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares one decode between concurrent loads and retries after a failure", async () => {
    const { cache, decode } = makeCache({ a: 40 });
    decode.mockRejectedValueOnce(new Error("unreadable"));
    const failed = await Promise.allSettled([cache.load("a"), cache.load("a")]);
    expect(failed.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(decode).toHaveBeenCalledTimes(1);

    const [first, second] = await Promise.all([cache.load("a"), cache.load("a")]);
    expect(first).toBe(second);
    expect(decode).toHaveBeenCalledTimes(2);
  });

  it("starts a new decode after a cancelled one hangs, and keeps the newer result", async () => {
    const { cache, decode } = makeCache({ a: 40 });
    const hung = deferred<AudioBuffer>();
    decode.mockReturnValueOnce(hung.promise);
    const cancellation = new AbortController();
    const cancelled = cache.load("a", cancellation.signal);
    cancellation.abort();
    const retried = await cache.load("a");
    expect(decode).toHaveBeenCalledTimes(2);

    hung.resolve({ length: 10, numberOfChannels: 1 } as AudioBuffer);
    expect(await cancelled).toBe(retried);
  });

  it("does not cache a decode whose path was deleted meanwhile, even if it finishes after a newer one", async () => {
    const { cache, decode } = makeCache({ a: 40 });
    const stale = deferred<AudioBuffer>();
    decode.mockReturnValueOnce(stale.promise);
    const staleLoad = cache.load("a");
    cache.delete("a");
    const fresh = await cache.load("a");

    const staleBuffer = { length: 10, numberOfChannels: 1 } as AudioBuffer;
    stale.resolve(staleBuffer);
    expect(await staleLoad).toBe(staleBuffer);
    expect(await cache.load("a")).toBe(fresh);
    expect(decode).toHaveBeenCalledTimes(2);
  });

  it("decodes again after a deletion", async () => {
    const { cache, isCached } = makeCache({ a: 40 });
    await cache.load("a");
    cache.delete("a");
    expect(await isCached("a")).toBe(false);
  });
});

describe("decodedAudioBudget", () => {
  it.each([[2, 256], [4, 256], [8, 512], [16, 1024], [32, 2048], [64, 2048], [undefined, 512]])("gives a %s GB machine %i MiB", (deviceMemory, mebibytes) => {
    expect(decodedAudioBudget(deviceMemory)).toBe(mebibytes * 1024 * 1024);
  });
});
