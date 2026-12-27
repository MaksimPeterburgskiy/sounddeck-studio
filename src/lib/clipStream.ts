import type { ClipChunk, ClipDecoder, ClipRegion } from "./clipDecoder";

/** Audio scheduled ahead of playback, so a busy window doesn't interrupt the clip. */
const AHEAD_SEC = 10;
/** Chunks decoded in one go. Building up the lead gradually leaves the processor to what is already playing. */
const FILL_CHUNKS = 4;
/** Clips whose file index stays in memory, so playing them again starts sooner. */
const OPEN_CLIPS = 4;
const SPEED_FADE_SEC = 0.02;
const SPEED_INTERVAL_MS = 80;

interface ScheduledChunk extends ClipChunk {
  /** Frames of the clip played before this chunk, counting every pass of a loop. */
  position: number;
}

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

  /** Resolves once the beginning is decoded, so `start()` is heard immediately. */
  static async create(context: AudioContext, decoder: ClipDecoder, region: ClipRegion, onError: (error: unknown) => void) {
    const decoding = decoder.chunks(region, context.sampleRate);
    const first = await decoding.next();
    if (first.done) throw new Error("This clip has no audio.");
    const node = new ClipStreamNode(context, decoding, onError);
    node.add(first.value);
    return node;
  }

  private constructor(
    readonly context: AudioContext,
    private readonly decoding: AsyncGenerator<ClipChunk, void>,
    private readonly onError: (error: unknown) => void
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
    const time = this.timeOf(position, old);
    const faded = time + SPEED_FADE_SEC;
    old.gain.gain.setValueAtTime(1, time);
    old.gain.gain.linearRampToValueAtTime(0, faded);
    for (const source of old.sources) source.stop(faded);
    this.run = this.createRun(time, position);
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
    source.start(this.timeOf(chunk.position + skip, run), skip / sampleRate, (chunk.frames - skip - 1e-4) / sampleRate);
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
      for (let count = 0; count < FILL_CHUNKS && this.timeOf(this.decodedTo, this.run) < this.context.currentTime + AHEAD_SEC; count += 1) {
        const { value, done } = await this.decoding.next();
        if (this.stopped) return;
        if (done) {
          this.complete = true;
          this.finishIfPlayed();
          return;
        }
        this.add(value);
      }
    } catch (error) {
      if (this.stopped) return;
      // Finish what was decoded instead of cutting it off.
      this.complete = true;
      this.onError(error);
      this.finishIfPlayed();
    } finally {
      this.filling = false;
    }
  }
}

/** One clip playing on one or more outputs. */
export class ClipStream {
  constructor(readonly duration: number, private readonly nodes: Map<AudioContext, ClipStreamNode>) {}

  nodeFor(context: AudioContext) {
    return this.nodes.get(context)!;
  }

  dispose() {
    for (const node of this.nodes.values()) node.stop();
  }
}

/** Opens clips for streaming, remembering where things are in the last few files. */
export class ClipStreams {
  private readonly decoders = new Map<string, Promise<ClipDecoder>>();

  async open(mediaPath: string, duration: number, region: ClipRegion, contexts: AudioContext[], onError: (error: unknown) => void) {
    const decoder = await this.decoder(mediaPath);
    const opened = await Promise.allSettled(contexts.map((context) => ClipStreamNode.create(context, decoder, region, onError)));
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

  forget(mediaPath: string) {
    this.decoders.delete(mediaPath);
  }

  private decoder(mediaPath: string) {
    // Loaded on demand: most libraries never play a clip long enough to need it.
    const decoder = this.decoders.get(mediaPath) ?? import("./clipDecoder").then(({ ClipDecoder }) => ClipDecoder.open(mediaPath));
    this.decoders.delete(mediaPath);
    this.decoders.set(mediaPath, decoder);
    for (const oldest of this.decoders.keys()) {
      if (this.decoders.size <= OPEN_CLIPS) break;
      this.decoders.delete(oldest);
    }
    return decoder;
  }
}
