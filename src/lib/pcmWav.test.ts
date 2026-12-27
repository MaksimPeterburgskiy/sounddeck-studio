import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzePcmWav, parsePcmWav } from "./pcmWav";
import { makeWaveform } from "./waveform";
import { makeSound } from "./testing/webAudioFakes";

function wav({ format = 1, channels = 2, rate = 96000, bits = 24, frames = 3000001, info = false, mask = 3 } = {}) {
  const fmtSize = format === 0xfffe ? 40 : 16;
  const start = 20 + fmtSize + (info ? 12 : 0) + 8;
  const stride = channels * bits / 8;
  const size = start + frames * stride;
  const header = new ArrayBuffer(start);
  const view = new DataView(header);
  const tag = (offset: number, text: string) => new Uint8Array(header, offset, 4).set(new TextEncoder().encode(text));
  tag(0, "RIFF");
  view.setUint32(4, size - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, fmtSize, true);
  view.setUint16(20, format, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * stride, true);
  view.setUint16(32, stride, true);
  view.setUint16(34, bits, true);
  if (format === 0xfffe) {
    view.setUint16(36, 22, true);
    view.setUint16(38, bits, true);
    view.setUint32(40, mask, true);
    // 00000001-0000-0010-8000-00aa00389b71
    view.setUint32(44, 1, true);
    view.setUint16(50, 0x10, true);
    view.setUint32(52, 0x800000aa);
    view.setUint32(56, 0x00389b71);
  }
  if (info) {
    tag(20 + fmtSize, "LIST");
    view.setUint32(24 + fmtSize, 4, true);
    tag(28 + fmtSize, "INFO");
  }
  tag(start - 8, "data");
  view.setUint32(start - 4, frames * stride, true);
  return { header, size };
}

describe("PCM WAV analysis", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("counts complete sample frames and skips a bounded INFO tag", () => {
    const stereo = wav();
    expect(parsePcmWav(stereo.header, stereo.size)).toMatchObject({ frames: 3000001, rate: 96000, start: 44 });
    const mono = wav({ channels: 1, rate: 44100, bits: 16, info: true });
    expect(parsePcmWav(mono.header, mono.size)).toMatchObject({ frames: 3000001, rate: 44100, start: 56 });
  });

  it.each([[1, 0x4, 16], [2, 0x3, 24], [6, 0x3f, 24], [6, 0x60f, 24]])(
    "accepts extensible PCM with %i channels, mask %i and %i bits", (channels, mask, bits) => {
      const { header, size } = wav({ format: 0xfffe, channels, mask, bits, info: true });
      expect(parsePcmWav(header, size)).toMatchObject({ channels, frames: 3000001, start: 80 });
    }
  );

  it.each([
    ["float subtype", 44, 3],
    ["unknown GUID with a PCM prefix", 59, 0],
    ["20 valid bits in a 24-bit container", 38, 20],
    ["short extension", 36, 20],
    ["short format chunk", 16, 16]
  ] as const)("declines extensible WAV with %s", (_reason, offset, value) => {
    const { header, size } = wav({ format: 0xfffe });
    new DataView(header).setUint8(offset, value);
    expect(parsePcmWav(header, size)).toBeUndefined();
  });

  it.each([
    { format: 0xfffe, mask: 0 }, { format: 0xfffe, mask: 0x3f }, { format: 0xfffe, channels: 6, mask: 0x707 },
    { format: 3, bits: 32 }, { format: 6 }, { bits: 8 }, { channels: 6 }, { rate: 22050 }
  ])(
    "declines unsupported audio %o", (options) => {
      const { header, size } = wav(options);
      expect(parsePcmWav(header, size)).toBeUndefined();
    }
  );

  it("declines truncated headers, extra data, and malformed chunks", () => {
    const extended = wav({ format: 0xfffe });
    expect(parsePcmWav(extended.header.slice(0, 59), extended.size)).toBeUndefined();
    const { header, size } = wav({ info: true });
    expect(parsePcmWav(header.slice(0, 43), size)).toBeUndefined();
    expect(parsePcmWav(header, size + 2)).toBeUndefined();
    const view = new DataView(header);
    view.setUint32(40, 0xffffffff, true);
    expect(parsePcmWav(header, size)).toBeUndefined();
    view.setUint32(40, 4, true);
    view.setUint32(52, size - 57, true);
    expect(parsePcmWav(header, size)).toBeUndefined();
  });

  it("reduces a non-cacheable clip to metadata without double counting overlapping frames", async () => {
    const frames = 3000001;
    const { header, size } = wav({ frames });
    const file = new Uint8Array(size);
    file.set(new Uint8Array(header));
    // Vary the level across bucket and read boundaries, with a partial final bucket.
    for (let i = 0; i < frames; i++) file[44 + i * 6 + 2] = i % 23;
    const readMediaRange = async (_path: string, start: number, end: number) => file.buffer.slice(start, end);
    vi.stubGlobal("window", { sounddeck: { readMediaRange } });
    function decode(bytes: ArrayBuffer) {
      const data = new Uint8Array(bytes);
      const samples = new Float32Array((data.length - 44) / 6);
      for (let i = 0; i < samples.length; i++) samples[i] = data[44 + i * 6 + 2] / 128;
      return { numberOfChannels: 2, sampleRate: 96000, length: samples.length, getChannelData: () => samples } as unknown as AudioBuffer;
    }
    const context = { sampleRate: 96000, decodeAudioData: async (bytes: ArrayBuffer) => decode(bytes) } as OfflineAudioContext;
    const result = await analyzePcmWav(makeSound({ mediaPath: "clip.wav", size }), context, 0);
    expect(result).toEqual({ duration: frames / 96000, waveform: makeWaveform(decode(file.buffer)) });
  });

  it("keeps analysis bounded when resampling the final chunk rounds down by one frame", async () => {
    const rate = 48000, target = 44100;
    const { header, size } = wav({ rate, bits: 16, frames: 101 * rate });
    const readMediaRange = async (_path: string, start: number, end: number) => {
      const bytes = new Uint8Array(end - start);
      if (start === 0) bytes.set(new Uint8Array(header));
      return bytes.buffer;
    };
    vi.stubGlobal("window", { sounddeck: { readMediaRange } });
    const decodeAudioData = async (bytes: ArrayBuffer) => {
      expect(bytes.byteLength).toBeLessThan(4 * 1024 * 1024);
      const frames = new DataView(bytes).getUint32(40, true) / 4;
      // Blink truncates each conversion. 1.01 s produces 44,540 frames,
      // but the whole clip needs 44,100 frames after the 441-frame overlap.
      const length = Math.floor(frames / (rate / target));
      return { numberOfChannels: 2, sampleRate: target, length, getChannelData: () => new Float32Array(length).fill(0.0625) };
    };
    const context = { sampleRate: target, decodeAudioData } as unknown as OfflineAudioContext;
    const result = await analyzePcmWav(makeSound({ mediaPath: "clip.wav", size }), context, 0);
    expect(result).toEqual({ duration: 101, waveform: Array(48).fill(0.6) });
  });

  it("leaves warm fractional-rate playback on the whole-file decoder", async () => {
    const { header, size } = wav({ rate: 44100 });
    const file = new Uint8Array(size);
    file.set(new Uint8Array(header));
    file[size - 1] = 42;
    const readMediaRange = async (_path: string, start: number, end: number) => file.buffer.slice(start, end);
    vi.stubGlobal("window", { sounddeck: { readMediaRange } });
    const decoded = {} as AudioBuffer;
    const decodeAudioData = vi.fn(async (bytes: ArrayBuffer) => {
      expect(bytes.byteLength).toBe(size);
      expect(new Uint8Array(bytes)[size - 1]).toBe(42);
      return decoded;
    });
    const context = { sampleRate: 48000, decodeAudioData } as unknown as OfflineAudioContext;
    expect(await analyzePcmWav(makeSound({ mediaPath: "clip.wav", size }), context, Infinity)).toBe(decoded);
    expect(decodeAudioData).toHaveBeenCalledTimes(1);
  });
});
