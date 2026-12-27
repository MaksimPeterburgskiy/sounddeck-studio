import { FLAC, type InputFormat, MP3, MP4, WAVE } from "mediabunny";

type Read = (start: number, end: number) => Promise<DataView>;

const UNKNOWN = "This file doesn't say how long its audio is.";

/**
 * How many frames decodeAudioData finds in a file FFmpeg has just written, without decoding it. `stated` is
 * the length in the file, which can include padding from the encoder. Leave out formats that weren't checked.
 */
export async function decodedLength(format: InputFormat, stated: number, sampleRate: number, read: Read) {
  if (format === WAVE || format === FLAC) return stated;
  if (format === MP3) return stated + MP3_DECODER_DELAY - await mp3Padding(read);
  if (format === MP4) return Math.min(stated, Math.round(await editedSeconds(read) * sampleRate));
  throw new Error(UNKNOWN);
}

/** The padding in the LAME tag also covers this delay, which is already missing from the stated length. */
const MP3_DECODER_DELAY = 529;
/** The tag comes after the frame header and up to 32 bytes of side information. */
const MP3_TAG_WITHIN = 4 + 32;
const MP3_TAG_BYTES = 144;

async function mp3Padding(read: Read) {
  const id3 = await read(0, 10);
  const audio = text(id3, 0, 3) === "ID3" ? 10 + [6, 7, 8, 9].reduce((size, at) => size * 128 + id3.getUint8(at), 0) : 0;
  const head = await read(audio, audio + MP3_TAG_WITHIN + MP3_TAG_BYTES);
  for (let at = 4; at <= MP3_TAG_WITHIN; at += 1) {
    if (!["Info", "Xing"].includes(text(head, at, 4))) continue;
    // Only with all four optional fields is the encoder's part where we expect it.
    if (head.getUint32(at + 4) !== 0xf || !["LAME", "Lavc", "Lavf"].includes(text(head, at + 120, 4))) break;
    return head.getUint16(at + 142) & 0xfff;
  }
  throw new Error(UNKNOWN);
}

/** How much of an MP4's only track its edit list plays. */
async function editedSeconds(read: Read) {
  const movie = await findBox(read, "moov", 0, Infinity);
  const header = await findBox(read, "mvhd", ...movie);
  const track = await findBox(read, "trak", ...movie);
  const list = await findBox(read, "elst", ...await findBox(read, "edts", ...track));
  const [movieHeader, edits] = await Promise.all([read(header[0], header[0] + 16), read(list[0], list[0] + 12)]);
  // Version 0 of both, and a single edit.
  if (movieHeader.getUint8(0) || edits.getUint8(0) || edits.getUint32(4) !== 1) throw new Error(UNKNOWN);
  return edits.getUint32(8) / movieHeader.getUint32(12);
}

/** Where the contents of the first box of this type start and end. */
async function findBox(read: Read, type: string, start: number, end: number): Promise<[start: number, end: number]> {
  for (let at = start; at < end;) {
    // Reading past the end of the file throws.
    const header = await read(at, at + 16);
    const large = header.getUint32(0) === 1;
    const size = large ? Number(header.getBigUint64(8)) : header.getUint32(0);
    if (size < 8) break;
    if (text(header, 4, 4) === type) return [at + (large ? 16 : 8), at + size];
    at += size;
  }
  throw new Error(UNKNOWN);
}

function text(view: DataView, at: number, length: number) {
  return String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + at, length));
}
