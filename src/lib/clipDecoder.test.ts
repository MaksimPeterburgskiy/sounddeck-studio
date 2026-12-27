import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClipDecoder, type ClipRegion } from "./clipDecoder";
import { FakeAudioBuffer } from "./testing/webAudioFakes";
import { makeWaveform } from "./waveform";

const RATE = 8000;

/** A 16-bit stereo WAV whose left channel counts frames (up to 30000) and whose right channel is its negative. */
function countingWav(frames: number, bits = 16) {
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
  view.setUint16(34, bits, true);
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
async function framesOf(duration: number, region: ClipRegion, count = Infinity, rate = RATE) {
  const decoder = await ClipDecoder.open("clip.wav", duration);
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
    expect(await framesOf(200, { startSec: 1.5, endSec: 3.25, loop: false })).toEqual(count(12000, 26000));
    expect(read.mock.calls.reduce((bytes, [, start, end]) => bytes + end - start, 0)).toBeLessThan(file.byteLength / 4);
  });

  it.each([["kept in memory", 1, 1.75], ["decoded again each time", 1, 12]])("wraps a loop without losing or repeating a frame (%s)", async (_name, startSec, endSec) => {
    serve(countingWav(RATE * 20));
    const pass = count(startSec * RATE, endSec * RATE);
    expect(await framesOf(20, { startSec, endSec, loop: true }, pass.length * 2 + 100)).toEqual([...pass, ...pass, ...pass.slice(0, 100)]);
  });

  it("converts to the output's rate, keeping the length", async () => {
    serve(countingWav(RATE * 3));
    const frames = await framesOf(3, { startSec: 0.5, endSec: 2, loop: false }, Infinity, 48000);
    expect(frames).toHaveLength(72000);
    expect(Math.abs(frames[36000] - 10000)).toBeLessThan(20);
  });

  it("draws the same bars as the completely decoded clip", async () => {
    const seconds = 130.01;
    const file = countingWav(Math.round(RATE * seconds));
    serve(file);
    const decoded = new FakeAudioBuffer(1, Math.round(RATE * seconds), RATE);
    decoded.getChannelData(0).forEach((_, frame, data) => { data[frame] = (frame % 30000) / 32768; });
    const decoder = await ClipDecoder.open("clip.wav", seconds);
    const expected = makeWaveform(decoded as unknown as AudioBuffer, 120);
    for (const rate of [RATE, RATE * 6]) {
      const bars = await decoder.waveform(rate, 120);
      expect(bars).toHaveLength(120);
      bars.forEach((bar, index) => expect(bar).toBeCloseTo(expected[index], 9));
    }
  });

  it("finds the length of a new file that wasn't decoded yet, as a complete decode rounds it", async () => {
    serve(countingWav(RATE * 3 + 1));
    const decoder = await ClipDecoder.open("clip.wav");
    expect(decoder.duration(RATE)).toBe((RATE * 3 + 1) / RATE);
    expect(decoder.duration(44100)).toBe(Math.floor((RATE * 3 + 1) * 5.5125) / 44100);
  });

  it("refuses a new WAV cut with a header but no audio", async () => {
    serve(countingWav(RATE).slice(0, 44));
    const decoder = await ClipDecoder.open("cut.wav");
    await expect(decoder.waveform(RATE, 48)).rejects.toThrow("no audio");
  });

  it("stops reading when the bars aren't needed any more", async () => {
    const readMediaRange = serve(countingWav(RATE * 400));
    const decoder = await ClipDecoder.open("clip.wav", 400);
    const closed = new AbortController();
    const bars = decoder.waveform(RATE, 120, closed.signal);
    closed.abort();
    await expect(bars).rejects.toThrow();
    const reads = readMediaRange.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readMediaRange.mock.calls.length).toBe(reads);
  });

  it("keeps the last input sample when the imported duration was rounded down to an output frame", async () => {
    serve(countingWav(RATE + 2));
    const rate = 11025;
    const exact = (RATE + 2) / RATE;
    const imported = Math.floor(exact * rate) / rate;
    const tail = { startSec: 0.99, endSec: imported, loop: false };
    expect(await framesOf(imported, tail, Infinity, rate)).toEqual(await framesOf(exact, tail, Infinity, rate));
  });

  it("repeats a short loop from memory in pieces worth scheduling", async () => {
    const read = serve(countingWav(RATE * 20));
    const chunks = (await ClipDecoder.open("clip.wav", 20)).chunks({ startSec: 1, endSec: 1.3, loop: true }, RATE);
    await chunks.next();
    const reads = read.mock.calls.length;
    const [first, second] = [(await chunks.next()).value!, (await chunks.next()).value!];
    expect(first.frames).toBe(7 * 0.3 * RATE);
    expect(second.buffer).toBe(first.buffer);
    expect(read).toHaveBeenCalledTimes(reads);
  });

  it("fails instead of repeating a loop with nothing in it", async () => {
    serve(countingWav(RATE * 2));
    await expect(framesOf(2, { startSec: 2, endSec: 2, loop: true })).rejects.toThrow("no audio");
  });

  it.each([["shorter", 2.1], ["longer", 1.9]])("refuses a file that is %s than its decoded audio", async (_name, duration) => {
    serve(countingWav(RATE * 2));
    await expect(ClipDecoder.open("clip.wav", duration)).rejects.toThrow("doesn't match");
  });

  it("refuses formats that would sound different", async () => {
    serve(countingWav(RATE * 2, 8));
    await expect(ClipDecoder.open("clip.wav", 2)).rejects.toThrow("can't be streamed");
  });

  it("refuses files it can't read", async () => {
    serve(new ArrayBuffer(4096));
    await expect(ClipDecoder.open("clip.wav", 2)).rejects.toThrow();
  });
});
