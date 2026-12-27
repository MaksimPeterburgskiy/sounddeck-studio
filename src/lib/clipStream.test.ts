import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClipChunk, ClipDecoder, ClipRegion } from "./clipDecoder";
import { ClipStreamNode } from "./clipStream";
import { FakeAudioContext, deferred } from "./testing/webAudioFakes";

const RATE = 48000;
const region = { startSec: 0, endSec: 60, loop: false };

/** A decoder whose clip is `count` half-second pieces. */
function decoderOf(count: number, before: (index: number) => Promise<void> | void = () => undefined) {
  const state = { decoded: 0, closed: false };
  const decoder = {
    async *chunks(): AsyncGenerator<ClipChunk, void> {
      try {
        for (let index = 0; index < count; index += 1) {
          await before(index);
          state.decoded += 1;
          yield { buffer: { index } as unknown as AudioBuffer, frames: RATE / 2 };
        }
      } finally {
        state.closed = true;
      }
    }
  } as unknown as ClipDecoder;
  return { decoder, state };
}

let context: FakeAudioContext;
const settle = () => new Promise((resolve) => setTimeout(resolve));
const starts = () => context.bufferSources.map((source) => source.start.mock.calls[0] as [number, number, number]);

async function open(decoder: ClipDecoder, recover = vi.fn(async (): Promise<AudioBuffer> => { throw new Error("unreadable"); }), over: ClipRegion = region) {
  const node = await ClipStreamNode.create(context as unknown as AudioContext, decoder, over, recover);
  node.onended = vi.fn();
  return node;
}

/** Move the clock to the end of the next `count` sources and let them finish. */
const finish = (sources: typeof context.bufferSources) => finishWith(settle, sources);

async function finishWith(wait: () => Promise<unknown>, sources: typeof context.bufferSources) {
  for (const source of sources) {
    const [time, , duration] = source.start.mock.calls[0] as [number, number, number];
    context.currentTime = time + duration / source.playbackRate.value;
    source.onended?.();
    await wait();
  }
}

beforeEach(() => {
  context = new FakeAudioContext();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ClipStreamNode", () => {
  it("plays pieces end to end while building up a few seconds of lead", async () => {
    const { decoder, state } = decoderOf(200);
    const node = await open(decoder);
    const begin = node.start();
    await settle();

    // A few pieces at first, so other clips that are playing keep the processor.
    expect(state.decoded).toBeLessThan(8);
    let played = 0;
    for (; played < 45; played += 1) await finish(context.bufferSources.slice(played, played + 1));
    const ahead = state.decoded - played;
    expect(ahead).toBeGreaterThan(38);
    expect(ahead).toBeLessThan(45);
    starts().forEach(([time, offset, duration], index) => {
      expect(time).toBeCloseTo(begin + index / 2, 9);
      expect(offset).toBe(0);
      // Never long enough to reach the next piece's first frame.
      expect(duration * RATE).toBeLessThan(RATE / 2);
      expect(duration * RATE).toBeCloseTo(RATE / 2, 3);
    });

    const before = state.decoded;
    await finish(context.bufferSources.slice(played, played + 4));
    expect(state.decoded).toBe(before + 4);
    node.stop();
  });

  it("ends once, after the last piece", async () => {
    const node = await open(decoderOf(3).decoder);
    node.start();
    await settle();
    await finish(context.bufferSources.slice(0, 2));
    expect(node.onended).not.toHaveBeenCalled();
    await finish(context.bufferSources.slice(2));
    expect(node.onended).toHaveBeenCalledTimes(1);
  });

  it("silences everything scheduled and closes the decoder on stop", async () => {
    const { decoder, state } = decoderOf(120);
    const node = await open(decoder);
    node.start();
    await settle();
    const sources = [...context.bufferSources];
    node.stop();
    await settle();
    expect(sources.every((source) => source.stop.mock.calls.length === 1)).toBe(true);
    expect(state.closed).toBe(true);
    expect(node.onended).not.toHaveBeenCalled();
  });

  it("resumes after a gap instead of overlapping when decoding falls behind", async () => {
    const slow = deferred<void>();
    const node = await open(decoderOf(4, (index) => index === 1 ? slow.promise : undefined).decoder);
    node.start();
    context.currentTime = 3;
    slow.resolve();
    await settle();
    const [, second, third] = starts();
    expect(second[0]).toBeGreaterThan(3);
    expect(third[0]).toBeCloseTo(second[0] + 0.5, 9);
    node.stop();
  });

  const decoded = { duration: 60 } as AudioBuffer;
  const failing = (index: number) => { if (index === 2) throw new Error("damaged"); };

  it("carries on from the same frame in the completely decoded clip when streaming fails", async () => {
    const recover = vi.fn(async () => decoded);
    const node = await open(decoderOf(120, failing).decoder, recover, { startSec: 10, endSec: 50, loop: false });
    const begin = node.start();
    await settle();
    await finish(context.bufferSources.slice(0, 1));
    expect(recover).toHaveBeenCalledTimes(1);
    expect(context.bufferSources).toHaveLength(3);
    const [time, offset, duration] = starts()[2];
    expect(context.bufferSources[2].buffer).toBe(decoded);
    expect([time - begin, offset, duration]).toEqual([expect.closeTo(1, 9), expect.closeTo(11, 9), expect.closeTo(39, 6)]);
    await finish(context.bufferSources.slice(1));
    expect(node.onended).toHaveBeenCalledTimes(1);
  });

  it("schedules the next loop before a long recovered pass ends", async () => {
    const node = await open(decoderOf(120, failing).decoder, vi.fn(async () => decoded), { startSec: 10, endSec: 35, loop: true });
    const begin = node.start();
    await settle();
    await finish(context.bufferSources.slice(0, 2));
    const [, , rest, again] = starts();
    expect(rest.slice(0, 2)).toEqual([expect.closeTo(begin + 1, 9), expect.closeTo(11, 9)]);
    expect(again).toEqual([expect.closeTo(begin + 25, 9), 10, expect.closeTo(25, 6)]);
    await finish(context.bufferSources.slice(2, 3));
    expect(starts()[4][0]).toBeCloseTo(begin + 50, 9);
    node.stop();
  });

  it("treats decoding that gets stuck as failed", async () => {
    vi.useFakeTimers();
    const recover = vi.fn(async () => decoded);
    const node = await open(decoderOf(120, (index) => index === 2 ? new Promise<void>(() => undefined) : undefined).decoder, recover);
    node.start();
    await finishWith(() => vi.advanceTimersByTimeAsync(0), context.bufferSources.slice(0, 1));
    expect(recover).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3000);
    expect(recover).toHaveBeenCalledTimes(1);
    expect(context.bufferSources.at(-1)!.buffer).toBe(decoded);
    node.stop();
  });

  it("plays what it has when the clip can't be decoded at all any more", async () => {
    const node = await open(decoderOf(120, failing).decoder);
    node.start();
    await settle();
    expect(node.onended).not.toHaveBeenCalled();
    await finish(context.bufferSources.slice());
    expect(context.bufferSources).toHaveLength(2);
    expect(node.onended).toHaveBeenCalledTimes(1);
  });

  it("changes speed from the same place in the clip, with later pieces timed for the new speed", async () => {
    const node = await open(decoderOf(120).decoder);
    const begin = node.start();
    await settle();
    const old = [...context.bufferSources];
    context.currentTime = begin + 1.2;
    node.setSpeed(2);
    await settle();

    const [first, second] = context.bufferSources.slice(old.length);
    const [time, offset] = first.start.mock.calls[0] as [number, number, number];
    expect((first.buffer as unknown as { index: number }).index).toBe(2);
    expect(time - begin).toBeCloseTo(1 + offset, 9);
    expect(first.playbackRate.value).toBe(2);
    expect(second.start.mock.calls[0][0]).toBeCloseTo(time + (0.5 - offset) / 2, 9);
    expect(old.every((source) => source.stop.mock.calls[0][0] > time)).toBe(true);
    node.stop();
  });

  it("still ends when the speed changes in the clip's last moment", async () => {
    const node = await open(decoderOf(2).decoder);
    const begin = node.start();
    await settle();
    context.currentTime = begin + 0.99;
    node.setSpeed(2);
    await settle();
    for (const source of [...context.bufferSources]) source.onended?.();
    await settle();
    expect(node.onended).toHaveBeenCalledTimes(1);
  });
});
