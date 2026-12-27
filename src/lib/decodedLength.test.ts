import { type InputFormat, MP3, MP4, OGG, WAVE } from "mediabunny";
import { describe, expect, it } from "vitest";
import { decodedLength } from "./decodedLength";

const ascii = (value: string) => [...value].map((letter) => letter.charCodeAt(0));
const u32 = (value: number) => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const zeros = (count: number) => Array<number>(count).fill(0);
const box = (type: string, ...content: number[]) => [...u32(8 + content.length), ...ascii(type), ...content];

function lengthOf(format: InputFormat, file: number[], stated: number, sampleRate = 44100) {
  return decodedLength(format, stated, sampleRate, async (start, end) => new DataView(new Uint8Array(file.slice(start, end)).buffer));
}

/** The start of an MP3 as FFmpeg writes it: an ID3 tag, then a frame that only holds the encoder's details. */
function mp3(padding: number, { sideInfo = 32, id3 = 300, encoder = "Lavc62.28" } = {}) {
  const tag = id3 ? [...ascii("ID3"), 4, 0, 0, 0, 0, id3 >> 7, id3 & 127, ...zeros(id3)] : [];
  const delay = 576;
  return [
    ...tag, 0xff, 0xfb, 0x50, 0, ...zeros(sideInfo), ...ascii("Info"), ...u32(15), ...zeros(112),
    ...ascii(encoder), ...zeros(12), delay >> 4, ((delay & 15) << 4) | (padding >> 8), padding & 255, ...zeros(40)
  ];
}

function mp4(playedMs: number, edits = 1) {
  const list = box("elst", ...zeros(4), ...u32(edits), ...u32(playedMs), ...u32(1024), ...u32(65536));
  return [
    ...box("ftyp", ...zeros(20)), ...box("mdat", ...zeros(5000)),
    ...box("moov", ...box("mvhd", ...zeros(12), ...u32(1000), ...zeros(84)), ...box("trak", ...box("tkhd", ...zeros(84)), ...box("edts", ...list)))
  ];
}

// The expected lengths are what decodeAudioData returned for FFmpeg's files with these headers.
describe("decodedLength", () => {
  it("uses the stated length where there is no padding", async () => {
    expect(await lengthOf(WAVE, [], 6554411)).toBe(6554411);
  });

  it.each([
    ["stereo", 6554927, mp3(1045), 6554411],
    ["mono at a low rate, no ID3 tag", 2976815, mp3(647, { sideInfo: 9, id3: 0 }), 2976697]
  ])("leaves out an MP3's padding (%s)", async (_name, stated, file, expected) => {
    expect(await lengthOf(MP3, file, stated)).toBe(expected);
  });

  it.each([["cut short by the edit list", 395777, 8974, 395753], ["ending before the edit list does", 280910, 6370, 280910]])("finds where an M4A ends (%s)", async (_name, stated, playedMs, expected) => {
    expect(await lengthOf(MP4, mp4(playedMs), stated)).toBe(expected);
  });

  it.each([
    ["another format", OGG, []],
    ["an MP3 from an unknown encoder", MP3, mp3(1045, { encoder: "Other" })],
    ["an MP3 without the encoder's details", MP3, zeros(500)],
    ["an M4A with several edits", MP4, mp4(8974, 2)],
    ["an M4A without its index", MP4, box("mdat", ...zeros(100))]
  ])("gives up on %s", async (_name, format, file) => {
    await expect(lengthOf(format, file, 100000)).rejects.toThrow();
  });
});
