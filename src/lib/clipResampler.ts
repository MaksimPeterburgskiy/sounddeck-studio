const TAPS = 32;
const REACH = TAPS / 2;
// Chromium's decodeAudioData uses this kernel, so a streamed clip sounds the same as a decoded one.
const CUTOFF = 0.9;

/**
 * Sample-rate conversion for audio that arrives in pieces. Every output frame is computed from its
 * absolute position in the file, so the result does not depend on where the pieces were split.
 */
export class ClipResampler {
  private readonly up: number;
  private readonly down: number;
  /** One row of taps per fractional position. Undefined when the rates match. */
  private readonly kernels?: Float32Array;

  constructor(inputRate: number, outputRate: number) {
    const divisor = greatestCommonDivisor(inputRate, outputRate);
    this.up = outputRate / divisor;
    this.down = inputRate / divisor;
    if (this.up === this.down) return;
    // Every pair of common rates needs far fewer. Don't build a huge table for an odd one.
    if (this.up > 2048) throw new Error(`Can't convert ${inputRate} Hz audio to ${outputRate} Hz in pieces.`);
    const cutoff = CUTOFF * Math.min(1, this.up / this.down);
    this.kernels = new Float32Array(this.up * TAPS);
    for (let phase = 0; phase < this.up; phase += 1) {
      for (let tap = 0; tap < TAPS; tap += 1) {
        const distance = tap - REACH + 1 - phase / this.up;
        const x = Math.PI * distance * cutoff;
        const turn = (Math.PI * distance) / REACH;
        const blackman = 0.42 + 0.5 * Math.cos(turn) + 0.08 * Math.cos(2 * turn);
        this.kernels[phase * TAPS + tap] = cutoff * (x === 0 ? 1 : Math.sin(x) / x) * blackman;
      }
    }
  }

  /** The first input frame an output frame depends on. */
  firstInput(outputFrame: number) {
    return this.inputFrame(outputFrame) - (this.kernels ? REACH - 1 : 0);
  }

  /** The input frame after the last one an output frame depends on. */
  endInput(outputFrame: number) {
    return this.inputFrame(outputFrame) + (this.kernels ? REACH : 0) + 1;
  }

  /** Fill `output`, starting at `outputFrame`, from `input`, whose first element is `inputFrame`. */
  render(input: Float32Array, inputFrame: number, output: Float32Array, outputFrame: number) {
    const { up, down, kernels } = this;
    let first = this.firstInput(outputFrame) - inputFrame;
    if (!kernels) {
      output.set(input.subarray(first, first + output.length));
      return;
    }
    let phase = (outputFrame * down) % up;
    for (let frame = 0; frame < output.length; frame += 1) {
      const kernel = phase * TAPS;
      let sum = 0;
      for (let tap = 0; tap < TAPS; tap += 1) sum += input[first + tap] * kernels[kernel + tap];
      output[frame] = sum;
      phase += down;
      while (phase >= up) {
        phase -= up;
        first += 1;
      }
    }
  }

  /** The input frame at or just before an output frame. */
  private inputFrame(outputFrame: number) {
    return Math.floor((outputFrame * this.down) / this.up);
  }
}

function greatestCommonDivisor(a: number, b: number): number {
  return b ? greatestCommonDivisor(b, a % b) : a;
}
