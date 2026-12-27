import type { ClipChunk, ClipDecoder, ClipRegion } from "./clipDecoder";

/** Audio scheduled ahead of playback. Long enough to decode a whole clip if streaming it fails. */
const AHEAD_SEC = 20;
/** Chunks decoded in one go. Building up the lead gradually leaves the processor to what is already playing. */
const FILL_CHUNKS = 2;
/** Give up on streaming when the next chunk, or opening the clip, takes this long. */
const STALLED_MS = 3000;
const OPEN_STALLED_MS = 10_000;
/** Clips whose file index stays in memory, so playing them again starts sooner. */
const OPEN_CLIPS = 4;
const SPEED_FADE_SEC = 0.02;
const SPEED_INTERVAL_MS = 80;
/** How often to check that the other output is still playing once one has finished. */
const CLOCK_CHECK_MS = 1000;

interface ScheduledChunk extends ClipChunk {
  /** Frames of the clip played before this chunk, counting every pass of a loop. */
  position: number;
}

/** Provides the completely decoded clip after streaming it failed. */
type Recover = (error: unknown) => Promise<AudioBuffer>;

/** Chunks playing back to back at one speed: `position` is heard at `time`. */
interface Run {
  gain: GainNode;
  sources: Set<AudioBufferSourceNode>;
  time: number;
  position: number;
  speed: number;
}

/**
 * Plays a clip while it is still being decoded, as AudioBufferSourceNodes scheduled end to end.
 * Stands in for a single AudioBufferSourceNode in the voice graph.
 */
export class ClipStreamNode {
  onended: (() => void) | null = null;
  private readonly output: GainNode;
  private readonly chunks: ScheduledChunk[] = [];
  private run?: Run;
  private speed = 1;
  private speedTimer?: ReturnType<typeof setTimeout>;
  private decodedTo = 0;
  private filling = false;
  private complete = false;
  private stopped = false;
  private recovering = false;

  /** Resolves once the beginning is decoded, so `start()` is heard immediately. */
  static async create(context: AudioContext, decoder: ClipDecoder, region: ClipRegion, recover: Recover) {
    const decoding = decoder.chunks(region, context.sampleRate);
    const first = await decoding.next();
    if (first.done) throw new Error("This clip has no audio.");
    const node = new ClipStreamNode(context, decoding, region, recover);
    node.add(first.value);
    return node;
  }

  private constructor(
    readonly context: AudioContext,
    private decoding: AsyncGenerator<ClipChunk, void>,
    private readonly region: ClipRegion,
    private readonly recover: Recover
  ) {
    this.output = context.createGain();
  }

  connect<T extends AudioNode>(destination: T) {
    return this.output.connect(destination) as T;
  }

  disconnect() {
    this.output.disconnect();
  }

  /** Returns the context time at which the clip begins. */
  start() {
    this.run = this.createRun(this.soonest(), 0);
    for (const chunk of this.chunks) this.schedule(chunk);
    void this.fill();
    return this.run.time;
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.speedTimer);
    if (this.run) this.stopRun(this.run);
    this.chunks.length = 0;
    void this.decoding.return().catch(() => undefined);
  }

  setSpeed(speed: number) {
    // AudioParams hold single-precision values. Schedule by the speed that is really used.
    this.speed = Math.fround(speed);
    if (!this.run || this.stopped || this.speedTimer !== undefined || this.speed === this.run.speed) return;
    this.changeSpeed(this.run);
    // Dragging a slider asks for many changes. Finish fading into this one first.
    this.speedTimer = setTimeout(() => {
      this.speedTimer = undefined;
      this.setSpeed(this.speed);
    }, SPEED_INTERVAL_MS);
  }

  /** Crossfade to the same place in the clip at the new speed. */
  private changeSpeed(old: Run) {
    const { sampleRate } = this.context;
    const position = Math.max(old.position, Math.ceil(old.position + (this.soonest() - old.time) * sampleRate * old.speed));
    // Nothing is left to play at the new speed. Let the last moment finish at the old one.
    if (this.complete && position >= this.decodedTo) return;
    const time = this.timeOf(position, old);
    const faded = time + SPEED_FADE_SEC;
    old.gain.gain.setValueAtTime(1, time);
    old.gain.gain.linearRampToValueAtTime(0, faded);
    for (const source of old.sources) source.stop(faded);
    this.run = this.createRun(time, position);
    // The source can start one frame before its scheduled gain change.
    this.run.gain.gain.value = 0;
    this.run.gain.gain.setValueAtTime(0, time);
    this.run.gain.gain.linearRampToValueAtTime(1, faded);
    while (this.chunks.length && this.chunks[0].position + this.chunks[0].frames <= position) this.chunks.shift();
    for (const chunk of this.chunks) this.schedule(chunk);
    void this.fill();
  }

  private createRun(time: number, position: number): Run {
    const gain = this.context.createGain();
    gain.connect(this.output);
    return { gain, sources: new Set(), time, position, speed: this.speed };
  }

  private stopRun(run: Run) {
    for (const source of run.sources) {
      source.onended = null;
      source.stop();
      source.disconnect();
    }
    run.sources.clear();
    run.gain.disconnect();
  }

  /**
   * The audio thread renders a device buffer at a time, so anything sooner could start late.
   * Whole frames keep playback at normal speed free of interpolation.
   */
  private soonest() {
    const { baseLatency, currentTime, sampleRate } = this.context;
    return Math.ceil((currentTime + 2 * (baseLatency || 0.01) + 0.005) * sampleRate) / sampleRate;
  }

  private timeOf(position: number, run: Run) {
    return run.time + (position - run.position) / (this.context.sampleRate * run.speed);
  }

  private add(chunk: ClipChunk) {
    const scheduled = { ...chunk, position: this.decodedTo };
    this.decodedTo += chunk.frames;
    this.chunks.push(scheduled);
    if (!this.run) return;
    const soonest = this.soonest();
    if (this.timeOf(scheduled.position, this.run) < soonest) {
      // Decoding fell behind and left a gap. Carry on from here rather than overlapping.
      this.run.time = soonest;
      this.run.position = scheduled.position;
    }
    this.schedule(scheduled);
  }

  private schedule(chunk: ScheduledChunk) {
    const run = this.run!;
    const { sampleRate } = this.context;
    const skip = Math.max(0, run.position - chunk.position);
    const source = this.context.createBufferSource();
    source.buffer = chunk.buffer;
    source.playbackRate.value = run.speed;
    source.connect(run.gain);
    source.onended = () => {
      source.disconnect();
      run.sources.delete(source);
      if (run === this.run) this.finishChunk(chunk);
      else if (!run.sources.size) run.gain.disconnect();
    };
    // A sliver short, so rounding can't play the next chunk's first frame twice.
    source.start(this.timeOf(chunk.position + skip, run), (chunk.offsetSec ?? 0) + skip / sampleRate, (chunk.frames - skip - 1e-4) / sampleRate);
    run.sources.add(source);
  }

  private finishChunk(chunk: ScheduledChunk) {
    while (this.chunks.length && this.chunks[0].position <= chunk.position) this.chunks.shift();
    this.finishIfPlayed();
    void this.fill();
  }

  private finishIfPlayed() {
    if (this.stopped || !this.complete || this.chunks.length) return;
    this.stop();
    this.onended?.();
  }

  private async fill() {
    if (this.filling || this.complete || !this.run) return;
    this.filling = true;
    try {
      for (let count = 0; count < FILL_CHUNKS; count += 1) {
        // We refill on ended. Even when one slow chunk or recovered loop exceeds the
        // lookahead, its successor must already be scheduled when that event fires.
        if (this.chunks.length >= 2 && this.timeOf(this.decodedTo, this.run) >= this.context.currentTime + AHEAD_SEC) break;
        const { value, done } = await this.nextChunk();
        if (this.stopped) return;
        if (done) {
          this.complete = true;
          this.finishIfPlayed();
          return;
        }
        this.add(value);
      }
    } catch {
      if (this.stopped) return;
      // The clip can't be decoded at all any more. Finish what was scheduled instead of cutting it off.
      this.complete = true;
      this.finishIfPlayed();
    } finally {
      this.filling = false;
    }
  }

  /** The next chunk, switching to the completely decoded clip if streaming fails or gets stuck. */
  private async nextChunk() {
    try {
      return await withDeadline(this.decoding.next(), STALLED_MS);
    } catch (error) {
      if (this.stopped || this.recovering) throw error;
      this.recovering = true;
      void this.decoding.return().catch(() => undefined);
      const buffer = await this.recover(error);
      this.decoding = restOf(buffer, this.region, this.context.sampleRate, this.decodedTo);
      return this.decoding.next();
    }
  }
}

/** Everything after the first `position` frames, straight from the completely decoded clip. */
async function* restOf(buffer: AudioBuffer, region: ClipRegion, rate: number, position: number): AsyncGenerator<ClipChunk, void> {
  const start = Math.round(region.startSec * rate);
  const length = Math.round(Math.min(region.endSec, buffer.duration) * rate) - start;
  if (length <= 0) return;
  if (region.loop) position %= length;
  if (position < length) yield { buffer, offsetSec: (start + position) / rate, frames: length - position };
  while (region.loop) yield { buffer, offsetSec: start / rate, frames: length };
}

function withDeadline<T>(work: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("Decoding this clip got stuck.")), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** One clip playing on one or more outputs. */
export class ClipStream {
  /** Called once the clip has finished on every output. */
  onended: (() => void) | null = null;
  onDispose?: () => void;
  private readonly playing: Set<ClipStreamNode>;
  private clockCheck?: ReturnType<typeof setTimeout>;

  constructor(readonly duration: number, private readonly nodes: Map<AudioContext, ClipStreamNode>) {
    this.playing = new Set(nodes.values());
    for (const node of this.playing) {
      node.onended = () => {
        this.playing.delete(node);
        if (this.playing.size) this.waitForOthers();
        else this.finish();
      };
    }
  }

  nodeFor(context: AudioContext) {
    return this.nodes.get(context)!;
  }

  dispose() {
    clearTimeout(this.clockCheck);
    this.onended = null;
    for (const node of this.nodes.values()) node.stop();
    this.onDispose?.();
    this.onDispose = undefined;
  }

  private finish() {
    clearTimeout(this.clockCheck);
    this.onended?.();
  }

  /** An output whose device has gone away never finishes, so don't wait for one whose clock stands still. */
  private waitForOthers() {
    const clocks = [...this.playing].map((node) => ({ node, time: node.context.currentTime }));
    clearTimeout(this.clockCheck);
    this.clockCheck = setTimeout(() => {
      if (clocks.some(({ node, time }) => node.context.currentTime > time)) this.waitForOthers();
      else this.finish();
    }, CLOCK_CHECK_MS);
  }
}

/** Opens clips for streaming, remembering where things are in the last few files. */
export class ClipStreams {
  private readonly decoders = new Map<string, Promise<ClipDecoder>>();

  async open(mediaPath: string, duration: number, region: ClipRegion, contexts: AudioContext[], recover: Recover) {
    const opening = this.create(mediaPath, duration, region, contexts, recover);
    try {
      return await withDeadline(opening, OPEN_STALLED_MS);
    } catch (error) {
      void opening.then((stream) => stream.dispose(), () => undefined);
      throw error;
    }
  }

  private async create(mediaPath: string, duration: number, region: ClipRegion, contexts: AudioContext[], recover: Recover) {
    const decoder = await this.decoder(mediaPath, duration);
    const opened = await Promise.allSettled(contexts.map((context) => ClipStreamNode.create(context, decoder, region, recover)));
    const nodes = new Map<AudioContext, ClipStreamNode>();
    opened.forEach((result, index) => {
      if (result.status === "fulfilled") nodes.set(contexts[index], result.value);
    });
    const stream = new ClipStream(duration, nodes);
    const failed = opened.find((result) => result.status === "rejected");
    if (failed) {
      stream.dispose();
      throw failed.reason;
    }
    return stream;
  }

  async waveform(mediaPath: string, duration: number, rate: number, buckets: number, signal: AbortSignal) {
    const decoder = await this.decoder(mediaPath, duration);
    signal.throwIfAborted();
    return decoder.waveform(rate, buckets, signal);
  }

  /** Decode all of a new file, whose length isn't known yet. Rejects if any of it can't be decoded. */
  async inspect(mediaPath: string, rate: number, buckets: number) {
    const decoder = await this.decoder(mediaPath);
    return { duration: decoder.duration(rate), peaks: await decoder.waveform(rate, buckets) };
  }

  forget(mediaPath: string) {
    this.decoders.delete(mediaPath);
  }

  private decoder(mediaPath: string, duration?: number) {
    // Loaded on demand: most libraries never play a clip long enough to need it.
    const decoder = this.decoders.get(mediaPath) ?? import("./clipDecoder").then(({ ClipDecoder }) => ClipDecoder.open(mediaPath, duration));
    this.decoders.delete(mediaPath);
    this.decoders.set(mediaPath, decoder);
    for (const oldest of this.decoders.keys()) {
      if (this.decoders.size <= OPEN_CLIPS) break;
      this.decoders.delete(oldest);
    }
    return decoder;
  }
}
