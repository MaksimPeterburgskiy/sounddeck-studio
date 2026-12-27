import { describe, expect, it, vi } from "vitest";
import { fitPeaks, makeWaveform } from "./waveform";

function audioBuffer(data: Float32Array): AudioBuffer {
  return { getChannelData: () => data } as unknown as AudioBuffer;
}

describe("makeWaveform", () => {
  it("returns the default number of buckets", () => {
    const peaks = makeWaveform(audioBuffer(new Float32Array(96).fill(0.25)));

    expect(peaks).toHaveLength(48);
  });

  it("returns the requested number of buckets", () => {
    const peaks = makeWaveform(audioBuffer(new Float32Array(32).fill(0.25)), 8);

    expect(peaks).toHaveLength(8);
  });

  it("returns zero peaks for silent data", () => {
    expect(makeWaveform(audioBuffer(new Float32Array(8)), 4)).toEqual([0, 0, 0, 0]);
  });

  it("clamps loud peaks to one", () => {
    expect(makeWaveform(audioBuffer(new Float32Array(8).fill(1)), 4)).toEqual([1, 1, 1, 1]);
  });

  it("handles data shorter than the bucket count", () => {
    const buffer = audioBuffer(new Float32Array([0.0625, 0.125]));
    const peaks = [0.6, Math.sqrt(0.125) * 2.4, 0, 0, 0];

    expect(makeWaveform(buffer, 5)).toEqual(peaks);
    expect(makeWaveform(buffer, 5)).toEqual(peaks);
  });

  it("preserves the full-block peaks when there are leftover samples", () => {
    const buffer = audioBuffer(new Float32Array([0, -0.125, 0.25, 0.25, 0, 0, 1]));
    const peaks = [0.6, 1, 0];

    expect(makeWaveform(buffer, 3)).toEqual(peaks);
    expect(makeWaveform(buffer, 3)).toEqual(peaks);
  });

  it("reads channel zero once per bucket count and protects cached peaks from callers", () => {
    const buffer = audioBuffer(new Float32Array([0.0625, 0.0625, 0.125, 0.125]));
    const getChannelData = vi.spyOn(buffer, "getChannelData");
    const peaks = makeWaveform(buffer, 2);
    peaks[0] = 0;

    expect(makeWaveform(buffer, 4)).toEqual([0.6, 0.6, Math.sqrt(0.125) * 2.4, Math.sqrt(0.125) * 2.4]);
    expect(makeWaveform(buffer, 2)).toEqual([0.6, Math.sqrt(0.125) * 2.4]);
    expect(getChannelData.mock.calls).toEqual([[0], [0]]);
  });
});

describe("fitPeaks", () => {
  it("keeps short waveforms unchanged", () => {
    const peaks = [0.1, 0.5, 0.3];

    expect(fitPeaks(peaks, 4)).toBe(peaks);
  });

  it("downsamples long waveforms to the loudest peak per group", () => {
    expect(fitPeaks([0.1, 0.9, 0.2, 0.3, 0.8, 0.4], 3)).toEqual([0.9, 0.3, 0.8]);
  });
});
