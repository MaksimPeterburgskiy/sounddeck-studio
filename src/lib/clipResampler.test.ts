import { describe, expect, it } from "vitest";
import { ClipResampler } from "./clipResampler";

const tone = (rate: number, frames: number, frequency = 1000) =>
  Float32Array.from({ length: frames }, (_, frame) => Math.sin((2 * Math.PI * frequency * frame) / rate));

/** Convert `input` in pieces of the given sizes, handing over only the frames each piece asks for. */
function convert(input: Float32Array, inputRate: number, outputRate: number, start: number, sizes: number[]) {
  const resampler = new ClipResampler(inputRate, outputRate);
  const result: number[] = [];
  for (const size of sizes) {
    const from = resampler.firstInput(start);
    const to = resampler.endInput(start + size - 1);
    const output = new Float32Array(size);
    resampler.render(input.slice(from, to), from, output, start);
    result.push(...output);
    start += size;
  }
  return result;
}

describe("ClipResampler", () => {
  it.each([[44100, 48000], [48000, 44100], [22050, 48000], [96000, 48000]])("keeps a tone in place from %i Hz to %i Hz", (inputRate, outputRate) => {
    const expected = tone(outputRate, 6000).subarray(3000, 5000);
    const output = convert(tone(inputRate, inputRate), inputRate, outputRate, 3000, [2000]);
    expect(Math.max(...output.map((value, frame) => Math.abs(value - expected[frame])))).toBeLessThan(0.002);
  });

  it("gives the same result however the output is split", () => {
    const input = tone(44100, 44100, 5000);
    expect(convert(input, 44100, 48000, 777, [1, 499, 1000, 500])).toEqual(convert(input, 44100, 48000, 777, [2000]));
  });

  it("passes matching rates through untouched", () => {
    const input = tone(48000, 200);
    expect(convert(input, 48000, 48000, 20, [30, 70])).toEqual([...input.subarray(20, 120)]);
  });

  it("refuses rates that would need an unreasonable table", () => {
    expect(() => new ClipResampler(44100, 47999)).toThrow("in pieces");
  });
});
