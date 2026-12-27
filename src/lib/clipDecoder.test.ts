import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClipDecoder, type ClipRegion } from "./clipDecoder";
import { FakeAudioBuffer } from "./testing/webAudioFakes";

const RATE = 8000;

/** A 16-bit stereo WAV whose left channel counts frames (up to 30000) and whose right channel is its negative. */
function countingWav(frames: number) {
  const bytes = new ArrayBuffer(44 + frames * 4);
  const view = new DataView(bytes);
  const text = (at: number, value: string) => [...value].forEach((letter, index) => view.setUint8(at + index, letter.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + frames * 4, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, frames * 4, true);
  for (let frame = 0; frame < frames; frame += 1) {
    view.setInt16(44 + frame * 4, frame % 30000, true);
    view.setInt16(46 + frame * 4, -(frame % 30000), true);
  }
  return bytes;
}

function serve(file: ArrayBuffer) {
  const readMediaRange = vi.fn(async (_path: string, start: number, end: number) => file.slice(start, end));
  vi.stubGlobal("window", { sounddeck: { getMediaSize: async () => file.byteLength, readMediaRange } });
  return readMediaRange;
}

/** The first `count` frames of a region, as the frame numbers they came from. */
async function framesOf(region: ClipRegion, count = Infinity, rate = RATE) {
  const decoder = await ClipDecoder.open("clip.wav");
  const frames: number[] = [];
  const right: number[] = [];
  for await (const chunk of decoder.chunks(region, rate)) {
    // Every piece also carries the frame that follows it.
    expect(chunk.buffer.length).toBe(chunk.frames + 1);
    const [left, other] = [0, 1].map((channel) => [...chunk.buffer.getChannelData(channel)].slice(0, chunk.frames));
    frames.push(...left.map((value) => Math.round(value * 32768)));
    right.push(...other.map((value) => 0 - Math.round(value * 32768)));
    if (frames.length >= count) break;
  }
  expect(right).toEqual(frames);
  return frames.slice(0, count);
}

const count = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => (from + index) % 30000);

beforeEach(() => {
  vi.stubGlobal("AudioBuffer", class extends FakeAudioBuffer {
    constructor(options: AudioBufferOptions) {
      super(options.numberOfChannels, options.length, options.sampleRate);
    }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ClipDecoder", () => {
  it("decodes exactly the trimmed frames without reading the rest of the file", async () => {
    const file = countingWav(RATE * 200);
    const read = serve(file);
    expect(await framesOf({ startSec: 1.5, endSec: 3.25, loop: false })).toEqual(count(12000, 26000));
    expect(read.mock.calls.reduce((bytes, [, start, end]) => bytes + end - start, 0)).toBeLessThan(file.byteLength / 4);
  });

  it.each([["kept in memory", 1, 1.75], ["decoded again each time", 1, 12]])("wraps a loop without losing or repeating a frame (%s)", async (_name, startSec, endSec) => {
    serve(countingWav(RATE * 20));
    const pass = count(startSec * RATE, endSec * RATE);
    expect(await framesOf({ startSec, endSec, loop: true }, pass.length * 2 + 100)).toEqual([...pass, ...pass, ...pass.slice(0, 100)]);
  });

  it("converts to the output's rate, keeping the length", async () => {
    serve(countingWav(RATE * 3));
    const frames = await framesOf({ startSec: 0.5, endSec: 2, loop: false }, Infinity, 48000);
    expect(frames).toHaveLength(72000);
    expect(Math.abs(frames[36000] - 10000)).toBeLessThan(20);
  });

  it("fails when the file ends well before the region does", async () => {
    serve(countingWav(RATE * 2));
    await expect(framesOf({ startSec: 0, endSec: 5, loop: false })).rejects.toThrow("earlier than expected");
  });

  it("fails instead of repeating a loop with nothing in it", async () => {
    serve(countingWav(RATE * 2));
    await expect(framesOf({ startSec: 2, endSec: 2.05, loop: true })).rejects.toThrow("no audio");
  });

  it("rejects files it can't read", async () => {
    serve(new ArrayBuffer(4096));
    await expect(ClipDecoder.open("clip.wav")).rejects.toThrow();
  });
});
