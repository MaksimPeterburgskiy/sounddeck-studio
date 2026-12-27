import { AudioSample, type EncodedPacketSink } from "mediabunny";

const OPUS_RATE = 48000;
/** Decoding from the middle of a file takes up to a second to give exactly the same samples as from its start. */
const PREROLL_SEC = 1;
const MAX_DECODING = 16;

/**
 * Opus from MediaRecorder, which includes this app's own recordings. Packets are stamped with the time
 * they were captured, which wanders by some milliseconds and drifts away from the audio's own length.
 * decodeAudioData ignores those times and joins the packets, so this counts packets instead.
 */
export class RecordedOpus {
  private constructor(
    private readonly packets: EncodedPacketSink,
    private readonly config: AudioDecoderConfig,
    private readonly packetFrames: number,
    /** When each packet says it starts, only used to find it in the file. */
    private readonly times: number[]
  ) {}

  /** MediaRecorder writes no encoder delay into the Opus header. File encoders always have some. */
  static matches({ codec, description }: AudioDecoderConfig) {
    if (codec !== "opus" || !description) return false;
    const header = ArrayBuffer.isView(description)
      ? new DataView(description.buffer, description.byteOffset, description.byteLength)
      : new DataView(description);
    return header.byteLength >= 12 && header.getUint16(10, true) === 0;
  }

  /** Goes through the whole file, which proves that every packet is there and can be found again. */
  static async index(packets: EncodedPacketSink, config: AudioDecoderConfig) {
    const times: number[] = [];
    let packetFrames = 0;
    for await (const { data, timestamp } of packets.packets()) {
      // Speech modes add noise that depends on everything decoded before, so trimmed clips would differ.
      if (!(data[0] >= 0x80)) throw new Error("Speech-mode Opus can't be streamed.");
      const frames = celtFrames(data);
      if (times.length ? frames !== packetFrames || timestamp <= times[times.length - 1] : !frames) {
        throw new Error("The packets in this recording are irregular.");
      }
      packetFrames = frames;
      times.push(timestamp);
    }
    return new RecordedOpus(packets, config, packetFrames, times);
  }

  get duration() {
    return (this.times.length * this.packetFrames) / OPUS_RATE;
  }

  /** The decoded packets between two places in the clip, stamped with their real position. */
  async *samples(fromSec: number, toSec: number): AsyncGenerator<AudioSample, void> {
    const { packetFrames, times } = this;
    const wanted = Math.floor(Math.round(fromSec * OPUS_RATE) / packetFrames);
    const end = Math.min(times.length, Math.ceil((toSec * OPUS_RATE) / packetFrames));
    let next = Math.max(0, wanted - Math.ceil((PREROLL_SEC * OPUS_RATE) / packetFrames));
    if (next >= end) return;

    const decoded: AudioData[] = [];
    let failure: unknown;
    let wake = () => {};
    const decoder = new AudioDecoder({
      output: (data) => {
        decoded.push(data);
        wake();
      },
      error: (error) => {
        failure = error;
        wake();
      }
    });
    try {
      decoder.configure(this.config);
      const start = await this.packets.getPacket(times[next]);
      if (start?.timestamp !== times[next]) throw new Error("Part of this recording is missing.");
      const packets = this.packets.packets(start);
      let sent = next;
      let flushed = false;
      while (next < end) {
        while (sent < end && sent - next < MAX_DECODING) {
          const packet = await packets.next();
          if (packet.done) throw new Error("Part of this recording is missing.");
          decoder.decode(packet.value.toEncodedAudioChunk());
          sent += 1;
        }
        if (sent === end && !flushed) {
          flushed = true;
          decoder.flush().then(() => {
            // Everything has been decoded by now, so this only matters when a packet gave no audio.
            failure ??= new Error("Part of this recording is missing.");
            wake();
          }, (error) => {
            failure ??= error;
            wake();
          });
        }
        if (!decoded.length && !failure) await new Promise<void>((resolve) => { wake = resolve; });
        const data = decoded.shift();
        if (!data) throw failure;
        const sample = new AudioSample(data);
        const position = next;
        next += 1;
        if (position < wanted) {
          sample.close();
          continue;
        }
        sample.setTimestamp((position * packetFrames) / OPUS_RATE);
        yield sample;
      }
    } finally {
      for (const data of decoded) data.close();
      if (decoder.state !== "closed") decoder.close();
    }
  }
}

/** How many frames a packet in one of Opus's music modes holds. */
function celtFrames(packet: Uint8Array) {
  const count = [1, 2, 2, packet[1] & 63][packet[0] & 3];
  return count * (120 << ((packet[0] >> 3) & 3));
}
