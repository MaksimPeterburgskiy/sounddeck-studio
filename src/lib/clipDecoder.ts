import { ADTS, AudioSampleSink, CustomSource, EncodedPacketSink, FLAC, Input, type InputAudioTrack, type InputFormat, MP3, MP4, OGG, WAVE, WEBM } from "mediabunny";
import { countAacFrames } from "./rawAac";
import { RecordedOpus } from "./recordedOpus";
import { ClipResampler } from "./clipResampler";
import { decodedLength } from "./decodedLength";
import { barHeight } from "./waveform";

/** A run of `frames` frames of the clip, starting `offsetSec` into the buffer. */
export interface ClipChunk {
  buffer: AudioBuffer;
  frames: number;
  offsetSec?: number;
}

export interface ClipRegion {
  startSec: number;
  endSec: number;
  loop: boolean;
}

/**
 * What sounds the same streamed as it does from decodeAudioData, checked file by file. Leave out
 * anything unverified: 8-bit WAV is scaled differently, and other codecs in MP4 start at another frame.
 */
const STREAMABLE = new Map<InputFormat, string[]>([
  [WAVE, ["pcm-s16", "pcm-s24", "pcm-s32", "pcm-f32"]],
  [MP3, ["mp3"]],
  [OGG, ["vorbis", "opus"]],
  [FLAC, ["flac"]],
  [MP4, ["aac"]],
  [WEBM, ["opus"]],
  [ADTS, ["aac"]]
]);
/** Encoders pad the end by up to a packet. decodeAudioData leaves the padding out. */
const MAX_PADDING_SEC = 0.04;
/** Timestamps in WebM are whole milliseconds. */
const TIMING_SLACK_SEC = 0.002;
/** For files whose packets were all counted. Less than any packet lasts, so not even one can be missing. */
const COUNTED_SLACK_SEC = 0.001;
const AAC_FRAMES = 1024;

/** Loops up to this long are decoded once and repeated from memory. */
const KEPT_LOOP_SEC = 10;
const CACHED_FILE_BYTES = 2 * 1024 * 1024;

/** The first chunk is short so playback starts soon. Longer ones mean less work while it plays. */
const FIRST_CHUNK_SEC = 0.5;
const CHUNK_SEC = 2;

/** Reads and decodes parts of a clip without loading the whole file. */
export class ClipDecoder {
  private constructor(
    private readonly track: InputAudioTrack,
    private readonly channels: number,
    private readonly sourceRate: number,
    /** Source frames in the clip, without the encoder's padding. */
    private readonly length: number,
    /** The first packet's position in WebM. Later timestamps are rounded, so count whole packets from here. */
    private readonly firstPacket: number | null,
    /** Finds the packets of a recording made with MediaRecorder, whose timestamps are unreliable. */
    private readonly recording: RecordedOpus | null,
    private readonly rawAac: boolean
  ) {}

  /**
   * `duration` is how long the completely decoded clip is. A file that disagrees is damaged or unusual.
   * Without it, the length comes from the file, which only works for some that FFmpeg has just written.
   */
  static async open(mediaPath: string, duration?: number) {
    const input = new Input({
      formats: [...STREAMABLE.keys()],
      source: new CustomSource({
        getSize: () => window.sounddeck.getMediaSize(mediaPath),
        read: async (start, end) => new Uint8Array(await window.sounddeck.readMediaRange(mediaPath, start, end)),
        prefetchProfile: "fileSystem",
        maxCacheSize: CACHED_FILE_BYTES
      })
    });
    const format = await input.getFormat();
    const track = await input.getPrimaryAudioTrack();
    const codec = await track?.getCodec();
    const config = await track?.getDecoderConfig();
    if (!track || !config || !codec || !STREAMABLE.get(format)?.includes(codec)) throw new Error("This audio format can't be streamed.");
    // Other AAC profiles decode to a different rate or channel count than the file states.
    if (codec === "aac" && config.codec !== "mp4a.40.2") throw new Error("This kind of AAC can't be streamed.");
    if (config.numberOfChannels > 2) throw new Error("Surround audio can't be streamed.");
    if (!(await track.canDecode())) throw new Error("This audio format can't be streamed.");
    const packets = new EncodedPacketSink(track);
    const rawAac = format === ADTS;
    const recording = format === WEBM && RecordedOpus.matches(config) ? await RecordedOpus.index(packets, config) : null;
    const counted = recording?.duration ?? (rawAac ? (await countAacFrames(mediaPath)) * AAC_FRAMES / config.sampleRate : null);
    const stated = counted ?? (format === OGG ? await track.computeDuration() : await track.getDurationFromMetadata());
    const [shorter, longer] = counted === null ? [TIMING_SLACK_SEC, MAX_PADDING_SEC] : [COUNTED_SLACK_SEC, COUNTED_SLACK_SEC];
    if (duration === undefined && stated !== null) {
      const read = async (start: number, end: number) => new DataView(await window.sounddeck.readMediaRange(mediaPath, start, end));
      duration = counted ?? await decodedLength(format, Math.round(stated * config.sampleRate), config.sampleRate, read) / config.sampleRate;
    }
    if (stated === null || duration === undefined || stated < duration - shorter || stated > duration + longer) {
      throw new Error("The length in this file doesn't match its audio.");
    }
    if (codec === "opus" && !recording) {
      // Opus's speech modes add noise that depends on everything decoded before, so trimmed clips would differ.
      const sampled = await Promise.all([0.25, 0.5, 0.75].map((part) => packets.getPacket(duration * part)));
      if (sampled.some((packet) => !packet || packet.data[0] < 0x80)) throw new Error("Speech-mode Opus can't be streamed.");
    }
    const first = format === WEBM && !recording ? await packets.getFirstPacket() : null;
    const firstPacket = first && Math.round(first.timestamp * config.sampleRate);
    // Use the exact sample count when available. The imported duration was rounded
    // to output frames and can drop the last input sample needed by the resampler.
    const sourceDuration = counted !== null || format === WAVE || format === FLAC ? stated : duration;
    return new ClipDecoder(track, config.numberOfChannels, config.sampleRate, Math.round(sourceDuration * config.sampleRate), firstPacket, recording, rawAac);
  }

  /** The clip's length when it is decoded completely at `rate`, which rounds down to whole frames. */
  duration(rate: number) {
    return Math.floor(this.length / (this.sourceRate / rate)) / rate;
  }

  /** The bars makeWaveform draws for the clip decoded at `rate`, holding only a few seconds of audio at a time. */
  async waveform(rate: number, buckets: number, signal?: AbortSignal) {
    // Converting to a higher rate wouldn't change the average level.
    const ownRate = Math.min(this.sourceRate, rate);
    const endSec = this.length / this.sourceRate;
    const block = Math.max(1, Math.floor(Math.round(endSec * ownRate) / buckets));
    const sums = new Array<number>(buckets).fill(0);
    let position = 0;
    for await (const { buffer, frames } of this.chunks({ startSec: 0, endSec, loop: false }, ownRate)) {
      signal?.throwIfAborted();
      const data = buffer.getChannelData(0);
      for (let frame = 0; frame < frames; frame += 1, position += 1) {
        const bucket = Math.floor(position / block);
        if (bucket < buckets) sums[bucket] += Math.abs(data[frame]);
      }
    }
    // A header-only WAV can report zero duration and yield no chunks without a timing error.
    if (!position) throw new Error("This clip has no audio.");
    return sums.map((sum) => barHeight(sum / block));
  }

  /** Decode a region of the clip at `rate`, piece by piece. */
  async *chunks(region: ClipRegion, rate: number): AsyncGenerator<ClipChunk, void> {
    const start = Math.round(region.startSec * rate);
    // Encoders can replace noise with instructions to make some up. It depends on everything decoded before.
    if (this.rawAac && start > 0) throw new Error("Raw AAC can only be streamed from its beginning.");
    const end = Math.max(start + 1, Math.round(region.endSec * rate));
    if (!region.loop) {
      yield* this.decode(start, end, rate);
      return;
    }
    const keep = end - start <= KEPT_LOOP_SEC * rate;
    const pass: ClipChunk[] = [];
    do {
      for await (const chunk of this.decode(start, end, rate)) {
        if (keep) pass.push(chunk);
        yield chunk;
      }
    } while (!keep);
    // Repeating nothing would never yield.
    if (!pass.length) throw new Error("This part of the clip has no audio.");
    const repeated = repeatPass(pass, Math.ceil((CHUNK_SEC * rate) / (end - start)));
    while (true) yield repeated;
  }

  private async *decode(start: number, end: number, rate: number): AsyncGenerator<ClipChunk, void> {
    const { sourceRate, channels, length } = this;
    const resampler = new ClipResampler(sourceRate, rate);
    // Input frames still needed, starting at file frame `base`. Frames nothing was decoded for stay silent.
    let base = resampler.firstInput(start);
    let filledTo = base;
    let pending = Array.from({ length: channels }, () => new Float32Array(sourceRate * 3));
    let next = start;
    const endInput = resampler.endInput(end);

    // Every buffer also holds the frame that follows it, so changing speed doesn't leave clicks.
    const render = (frames: number): ClipChunk => {
      const buffer = new AudioBuffer({ numberOfChannels: channels, length: frames + 1, sampleRate: rate });
      pending.forEach((input, channel) => resampler.render(input, base, buffer.getChannelData(channel), next));
      next += frames;
      const keepFrom = resampler.firstInput(next);
      for (const input of pending) {
        input.copyWithin(0, keepFrom - base);
        input.fill(0, Math.max(0, filledTo - keepFrom));
      }
      base = keepFrom;
      return { buffer, frames };
    };
    const nextFrames = () => Math.min(Math.round((next === start ? FIRST_CHUNK_SEC : CHUNK_SEC) * rate), end - next);

    const slack = TIMING_SLACK_SEC * sourceRate;
    let position: number | undefined;
    const from = Math.max(0, base / sourceRate);
    const to = endInput / sourceRate + TIMING_SLACK_SEC;
    for await (const sample of this.recording?.samples(from, to) ?? new AudioSampleSink(this.track).samples(from, to)) {
      try {
        if (sample.sampleRate !== sourceRate || sample.numberOfChannels !== channels) throw new Error("The audio format changes partway through this clip.");
        const stamped = Math.round(sample.timestamp * sourceRate);
        const missing = position === undefined ? stamped - Math.max(0, base) : Math.abs(stamped - position);
        if (missing > slack) throw new Error("Part of this clip is missing.");
        position ??= from ? this.onGrid(stamped, sample.numberOfFrames) : stamped;
        const at = position;
        position += sample.numberOfFrames;
        // Encoder delay sits before zero and padding after the end. Neither is part of the clip.
        const skip = Math.max(0, base - at, -at);
        const frames = Math.min(sample.numberOfFrames, length - at) - skip;
        if (frames <= 0) continue;
        const offset = at + skip - base;
        if (offset + frames > pending[0].length) {
          pending = pending.map((input) => {
            const grown = new Float32Array((offset + frames) * 2);
            grown.set(input);
            return grown;
          });
        }
        pending.forEach((input, planeIndex) => {
          sample.copyTo(input.subarray(offset, offset + frames), { planeIndex, frameOffset: skip, frameCount: frames, format: "f32-planar" });
        });
        filledTo = at + skip + frames;
      } finally {
        sample.close();
      }
      while (next < end) {
        const frames = nextFrames();
        if (filledTo < resampler.endInput(next + frames)) break;
        yield render(frames);
      }
    }
    // The end of the file: the last frames have silence after them.
    const available = Math.min(end, Math.ceil((filledTo * rate) / sourceRate));
    while (next < available) yield render(Math.min(nextFrames(), available - next));
    if (end - next > TIMING_SLACK_SEC * rate) throw new Error("This clip ended earlier than expected.");
  }

  private onGrid(frame: number, packetFrames: number) {
    if (this.firstPacket === null) return frame;
    return Math.round((frame - this.firstPacket) / packetFrames) * packetFrames + this.firstPacket;
  }
}

/** One buffer holding a loop `times` over, followed by its first frame. */
function repeatPass(pass: ClipChunk[], times: number): ClipChunk {
  const { numberOfChannels, sampleRate } = pass[0].buffer;
  const passFrames = pass.reduce((total, { frames }) => total + frames, 0);
  const frames = passFrames * times;
  const buffer = new AudioBuffer({ numberOfChannels, length: frames + 1, sampleRate });
  for (let channel = 0; channel < numberOfChannels; channel += 1) {
    const output = buffer.getChannelData(channel);
    let at = 0;
    for (const piece of pass) {
      output.set(piece.buffer.getChannelData(channel).subarray(0, piece.frames), at);
      at += piece.frames;
    }
    for (; at < output.length; at += passFrames) output.set(output.subarray(0, Math.min(passFrames, output.length - at)), at);
  }
  return { buffer, frames };
}
