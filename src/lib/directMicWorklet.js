// One native request covers 10 ms. Web Audio renders in different-sized quanta,
// on clocks independent of Windows capture. Leave 6.7 ms for scheduling
// jitter, then slowly correct sustained drift. Never build a backlog.
const FRAMES = 480;
const TARGET = 320;
const MAX_CORRECTION = 2;
// A burst may arrive before the graph renders its next quantum. Keep
// up to 35 ms ahead of a new 10 ms packet within the 45 ms return budget.
// TARGET still controls the normal queue depth.
const MAX_AHEAD = 3.5 * FRAMES;

function sample(value) {
  return Number.isFinite(value) ? value : 0;
}

// A lane converts one native packet into a run of graph frames and the exact
// same run back into one packet. At matched rates both copies are lossless.
class Lane {
  constructor(clip = false) {
    this.clip = clip;
    this.blocks = [];
    this.rendered = new Float32Array(2 * (FRAMES + MAX_CORRECTION));
    this.closed = false;
    this.reset();
  }

  reset() {
    this.blocks.length = 0;
    this.buffered = 0;
    this.skip = 0;
    this.position = 0;
    this.drift = 0;
    this.produced = false;
    this.started = false;
  }

  enqueue(block, port) {
    if (this.closed) return;
    if (!block) {
      this.reset();
      this.closed = block === false;
      return;
    }
    if (!(block.samples instanceof Float32Array) || block.samples.length !== FRAMES * 2) return;
    if (this.skip) {
      // More input arrived before playback began. We no longer need the
      // scheduling cushion, and keeping it would add delay after a burst.
      this.buffered -= this.skip;
      this.skip = 0;
    }
    if (this.buffered > MAX_AHEAD) {
      // Finish any partly rendered packet and retire the oldest untouched
      // one. Return silence to release its credit in the renderer.
      const expired = this.position ? this.blocks.splice(1, 1)[0] : this.blocks.shift();
      this.buffered -= expired.length;
      expired.samples.fill(0);
      port.postMessage(expired, [expired.samples.buffer]);
    }
    if (!this.buffered && !(this.clip && this.started)) {
      this.skip = TARGET;
      this.buffered = this.skip;
      this.drift = 0;
    }
    this.started = true;
    // Ignore the normal phase variation between a quantum and a packet. An
    // error that persists for many packets represents a different clock rate.
    this.drift += (this.buffered - TARGET - this.drift) / 32;
    const correction = Math.max(-MAX_CORRECTION, Math.min(MAX_CORRECTION, Math.round(this.drift / 256)));
    block.length = FRAMES - correction;
    this.blocks.push(block);
    this.buffered += block.length;
  }

  // The voice source is upstream of its tap. Peek at this quantum here and
  // commit only when the tap reads the processed samples for the same frames.
  input([left, right]) {
    left.fill(0);
    right.fill(0);
    if (this.produced) this.reset(); // The previous graph pull was interrupted.
    this.produced = true;
    const now = Date.now();
    let frame = this.skip;
    for (let index = 0; index < this.blocks.length && frame < left.length; index++) {
      const { length, samples, expiresAt } = this.blocks[index];
      if (expiresAt !== undefined && now > expiresAt) {
        // The graph itself may have stalled after receiving this ticket.
        // Never send its old speech through the monitor, recorder or filters.
        frame += length - (index ? 0 : this.position);
        continue;
      }
      const step = (FRAMES - 1) / (length - 1);
      for (let i = index ? 0 : this.position; i < length && frame < left.length; i++, frame++) {
        const at = i * step;
        const from = Math.min(FRAMES - 2, Math.floor(at));
        const fraction = at - from;
        const offset = from * 2;
        left[frame] = sample(samples[offset]) * (1 - fraction) + sample(samples[offset + 2]) * fraction;
        right[frame] = sample(samples[offset + 1]) * (1 - fraction) + sample(samples[offset + 3]) * fraction;
      }
    }
  }

  output([left, right = left], frames, port) {
    this.produced = false;
    let frame = Math.min(frames, this.skip);
    this.skip -= frame;
    this.buffered -= frame;
    while (frame < frames && this.blocks.length) {
      const block = this.blocks[0];
      const count = Math.min(block.length - this.position, frames - frame);
      for (let i = 0; i < count; i++, frame++) {
        const offset = (this.position + i) * 2;
        this.rendered[offset] = sample(left?.[frame]);
        this.rendered[offset + 1] = sample(right?.[frame]);
      }
      this.buffered -= count;
      this.position += count;
      if (this.position < block.length) break;
      this.position = 0;
      this.blocks.shift();
      // Reuse the request's transferred storage. No per-quantum allocation.
      const { samples, length } = block;
      if (length === FRAMES) {
        for (let i = 0; i < samples.length; i++) samples[i] = this.rendered[i];
      } else {
        for (let i = 0; i < FRAMES; i++) {
          const at = i * (length - 1) / (FRAMES - 1);
          const from = Math.min(length - 2, Math.floor(at));
          const fraction = at - from;
          const offset = from * 2;
          samples[i * 2] = this.rendered[offset] * (1 - fraction) + this.rendered[offset + 2] * fraction;
          samples[i * 2 + 1] = this.rendered[offset + 1] * (1 - fraction) + this.rendered[offset + 3] * fraction;
        }
      }
      port.postMessage(block, [samples.buffer]);
    }
    if (this.clip && this.started && frame < frames) {
      // A playing clip continues on the Web Audio clock even when the next
      // native ticket is a quantum late. Keep less than one packet of that
      // continuous signal. A reset invalidates it before a new session.
      const limit = FRAMES - MAX_CORRECTION - 1;
      const count = Math.min(frames - frame, limit);
      const keep = Math.min(this.position, limit - count);
      if (keep < this.position) this.rendered.copyWithin(0, (this.position - keep) * 2, this.position * 2);
      this.position = keep;
      for (let i = frames - count; i < frames; i++, this.position++) {
        this.rendered[2 * this.position] = sample(left?.[i]);
        this.rendered[2 * this.position + 1] = sample(right?.[i]);
      }
      // Negative depth means these graph samples are already rendered.
      this.buffered = -this.position;
    }
  }
}

// The two nodes share one AudioWorkletGlobalScope on the chain's render
// thread. Pair them only at construction, without a feedback edge or a second
// asynchronous hop. A clip tap has no capture node and owns its own clock.
const unpaired = new Map();
function laneFor(id) {
  if (!id) return new Lane(true);
  const existing = unpaired.get(id);
  if (existing) {
    unpaired.delete(id);
    return existing;
  }
  const lane = new Lane();
  unpaired.set(id, lane);
  return lane;
}

class DirectInput extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.lane = laneFor(processorOptions.id);
  }
  process(_inputs, outputs) {
    this.lane.input(outputs[0]);
    return !this.lane.closed;
  }
}

class DirectReturn extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    this.voice = Boolean(processorOptions.id);
    this.lane = laneFor(processorOptions.id);
    this.port.onmessage = ({ data }) => {
      this.lane.enqueue(data, this.port);
      if (data === null) this.port.postMessage(null);
    };
  }
  process(inputs) {
    if (!this.voice || this.lane.produced) {
      // A silent or disconnected clip bus can supply an empty channel list.
      this.lane.output(inputs[0], inputs[0][0]?.length ?? globalThis.renderQuantumSize ?? 128, this.port);
    }
    return !this.lane.closed;
  }
}

registerProcessor("sounddeck-direct-input", DirectInput);
registerProcessor("sounddeck-direct-return", DirectReturn);
