import type { SoundSlot } from "../types";
import { createWaveform } from "./waveform";

const PCM_RATES = [44100, 48000, 96000];
// KSDATAFORMAT_SUBTYPE_PCM in the on-disk GUID byte order.
const PCM_SUBFORMAT = [1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71];

function knownLayout(channels: number, mask: number) {
  return (channels === 1 && mask === 0x4) || (channels === 2 && mask === 0x3) ||
    (channels === 6 && (mask === 0x3f || mask === 0x60f)); // 5.1 with rear or side speakers
}

// Plain or extensible PCM, optionally with a LIST/INFO tag before data.
// Anything we can't account for exactly stays on the whole-file decoder.
export function parsePcmWav(header: ArrayBuffer, size: number) {
  const view = new DataView(header);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  const tag = (offset: number) => String.fromCharCode(...new Uint8Array(header, offset, 4));
  if (header.byteLength < 44 || tag(0) !== "RIFF" || u32(4) + 8 !== size || tag(8) !== "WAVE" ||
      tag(12) !== "fmt ") return;
  const channels = u16(22), rate = u32(24), stride = u16(32), bits = u16(34);
  if (![16, 24].includes(bits) || !PCM_RATES.includes(rate) ||
      stride !== channels * bits / 8 || u32(28) !== rate * stride) return;
  const format = u16(20), fmtSize = u32(16);
  if (format === 0xfffe) {
    if (fmtSize !== 40 || header.byteLength < 68 || u16(36) !== 22 || u16(38) !== bits ||
        !knownLayout(channels, u32(40)) || !PCM_SUBFORMAT.every((byte, i) => view.getUint8(44 + i) === byte)) return;
  } else if (format !== 1 || fmtSize !== 16 || ![1, 2].includes(channels)) return;
  let offset = 20 + fmtSize;
  if (tag(offset) === "LIST") {
    const length = u32(offset + 4);
    if (length < 4 || length % 2 || offset + 8 + length + 8 > header.byteLength || tag(offset + 8) !== "INFO") return;
    offset += 8 + length;
  }
  const bytes = u32(offset + 4);
  if (tag(offset) !== "data" || !bytes || bytes % stride || bytes % 2 || offset + 8 + bytes !== size) return;
  return { start: offset + 8, rate, stride, channels, frames: bytes / stride };
}

export async function analyzePcmWav(sound: SoundSlot, context: OfflineAudioContext, cacheBudget: number) {
  const target = context.sampleRate;
  if (sound.size < 16 * 1024 * 1024 || !/\.wav$/i.test(sound.mediaPath) || !PCM_RATES.includes(target)) return;
  const read = (start: number, end: number) => window.sounddeck.readMediaRange(sound.mediaPath, start, end);
  const header = await read(0, 4096);
  const info = parsePcmWav(header, sound.size);
  if (!info) return;
  const { start, rate, stride, channels, frames } = info;
  // Match Blink AudioBus::TryCreateBySampleRateConverting, including truncation.
  const ratio = rate / target;
  const length = Math.floor(frames / ratio);
  // Preserve warm playback for small imports. Fractional-rate conversions
  // can round differently at chunk boundaries, so never cache those chunks.
  const keep = length * channels * Float32Array.BYTES_PER_ELEMENT <= cacheBudget;
  if (keep && rate !== target && rate !== target * 2 && target !== rate * 2) {
    // Keep one continuous resampling pass. Bound the IPC copies even here.
    const bytes = new Uint8Array(sound.size);
    bytes.set(new Uint8Array(header));
    const step = 4 * 1024 * 1024;
    for (let i = header.byteLength; i < bytes.length; i += step) {
      const end = Math.min(bytes.length, i + step);
      const part = await read(i, end);
      if (part.byteLength !== end - i) return;
      bytes.set(new Uint8Array(part), i);
    }
    return context.decodeAudioData(bytes.buffer);
  }
  const buffer = keep ? context.createBuffer(channels, length, target) : undefined;
  const waveform = createWaveform(length);
  // Align starts on whole seconds. Include 10 ms of filter history and
  // lookahead on either side, then discard that overlap after resampling.
  // Keep reads below 5.8 MB, including 24-bit 5.1 at 96 kHz.
  const seconds = Math.floor((rate === 96000 ? 10 : 20) / (channels === 6 ? 3 : 1));
  const chunk = rate * seconds;
  async function readChunk(i: number) {
    const from = i ? i - rate / 100 : 0;
    const to = Math.min(frames, i + chunk + rate / 100);
    // Read a header's worth of extra bytes before the samples. Reuse that
    // space to make a standalone WAV without copying the PCM payload.
    let bytes = await read(from * stride, start + to * stride);
    if (bytes.byteLength !== start + (to - from) * stride) return;
    // Truncating the tail separately can lose one output frame. Extend
    // Blink's zero padding past EOF so the resampler emits that frame.
    // The original length still limits what we keep.
    if (to === frames && Math.floor((to - from) / ratio) < length - from * target / rate) {
      const padded = new Uint8Array(bytes.byteLength + 2 * stride);
      padded.set(new Uint8Array(bytes));
      bytes = padded.buffer;
    }
    new Uint8Array(bytes).set(new Uint8Array(header, 0, start));
    const view = new DataView(bytes);
    view.setUint32(4, bytes.byteLength - 8, true);
    view.setUint32(start - 4, bytes.byteLength - start, true);
    return bytes;
  }

  let bytes = await readChunk(0);
  for (let i = 0; i < frames; i += chunk) {
    if (!bytes) return;
    const [decoded, next] = await Promise.all([
      context.decodeAudioData(bytes),
      i + chunk < frames ? readChunk(i + chunk) : undefined
    ]);
    bytes = next;
    const skip = i ? target / 100 : 0;
    const offset = i / rate * target;
    const count = Math.min(target * seconds, length - offset);
    if (decoded.numberOfChannels !== channels || decoded.sampleRate !== target || decoded.length < skip + count) return;
    if (buffer) {
      for (let channel = 0; channel < channels; channel++) {
        buffer.copyToChannel(decoded.getChannelData(channel).subarray(skip, skip + count), channel, offset);
      }
    } else {
      waveform.add(decoded.getChannelData(0).subarray(skip, skip + count));
    }
  }
  return buffer ?? { duration: length / target, waveform: waveform.peaks };
}
