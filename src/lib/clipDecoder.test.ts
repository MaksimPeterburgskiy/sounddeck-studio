import { BufferTarget, EncodedAudioPacketSource, EncodedPacket, Output, WebMOutputFormat } from "mediabunny";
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

/** Stands in for WebCodecs. A decoded frame's value is the number at the end of the packet it came from. */
class FakeAudioData {
  readonly format = "f32-planar";
  readonly numberOfChannels = 1;
  constructor(private readonly packet: number, readonly timestamp: number, readonly numberOfFrames: number, readonly sampleRate: number) {}
  get duration() { return (this.numberOfFrames / this.sampleRate) * 1e6; }
  copyTo(output: Float32Array) { output.fill(this.packet / 32768); }
  close() {}
}

function fakeCodecs() {
  const decoded: number[] = [];
  vi.stubGlobal("AudioData", FakeAudioData);
  vi.stubGlobal("EncodedAudioChunk", class {
    readonly data: Uint8Array;
    readonly timestamp: number;
    constructor(init: { data: Uint8Array; timestamp: number }) { this.data = init.data.slice(); this.timestamp = init.timestamp; }
  });
  vi.stubGlobal("AudioDecoder", class {
    static isConfigSupported = async () => ({ supported: true });
    state = "unconfigured";
    decodeQueueSize = 0;
    private config!: AudioDecoderConfig;
    constructor(private readonly init: { output: (data: FakeAudioData) => void }) {}
    addEventListener() {}
    configure(config: AudioDecoderConfig) { this.config = config; this.state = "configured"; }
    decode({ data, timestamp }: { data: Uint8Array; timestamp: number }) {
      const packet = data[data.length - 2] * 256 + data[data.length - 1];
      decoded.push(packet);
      queueMicrotask(() => {
        if (this.state !== "closed") this.init.output(new FakeAudioData(packet, timestamp, this.config.codec === "opus" ? 2880 : 1024, this.config.sampleRate));
      });
    }
    async flush() {}
    close() { this.state = "closed"; }
  });
  return decoded;
}

/** The packet every `frames`th frame came from, for the first `total` frames of a region. */
async function packetsOf(duration: number, region: ClipRegion, frames: number, total = Infinity) {
  const values: number[] = [];
  const decoder = await ClipDecoder.open("clip", duration);
  for await (const chunk of decoder.chunks(region, 48000)) {
    values.push(...chunk.buffer.getChannelData(0).subarray(0, chunk.frames));
    if (values.length >= total) break;
  }
  const packets = values.slice(0, total).map((value) => Math.round(value * 32768));
  return { length: packets.length, packets: packets.filter((_, index) => index % frames === 0) };
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index);

describe("ClipDecoder with recordings made in the app", () => {
  interface Packet { ms: number; mode?: number; count?: number }
  const PACKET = 2880;
  const COUNT = 200;
  const DURATION = COUNT * 0.06;

  /** 60 ms packets stamped when they were captured: up to 15 ms early, and drifting away from the audio. */
  const captured = (count = COUNT): Packet[] => range(0, count).map((index) => ({ ms: index * 60 - Math.floor(index / 4) - (index % 4) * 5 }));

  async function serveRecording(packets: Packet[], preSkip = 0) {
    const target = new BufferTarget();
    const output = new Output({ format: new WebMOutputFormat(), target });
    const source = new EncodedAudioPacketSource("opus");
    output.addAudioTrack(source);
    await output.start();
    const description = new Uint8Array([...new TextEncoder().encode("OpusHead"), 1, 1, preSkip & 255, preSkip >> 8, 0x80, 0xbb, 0, 0, 0, 0, 0]);
    // 0xff is a music mode holding as many 20 ms pieces as the next byte says.
    for (const [index, { ms, mode = 0xff, count = 3 }] of packets.entries()) {
      await source.add(new EncodedPacket(new Uint8Array([mode, count, index >> 8, index & 255]), "key", ms / 1000, 0.06), {
        decoderConfig: { codec: "opus", sampleRate: 48000, numberOfChannels: 1, description }
      });
    }
    await output.finalize();
    serve(target.buffer!);
  }

  it("joins the packets in order whatever time they are stamped with", async () => {
    fakeCodecs();
    await serveRecording(captured());
    expect(await packetsOf(DURATION, { startSec: 0, endSec: DURATION, loop: false }, PACKET)).toEqual({ length: COUNT * PACKET, packets: range(0, COUNT) });
  });

  it("starts a trimmed recording at the right packet, decoding only a little before it", async () => {
    const decoded = fakeCodecs();
    await serveRecording(captured());
    expect(await packetsOf(DURATION, { startSec: 9, endSec: 10.2, loop: false }, PACKET)).toEqual({ length: 20 * PACKET, packets: range(150, 170) });
    expect(decoded[0]).toBeGreaterThan(130);
    expect(decoded[0]).toBeLessThan(140);
  });

  it("loops to the very end without losing or repeating a packet", async () => {
    fakeCodecs();
    await serveRecording(captured());
    const pass = range(190, 200);
    expect((await packetsOf(DURATION, { startSec: 11.4, endSec: DURATION, loop: true }, PACKET, 25 * PACKET)).packets).toEqual([...pass, ...pass, ...pass.slice(0, 5)]);
  });

  it.each<[string, Packet[], string]>([
    ["is missing a packet", captured().filter((_, index) => index !== 90), "doesn't match"],
    ["has a packet too many", captured(COUNT + 1), "doesn't match"],
    ["has a packet of another length", captured().map((packet, index) => index === 90 ? { ...packet, count: 2 } : packet), "irregular"],
    ["has a speech-mode packet", captured().map((packet, index) => index === 90 ? { ...packet, mode: 0x0b } : packet), "Speech-mode"]
  ])("refuses a recording that %s", async (_name, packets, reason) => {
    fakeCodecs();
    await serveRecording(packets);
    await expect(ClipDecoder.open("clip", DURATION)).rejects.toThrow(reason);
  });

  it("still trusts the times in files from other encoders", async () => {
    fakeCodecs();
    await serveRecording(captured(), 312);
    await expect(ClipDecoder.open("clip", DURATION)).rejects.toThrow("doesn't match");
  });
});

describe("ClipDecoder with raw AAC", () => {
  const COUNT = 300;
  const FRAME_BYTES = 9;
  const DURATION = (COUNT * 1024) / 48000;
  const whole = { startSec: 0, endSec: DURATION, loop: false };

  /** AAC-LC, 48 kHz, mono, without a checksum. The two bytes after each header hold the packet's number. */
  function aac(count = COUNT) {
    const bytes = new Uint8Array(count * FRAME_BYTES);
    range(0, count).forEach((index) => {
      bytes.set([0xff, 0xf1, 0x4c, 0x40, FRAME_BYTES >> 3, ((FRAME_BYTES & 7) << 5) | 0x1f, 0xfc, index >> 8, index & 255], index * FRAME_BYTES);
    });
    return bytes;
  }

  it("streams every packet", async () => {
    fakeCodecs();
    serve(aac().buffer);
    expect(await packetsOf(DURATION, whole, 1024)).toEqual({ length: COUNT * 1024, packets: range(0, COUNT) });
  });

  it("keeps the last AAC sample when the imported length rounds down at 44.1 kHz", async () => {
    fakeCodecs();
    serve(aac(6).buffer);
    const rate = 44100;
    const exact = (6 * 1024) / 48000;
    const imported = Math.floor(exact * rate) / rate;
    const play = async (duration: number) => {
      const decoder = await ClipDecoder.open("clip.aac", duration);
      const chunks = decoder.chunks({ ...whole, endSec: imported }, rate);
      const samples: number[] = [];
      for await (const { buffer, frames } of chunks) samples.push(...buffer.getChannelData(0).subarray(0, frames));
      expect(samples).toHaveLength(Math.floor(exact * rate));
      return samples;
    };
    expect(await play(imported)).toEqual(await play(exact));
  });

  it("leaves a trimmed start to a complete decode", async () => {
    fakeCodecs();
    serve(aac().buffer);
    await expect(packetsOf(DURATION, { ...whole, startSec: 1 }, 1024)).rejects.toThrow("from its beginning");
  });

  const junk = new Uint8Array(20);
  it.each<[string, Uint8Array[], string]>([
    ["is missing a packet", [aac(COUNT - 1)], "doesn't match"],
    ["has a packet too many", [aac(COUNT + 1)], "doesn't match"],
    ["has something else between two packets", [aac(200), junk, aac(100)], "damaged"],
    ["changes its format", [aac(200), aac(100).map((byte, at) => at % FRAME_BYTES === 2 ? 0x50 : byte)], "damaged"],
    ["ends in the middle of a packet", [aac().subarray(0, -1)], "cut off"]
  ])("refuses a file that %s", async (_name, parts, reason) => {
    fakeCodecs();
    serve(await new Blob(parts as BlobPart[]).arrayBuffer());
    await expect(ClipDecoder.open("clip", DURATION)).rejects.toThrow(reason);
  });
});
