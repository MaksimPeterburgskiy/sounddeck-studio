const MIN_LEVEL = 1e-12;
const toDb = (value) => 20 * Math.log10(Math.max(MIN_LEVEL, value));
const toGain = (db) => 10 ** (db / 20);
const timeCoefficient = (ms) => Math.exp(-1 / (sampleRate * ms * 0.001));
// Keep the original dB comparisons near boundaries where a linear conversion can round differently.
const FAST_PATH_MARGIN_DB = 1;

function readSample(input, index) {
  if (!input) return 0;
  const sample = input[index];
  return Number.isFinite(sample) ? sample : 0;
}

function updateNumbers(target, params, ranges) {
  if (!params || typeof params !== "object") return;
  for (const [key, [min, max]] of Object.entries(ranges)) {
    if (typeof params[key] === "number" && Number.isFinite(params[key])) {
      target[key] = Math.max(min, Math.min(max, params[key]));
    }
  }
}

class DynamicsProcessor extends AudioWorkletProcessor {
  constructor({ linearMeter = false } = {}) {
    super();
    this.disposed = false;
    this.reductionDb = 0;
    this.smoothCoefficient = timeCoefficient(10);
    this.linearMeter = linearMeter;
    this.meterEnabled = false;
    this.meterSamples = 0;
    this.meterMinimum = this.linearMeter ? 1 : 0;
    this.meterInterval = Math.max(1, Math.round(sampleRate * 0.05));
    this.meterMessage = { type: "gr", db: 0 };
    this.port.onmessage = (event) => {
      const message = event.data;
      if (message?.type === "dispose") this.disposed = true;
      if (message?.type === "params") this.setParams(message.params);
      if (message?.type === "meter" && typeof message.enabled === "boolean") {
        this.meterEnabled = message.enabled;
        this.meterSamples = 0;
        this.meterMinimum = this.linearMeter ? 1 : 0;
      }
    };
  }

  process(inputs, outputs) {
    if (this.disposed) return false;
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (output) {
      // Advance filter history through silence, but don't emit delayed samples during a gap.
      this.processBlock(input, output);
      if (!input) output.fill(0);
    }
    return true;
  }

  meter(value) {
    this.meterMinimum = Math.min(this.meterMinimum, value);
    this.meterSamples += 1;
    if (this.meterSamples < this.meterInterval) return;
    // The limiter already works in linear gain. Convert just the minimum once per interval.
    const db = this.linearMeter ? toDb(this.meterMinimum) : this.meterMinimum;
    this.meterMessage.db = Math.round(db * 10) / 10 || 0;
    this.port.postMessage(this.meterMessage);
    this.meterSamples = 0;
    this.meterMinimum = this.linearMeter ? 1 : 0;
  }
}

class CompressorProcessor extends DynamicsProcessor {
  constructor(options) {
    super();
    this.params = { thresholdDb: -18, ratio: 3, kneeDb: 6, attackMs: 5, releaseMs: 120, makeupDb: 3 };
    this.setParams(options?.processorOptions?.params);
    this.makeupGain = this.makeupTarget;
  }

  setParams(params) {
    updateNumbers(this.params, params, {
      thresholdDb: [-60, 0], ratio: [1, 20], kneeDb: [0, 24],
      attackMs: [0.1, 200], releaseMs: [10, 2000], makeupDb: [0, 24],
    });
    this.attackCoefficient = timeCoefficient(this.params.attackMs);
    this.releaseCoefficient = timeCoefficient(this.params.releaseMs);
    this.makeupTarget = toGain(this.params.makeupDb);
    this.slope = 1 / this.params.ratio - 1;
    this.halfKnee = this.params.kneeDb / 2;
    this.belowKnee = toGain(this.params.thresholdDb - this.halfKnee - FAST_PATH_MARGIN_DB);
  }

  processBlock(input, output) {
    const { thresholdDb, kneeDb } = this.params;
    const { slope, halfKnee, belowKnee, attackCoefficient, releaseCoefficient, makeupTarget, smoothCoefficient } = this;
    let { reductionDb, makeupGain } = this;
    for (let i = 0; i < output.length; i += 1) {
      const sample = readSample(input, i);
      const magnitude = Math.abs(sample);
      let target = 0;
      if (magnitude >= belowKnee) {
        const over = toDb(magnitude) - thresholdDb;
        if (over >= halfKnee) target = slope * over;
        else if (over > -halfKnee) target = slope * (over + halfKnee) ** 2 / (2 * kneeDb);
      }
      // Smooth branching peak detector in the gain computer's log domain.
      const coefficient = target < reductionDb ? attackCoefficient : releaseCoefficient;
      reductionDb = target + coefficient * (reductionDb - target);
      makeupGain = makeupTarget + smoothCoefficient * (makeupGain - makeupTarget);
      output[i] = (reductionDb === 0 ? sample : sample * toGain(reductionDb)) * makeupGain;
      if (this.meterEnabled) this.meter(reductionDb);
    }
    this.reductionDb = reductionDb;
    this.makeupGain = makeupGain;
  }
}

class ExpanderProcessor extends DynamicsProcessor {
  constructor(options) {
    super();
    this.params = { thresholdDb: -45, ratio: 3, attackMs: 2, holdMs: 60, releaseMs: 150, rangeDb: -30, hysteresisDb: 4 };
    this.envelope = 0;
    this.open = false;
    this.holdRemaining = 0;
    this.detectorAttack = timeCoefficient(1);
    this.detectorRelease = timeCoefficient(10);
    this.setParams(options?.processorOptions?.params);
  }

  setParams(params) {
    updateNumbers(this.params, params, {
      thresholdDb: [-80, 0], ratio: [1, 10], attackMs: [0.1, 100], holdMs: [0, 500],
      releaseMs: [10, 2000], rangeDb: [-80, 0], hysteresisDb: [0, 12],
    });
    this.attackCoefficient = timeCoefficient(this.params.attackMs);
    this.releaseCoefficient = timeCoefficient(this.params.releaseMs);
    this.holdSamples = Math.round(this.params.holdMs * sampleRate * 0.001);
    this.holdRemaining = Math.min(this.holdRemaining, this.holdSamples);
    const { thresholdDb, hysteresisDb, ratio, rangeDb } = this.params;
    this.aboveThreshold = toGain(thresholdDb + FAST_PATH_MARGIN_DB);
    this.holdThresholdDb = thresholdDb - hysteresisDb;
    this.slope = ratio - 1;
    const belowRange = this.slope > 0 ? toGain(thresholdDb + rangeDb / this.slope - FAST_PATH_MARGIN_DB) : 0;
    // A shallow slope can put the range limit below the detector's -240 dB floor.
    this.belowRange = belowRange > MIN_LEVEL ? belowRange : 0;
  }

  processBlock(input, output) {
    const { thresholdDb, rangeDb } = this.params;
    const { detectorAttack, detectorRelease, attackCoefficient, releaseCoefficient, holdSamples } = this;
    const { aboveThreshold, holdThresholdDb, slope, belowRange } = this;
    let { envelope, open, holdRemaining, reductionDb } = this;
    for (let i = 0; i < output.length; i += 1) {
      const sample = readSample(input, i);
      const magnitude = Math.abs(sample);
      const detectorCoefficient = magnitude > envelope ? detectorAttack : detectorRelease;
      envelope = magnitude + detectorCoefficient * (envelope - magnitude);
      let target = 0;
      if (envelope > aboveThreshold) {
        open = true;
        holdRemaining = holdSamples;
      } else if (!open && envelope < belowRange) {
        target = rangeDb;
      } else {
        const level = toDb(envelope);
        if (level >= thresholdDb) open = true;
        if (open) {
          if (level >= holdThresholdDb) holdRemaining = holdSamples;
          else if (holdRemaining > 0) holdRemaining -= 1;
          else open = false;
        }
        if (!open) target = Math.max(rangeDb, Math.min(0, slope * (level - thresholdDb)));
      }
      const coefficient = target > reductionDb ? attackCoefficient : releaseCoefficient;
      reductionDb = target + coefficient * (reductionDb - target);
      output[i] = reductionDb === 0 ? sample : sample * toGain(reductionDb);
      if (this.meterEnabled) this.meter(reductionDb);
    }
    this.envelope = envelope;
    this.open = open;
    this.holdRemaining = holdRemaining;
    this.reductionDb = reductionDb;
  }
}

class Biquad {
  constructor() {
    this.x1 = 0;
    this.x2 = 0;
    this.y1 = 0;
    this.y2 = 0;
  }

  configure(frequency, q, highPass) {
    const omega = 2 * Math.PI * Math.min(frequency, sampleRate * 0.45) / sampleRate;
    const cosine = Math.cos(omega);
    const alpha = Math.sin(omega) / (2 * q);
    const a0 = 1 + alpha;
    this.b0 = (highPass ? (1 + cosine) / 2 : alpha) / a0;
    this.b1 = highPass ? -(1 + cosine) / a0 : 0;
    this.b2 = highPass ? this.b0 : -this.b0;
    this.a1 = -2 * cosine / a0;
    this.a2 = (1 - alpha) / a0;
  }

  processSample(input) {
    const output = this.b0 * input + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = input;
    this.y2 = this.y1;
    this.y1 = output;
    return output;
  }
}

class DeesserProcessor extends DynamicsProcessor {
  constructor(options) {
    super();
    this.params = { frequencyHz: 6500, thresholdDb: -30, maxReductionDb: 6, mode: "split" };
    this.bandPass = new Biquad();
    this.highPass = new Biquad();
    this.envelopeDb = -240;
    this.detectorAttack = timeCoefficient(1);
    this.detectorRelease = timeCoefficient(60);
    this.setParams(options?.processorOptions?.params);
    this.wideMix = this.wideTarget;
  }

  setParams(params) {
    const previousFrequency = this.frequency;
    updateNumbers(this.params, params, { frequencyHz: [2000, 12000], thresholdDb: [-60, 0], maxReductionDb: [0, 18] });
    if (params?.mode === "split" || params?.mode === "wide") this.params.mode = params.mode;
    this.wideTarget = this.params.mode === "wide" ? 1 : 0;
    this.frequency = this.params.frequencyHz;
    if (this.frequency !== previousFrequency) {
      // RBJ constant-peak band-pass and Butterworth high-pass; keep filter history.
      this.bandPass.configure(this.frequency, 1.4, false);
      this.highPass.configure(this.frequency * 0.7, Math.SQRT1_2, true);
    }
  }

  processBlock(input, output) {
    const { thresholdDb, maxReductionDb } = this.params;
    const { bandPass, highPass, detectorAttack, detectorRelease, wideTarget, smoothCoefficient } = this;
    let { envelopeDb, reductionDb, wideMix } = this;
    for (let i = 0; i < output.length; i += 1) {
      const sample = readSample(input, i);
      const level = toDb(Math.abs(bandPass.processSample(sample)));
      const coefficient = level > envelopeDb ? detectorAttack : detectorRelease;
      envelopeDb = level + coefficient * (envelopeDb - level);
      const target = -Math.min(maxReductionDb, Math.max(0, (envelopeDb - thresholdDb) * 0.75));
      reductionDb = target + detectorAttack * (reductionDb - target);
      const gain = reductionDb === 0 ? 1 : toGain(reductionDb);
      const high = highPass.processSample(sample);
      wideMix = wideTarget + smoothCoefficient * (wideMix - wideTarget);
      // sample - high reconstructs perfectly at unity gain, including phase.
      output[i] = sample + (high + (sample - high) * wideMix) * (gain - 1);
      if (this.meterEnabled) this.meter(reductionDb);
    }
    this.envelopeDb = envelopeDb;
    this.reductionDb = reductionDb;
    this.wideMix = wideMix;
  }
}

// Intersample peaks are estimated at 4x by a Hann-windowed sinc over 8 neighbouring samples,
// so the ceiling holds once the signal is reconstructed, not just at the sample points.
const TRUE_PEAK_TAPS = 8;
const TRUE_PEAK_DELAY = TRUE_PEAK_TAPS / 2;
const TRUE_PEAK_PHASES = [0.25, 0.5, 0.75].map((fraction) => {
  const weights = Array.from({ length: TRUE_PEAK_TAPS }, (_, tap) => {
    const distance = tap - (TRUE_PEAK_DELAY - 1) - fraction;
    const sinc = distance === 0 ? 1 : Math.sin(Math.PI * distance) / (Math.PI * distance);
    return sinc * 0.5 * (1 + Math.cos((Math.PI * distance) / TRUE_PEAK_DELAY));
  });
  const sum = weights.reduce((total, weight) => total + weight, 0);
  return Float64Array.from(weights, (weight) => weight / sum);
});

// Keep the original summation order, with the oldest sample first.
function interpolate(weights, a, b, c, d, e, f, g, h) {
  return weights[0] * a + weights[1] * b + weights[2] * c + weights[3] * d
    + weights[4] * e + weights[5] * f + weights[6] * g + weights[7] * h;
}

class LimiterProcessor extends DynamicsProcessor {
  constructor(options) {
    super({ linearMeter: true });
    this.params = { ceilingDb: -1, releaseMs: 60, lookaheadMs: 3 };
    this.capacity = Math.ceil(sampleRate * 0.005) + 2;
    this.delay = new Float32Array(this.capacity);
    this.dequeGains = new Float64Array(this.capacity);
    this.dequeIndices = new Float64Array(this.capacity);
    this.history = new Float64Array(TRUE_PEAK_TAPS - 1);
    this.previousSegmentPeak = 0;
    this.setParams(options?.processorOptions?.params);
  }

  setParams(params) {
    updateNumbers(this.params, params, { ceilingDb: [-12, 0], releaseMs: [5, 1000], lookaheadMs: [1, 5] });
    const ceiling = toGain(this.params.ceilingDb);
    // Float32 output rounding must never lift a clamped sample above the ceiling.
    this.ceiling = Math.fround(ceiling);
    if (this.ceiling > ceiling) this.ceiling = Math.fround(ceiling - 2 ** -24);
    this.releaseCoefficient = timeCoefficient(this.params.releaseMs);
    const lookahead = Math.max(1, Math.round(sampleRate * this.params.lookaheadMs * 0.001));
    if (lookahead !== this.lookahead) {
      this.lookahead = lookahead;
      this.delay.fill(0);
      this.delayPosition = 0;
      this.sequence = 0;
      this.head = 0;
      this.count = 0;
      this.gain = 1;
      this.history.fill(0);
      this.previousSegmentPeak = 0;
    }
  }

  processBlock(input, output) {
    const { delay, dequeGains, dequeIndices, capacity, lookahead, ceiling, releaseCoefficient, history } = this;
    const attackSamples = lookahead - TRUE_PEAK_DELAY + 1;
    let { delayPosition, sequence, head, count, gain, previousSegmentPeak } = this;
    let a = history[0], b = history[1], c = history[2], d = history[3];
    let e = history[4], f = history[5], g = history[6];

    for (let i = 0; i < output.length; i += 1) {
      const sample = readSample(input, i);
      const delayed = delay[delayPosition];
      delay[delayPosition] = sample;
      delayPosition += 1;
      if (delayPosition === lookahead) delayPosition = 0;

      // The centre sample d is four samples behind the input. Include both adjacent segments.
      const segmentPeak = Math.max(
        Math.abs(interpolate(TRUE_PEAK_PHASES[0], a, b, c, d, e, f, g, sample)),
        Math.abs(interpolate(TRUE_PEAK_PHASES[1], a, b, c, d, e, f, g, sample)),
        Math.abs(interpolate(TRUE_PEAK_PHASES[2], a, b, c, d, e, f, g, sample))
      );
      const peak = Math.max(Math.abs(d), segmentPeak, previousSegmentPeak);
      previousSegmentPeak = segmentPeak;
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
      f = g;
      g = sample;

      // Maintain the minimum required gain over the lookahead window.
      const earliest = sequence - lookahead;
      while (count > 0 && dequeIndices[head] < earliest) {
        head += 1;
        if (head === capacity) head = 0;
        count -= 1;
      }
      const required = peak > ceiling ? ceiling / peak : 1;
      while (count > 0) {
        let tail = head + count - 1;
        if (tail >= capacity) tail -= capacity;
        if (dequeGains[tail] <= required) break;
        count -= 1;
      }
      let next = head + count;
      if (next >= capacity) next -= capacity;
      dequeGains[next] = required;
      dequeIndices[next] = sequence;
      count += 1;
      sequence += 1;

      const target = dequeGains[head];
      if (target < gain) {
        // A fixed slope reaches each target within the delay, even if a later,
        // stronger peak replaces it at the front of the deque.
        gain = Math.max(target, gain - (1 - target) / attackSamples);
      } else {
        gain = Math.min(target, 1 + releaseCoefficient * (gain - 1));
      }
      const limited = Math.max(-ceiling, Math.min(ceiling, delayed * gain));
      output[i] = limited;
      if (this.meterEnabled) this.meter(delayed === 0 ? gain : Math.min(gain, Math.abs(limited / delayed)));
    }

    this.delayPosition = delayPosition;
    this.sequence = sequence;
    this.head = head;
    this.count = count;
    this.gain = gain;
    this.previousSegmentPeak = previousSegmentPeak;
    history[0] = a;
    history[1] = b;
    history[2] = c;
    history[3] = d;
    history[4] = e;
    history[5] = f;
    history[6] = g;
  }
}

registerProcessor("sounddeck-compressor", CompressorProcessor);
registerProcessor("sounddeck-expander", ExpanderProcessor);
registerProcessor("sounddeck-deesser", DeesserProcessor);
registerProcessor("sounddeck-limiter", LimiterProcessor);
