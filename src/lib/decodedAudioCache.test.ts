import { describe, expect, it, vi } from "vitest";
import { DecodedAudioCache } from "./decodedAudioCache";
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

  it("keeps a clip larger than the budget only until another is used, without flushing the rest", async () => {
    const { cache, isCached } = makeCache({ small: 40, huge: 500 });
    await cache.load("small");
    await cache.load("huge");
    expect(await isCached("huge")).toBe(true);

    expect(await isCached("small")).toBe(true);
    expect(await isCached("huge")).toBe(false);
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
