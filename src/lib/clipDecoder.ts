import { ADTS, AudioSampleSink, CustomSource, FLAC, Input, type InputAudioTrack, MP3, MP4, OGG, WAVE, WEBM } from "mediabunny";
import { ClipResampler } from "./clipResampler";

/** A run of `frames` frames, followed in the buffer by the next frame of the clip. */
export interface ClipChunk {
  buffer: AudioBuffer;
  frames: number;
}

export interface ClipRegion {
  startSec: number;
  endSec: number;
  loop: boolean;
}

/** Loops up to this long are decoded once and repeated from memory. */
const KEPT_LOOP_SEC = 10;
const CACHED_FILE_BYTES = 2 * 1024 * 1024;

const CHUNK_SEC = 0.5;

/** Reads and decodes parts of a clip without loading the whole file. */
export class ClipDecoder {
  private constructor(private readonly track: InputAudioTrack, readonly channels: number, private readonly sourceRate: number) {}

  static async open(mediaPath: string) {
    const input = new Input({
      formats: [WAVE, MP3, OGG, FLAC, MP4, ADTS, WEBM],
      source: new CustomSource({
        getSize: () => window.sounddeck.getMediaSize(mediaPath),
        read: async (start, end) => new Uint8Array(await window.sounddeck.readMediaRange(mediaPath, start, end)),
        prefetchProfile: "fileSystem",
        maxCacheSize: CACHED_FILE_BYTES
      })
    });
    const track = await input.getPrimaryAudioTrack();
    const config = await track?.getDecoderConfig();
    if (!track || !config || !(await track.canDecode())) throw new Error("This audio format can't be streamed.");
    if (config.numberOfChannels > 2) throw new Error("Surround audio can't be streamed.");
    // WebM rounds timestamps to a millisecond, which is too coarse to line up Vorbis's short blocks.
    if (config.codec === "vorbis" && (await input.getFormat()) === WEBM) throw new Error("Vorbis in WebM can't be streamed.");
    return new ClipDecoder(track, config.numberOfChannels, config.sampleRate);
  }

  /** Decode a region of the clip at `rate`, piece by piece. */
  async *chunks(region: ClipRegion, rate: number): AsyncGenerator<ClipChunk, void> {
    const start = Math.round(region.startSec * rate);
    const end = Math.max(start + 1, Math.round(region.endSec * rate));
    if (!region.loop) {
      yield* this.decode(start, end, rate);
      return;
    }
    const kept: ClipChunk[] | null = end - start <= KEPT_LOOP_SEC * rate ? [] : null;
    do {
      for await (const chunk of this.decode(start, end, rate)) {
        kept?.push(chunk);
        yield chunk;
      }
    } while (!kept);
    // Repeating nothing would never yield.
    if (!kept.length) throw new Error("This part of the clip has no audio.");
    while (true) yield* kept;
  }

  private async *decode(start: number, end: number, rate: number): AsyncGenerator<ClipChunk, void> {
    const resampler = new ClipResampler(this.sourceRate, rate);
    // Input frames still needed, starting at file frame `base`. Frames nothing was decoded for stay silent.
    let base = resampler.firstInput(start);
    let filledTo = base;
    let pending = Array.from({ length: this.channels }, () => new Float32Array(this.sourceRate * 2));
    let next = start;
    const endInput = resampler.endInput(end);

    const chunkFrames = Math.round(rate * CHUNK_SEC);
    const render = (frames: number): ClipChunk => {
      const buffer = new AudioBuffer({ numberOfChannels: this.channels, length: frames + 1, sampleRate: rate });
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

    const sink = new AudioSampleSink(this.track);
    for await (const sample of sink.samples(Math.max(0, base) / this.sourceRate, endInput / this.sourceRate)) {
      try {
        if (sample.sampleRate !== this.sourceRate || sample.numberOfChannels !== this.channels) throw new Error("The audio format changes partway through this clip.");
        const at = Math.round(sample.timestamp * this.sourceRate);
        // Encoder delay sits before zero and isn't part of the clip.
        const skip = Math.max(0, base - at, -at);
        const frames = sample.numberOfFrames - skip;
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
          sample.copyTo(input.subarray(offset, offset + frames), { planeIndex, frameOffset: skip, format: "f32-planar" });
        });
        filledTo = Math.max(filledTo, at + sample.numberOfFrames);
      } finally {
        sample.close();
      }
      while (next < end) {
        const frames = Math.min(chunkFrames, end - next);
        if (filledTo < resampler.endInput(next + frames)) break;
        yield render(frames);
      }
    }
    // The end of the file: the last frames have silence after them.
    const available = Math.min(end, Math.ceil((filledTo * rate) / this.sourceRate));
    while (next < available) yield render(Math.min(chunkFrames, available - next));
    if (end - next > rate / 10) throw new Error("This clip ended earlier than expected.");
  }
}
