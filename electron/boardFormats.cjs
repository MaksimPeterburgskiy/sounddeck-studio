// Reads and writes the two .sdboard layouts. Audio is copied in fixed-size
// chunks so memory use doesn't depend on the size of the board.
//
// Version 1 is one JSON object with base64 audio:
//   {"format":"sounddeck-board","version":1,"board":{…},"media":{"<storedName>":"<base64>",…}}
// SoundDeck 0.1.27 and earlier only read this version, and load it as a single
// string. Boards that fit use it so those versions can still open them.
//
// Version 2 holds boards that don't fit. Integers are little-endian uint32:
//   "SDBOARD\0" | version | manifest length | manifest (UTF-8 JSON) | crc32 of everything before it
//   then for each manifest.media entry, in order: audio bytes | crc32 of those bytes
// The manifest is { board, media: [{ name, size }] }.
//
// In both, a media name matches the storedName of one or more sounds, so
// shared audio is stored once.
const fs = require("node:fs/promises");
const { constants: { MAX_STRING_LENGTH } } = require("node:buffer");
const { crc32 } = require("node:zlib");

// Earlier versions can't write or open a file above V8's string limit of
// 536,870,888 characters. This stays 1 MiB below it. It's a property of those
// releases, so don't derive it from the current runtime.
const VERSION_1_MAX_BYTES = 511 * 1024 * 1024;
const VERSION_1_START = Buffer.from('{"format":"sounddeck-board","version":1,"board":');
const VERSION_1_MEDIA = Buffer.from(',"media":{');
const VERSION_1_END = Buffer.from("}}");

const MAGIC = Buffer.from("SDBOARD\0");
const VERSION = 2;
const HEADER_BYTES = 16;
const CHECKSUM_BYTES = 4;

const CHUNK_BYTES = 1024 * 1024;
const BASE64_SOURCE_BYTES = CHUNK_BYTES / 4 * 3;
const QUOTE = 0x22;

class BoardFileError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

function uint32(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

async function fill(input, target, position) {
  for (let offset = 0; offset < target.length;) {
    const { bytesRead } = await input.read(target, offset, target.length - offset, position + offset);
    if (!bytesRead) throw new BoardFileError("damaged-file");
    offset += bytesRead;
  }
  return target;
}

// Collects small pieces into whole chunks, since a board can have hundreds of tiny clips.
function createChunkWriter(output) {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let used = 0;
  async function flush() {
    if (used) await output.writeFile(buffer.subarray(0, used));
    used = 0;
  }
  return {
    flush,
    async writeFile(bytes) {
      for (let copied = 0; copied < bytes.length;) {
        const count = bytes.copy(buffer, used, copied);
        copied += count;
        used += count;
        if (used === buffer.length) await flush();
      }
    }
  };
}

async function copyBytes({ input, position, size, output, buffer, signal }) {
  let checksum = 0;
  for (let copied = 0; copied < size;) {
    signal.throwIfAborted();
    const chunk = await fill(input, buffer.subarray(0, Math.min(buffer.length, size - copied)), position + copied);
    checksum = crc32(chunk, checksum);
    await output.writeFile(chunk);
    copied += chunk.length;
  }
  return checksum;
}

// Only a file that isn't there counts as missing. Any other failure must stop
// the export, or the backup would silently lose a sound the user still has.
async function sourceSize(mediaPath) {
  if (!mediaPath) return null;
  try {
    const stat = await fs.stat(mediaPath);
    return stat.isFile() ? stat.size : null;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

async function eachSource(sources, copy) {
  for (const [name, { mediaPath, size }] of sources) {
    const input = await fs.open(mediaPath, "r");
    try {
      if ((await input.stat()).size !== size) throw new Error("Audio file changed during export");
      await copy(input, size, name);
    } finally {
      await input.close();
    }
  }
}

function version1Bytes(board, sources) {
  let total = VERSION_1_START.length + board.length + VERSION_1_MEDIA.length + VERSION_1_END.length;
  total += Math.max(0, sources.size - 1); // Commas between clips.
  for (const [name, { size }] of sources) {
    total += Buffer.byteLength(JSON.stringify(name)) + 3 + 4 * Math.ceil(size / 3);
  }
  return total;
}

async function writeVersion1(output, board, sources, signal) {
  await output.writeFile(Buffer.concat([VERSION_1_START, board, VERSION_1_MEDIA]));
  const buffer = Buffer.allocUnsafe(BASE64_SOURCE_BYTES);
  let separator = "";
  await eachSource(sources, async (input, size, name) => {
    await output.writeFile(Buffer.from(`${separator}${JSON.stringify(name)}:"`));
    for (let copied = 0; copied < size;) {
      signal.throwIfAborted();
      // Whole chunks are divisible by three, so only a clip's last one is padded.
      const chunk = await fill(input, buffer.subarray(0, Math.min(buffer.length, size - copied)), copied);
      await output.writeFile(Buffer.from(chunk.toString("base64"), "latin1"));
      copied += chunk.length;
    }
    await output.writeFile(Buffer.from('"'));
    separator = ",";
  });
  await output.writeFile(VERSION_1_END);
}

async function writeVersion2(output, board, sources, signal) {
  const media = JSON.stringify([...sources].map(([name, { size }]) => ({ name, size })));
  const manifest = Buffer.concat([Buffer.from('{"board":'), board, Buffer.from(`,"media":${media}}`)]);
  const header = Buffer.concat([MAGIC, uint32(VERSION), uint32(manifest.length)]);
  await output.writeFile(header);
  await output.writeFile(manifest);
  await output.writeFile(uint32(crc32(manifest, crc32(header))));
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  await eachSource(sources, async (input, size) => {
    await output.writeFile(uint32(await copyBytes({ input, position: 0, size, output, buffer, signal })));
  });
}

// Resolves to the number of sounds that have no audio file.
async function writeBoardFile(output, board, { signal, version1MaxBytes = VERSION_1_MAX_BYTES }) {
  const sources = new Map();
  let missing = 0;
  for (const sound of board?.sounds || []) {
    if (sound.storedName && typeof sound.storedName === "string" && !sources.has(sound.storedName)) {
      const size = await sourceSize(sound.mediaPath);
      if (size !== null) sources.set(sound.storedName, { mediaPath: sound.mediaPath, size });
    }
    if (!sources.has(sound.storedName)) missing++;
  }
  const boardJson = Buffer.from(JSON.stringify(board ?? null));
  const write = version1Bytes(boardJson, sources) <= version1MaxBytes ? writeVersion1 : writeVersion2;
  const writer = createChunkWriter(output);
  await write(writer, boardJson, sources, signal);
  await writer.flush();
  return missing;
}

function parseBoard(bytes) {
  const board = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(board?.sounds)) throw new BoardFileError("not-a-board-backup");
  return board;
}

// The readers resolve to { board, extract }. `extract(visit)` calls
// `visit(name, copy)` for each stored clip. The visitor must await `copy(output)`,
// or `copy(null)` to skip the clip. With `fallback`, a BoardFileError from
// `extract` isn't final: discard the files and use the reader it resolves to.

async function readVersion2(input, fileSize, signal) {
  if (fileSize < HEADER_BYTES) throw new BoardFileError("damaged-file");
  const header = await fill(input, Buffer.alloc(HEADER_BYTES), 0);
  const version = header.readUInt32LE(8);
  if (version > VERSION) throw new BoardFileError("newer-version");
  const manifestBytes = header.readUInt32LE(12);
  let position = HEADER_BYTES + manifestBytes + CHECKSUM_BYTES;
  if (version !== VERSION || position > fileSize || manifestBytes > MAX_STRING_LENGTH) {
    throw new BoardFileError("damaged-file");
  }
  const manifestAndChecksum = await fill(input, Buffer.alloc(manifestBytes + CHECKSUM_BYTES), HEADER_BYTES);
  const manifest = manifestAndChecksum.subarray(0, manifestBytes);
  if (crc32(manifest, crc32(header)) !== manifestAndChecksum.readUInt32LE(manifestBytes)) {
    throw new BoardFileError("damaged-file");
  }

  let board, media;
  try {
    ({ board, media } = JSON.parse(manifest.toString("utf8")));
  } catch {
    throw new BoardFileError("damaged-file");
  }
  if (!Array.isArray(board?.sounds) || !Array.isArray(media)) throw new BoardFileError("damaged-file");
  const entries = [];
  for (const entry of media) {
    const { name, size } = entry || {};
    if (typeof name !== "string" || !Number.isSafeInteger(size) || size < 0) throw new BoardFileError("damaged-file");
    entries.push({ name, size, position });
    position += size + CHECKSUM_BYTES;
  }
  // Catches truncated files before any audio is written.
  if (position !== fileSize) throw new BoardFileError("damaged-file");

  return {
    board,
    async extract(visit) {
      const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
      for (const { name, size, position } of entries) {
        await visit(name, async (output) => {
          if (!output) return;
          const checksum = await copyBytes({ input, position, size, output, buffer, signal });
          const expected = await fill(input, Buffer.alloc(CHECKSUM_BYTES), position + size);
          if (checksum !== expected.readUInt32LE()) throw new BoardFileError("damaged-file");
        });
      }
    }
  };
}

function base64Padding(text) {
  return text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
}

// Buffered reads through a version 1 file, starting after VERSION_1_START.
function createTextReader(input, fileSize, { signal, chunkBytes = CHUNK_BYTES }) {
  let position = VERSION_1_START.length;
  let bytes = Buffer.alloc(0);

  async function readMore() {
    signal.throwIfAborted();
    // Doubling keeps the search for a long board linear.
    const length = Math.min(Math.max(chunkBytes, bytes.length), fileSize - position);
    if (!length) throw new BoardFileError("damaged-file");
    const next = await fill(input, Buffer.allocUnsafe(length), position);
    position += length;
    bytes = bytes.length ? Buffer.concat([bytes, next]) : next;
  }

  function take(length) {
    const taken = bytes.subarray(0, length);
    bytes = bytes.subarray(length);
    return taken;
  }

  return {
    atEnd: () => position === fileSize && !bytes.length,
    async character() {
      if (!bytes.length) await readMore();
      return take(1).toString("latin1");
    },
    // Returns everything before the delimiter and consumes both.
    async until(delimiter) {
      let searched = 0;
      for (;;) {
        const index = bytes.indexOf(delimiter, searched);
        if (index >= 0) {
          const found = take(index);
          take(delimiter.length);
          return found;
        }
        searched = Math.max(0, bytes.length - delimiter.length + 1);
        await readMore();
      }
    },
    // Decodes base64 up to the closing quote.
    async copyDecoded(output) {
      for (;;) {
        const quote = bytes.indexOf(QUOTE);
        // Hold back the last group of four until the quote arrives, since it may be padded.
        const length = quote < 0 ? Math.max(0, Math.floor(bytes.length / 4) - 1) * 4 : quote;
        const text = take(length).toString("latin1");
        const padding = quote < 0 ? 0 : base64Padding(text);
        const decoded = Buffer.from(text, "base64");
        // Node skips invalid characters, which would quietly corrupt the audio.
        if (decoded.length !== text.length / 4 * 3 - padding) throw new BoardFileError("damaged-file");
        if (output && decoded.length) await output.writeFile(decoded);
        if (quote >= 0) {
          take(1);
          return;
        }
        await readMore();
      }
    }
  };
}

// Streams the exact layout SoundDeck writes, after VERSION_1_START. Resolves to
// null if the board or the ending differs. A difference further on makes
// `extract` throw a BoardFileError, and `fallback` reads the file as plain JSON.
async function readVersion1(input, filePath, fileSize, options) {
  // A JSON object must end with a brace. Don't load a whole large backup into
  // memory just to discover that it was cut off in the middle of a clip.
  const tail = Buffer.alloc(Math.min(fileSize, 64));
  await fill(input, tail, fileSize - tail.length);
  const ending = tail.toString("latin1").replace(/[ \t\r\n]+$/, "");
  if (ending && !ending.endsWith("}")) throw new BoardFileError("damaged-file");
  if (!ending.endsWith("}}")) return null;

  const reader = createTextReader(input, fileSize - (tail.length - ending.length), options);
  let board;
  try {
    // Quotes inside JSON strings are escaped, so this can only match a key.
    board = parseBoard(await reader.until(VERSION_1_MEDIA));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError || error instanceof BoardFileError) return null;
    throw error;
  }

  return {
    board,
    fallback: () => readJson(filePath, "damaged-file"),
    async extract(visit) {
      const seen = new Set();
      const damaged = () => new BoardFileError("damaged-file");
      let character = await reader.character();
      while (character !== "}") {
        if (character !== '"') throw damaged();
        let name;
        try {
          name = JSON.parse(`"${(await reader.until(Buffer.from('":"'))).toString("utf8")}"`);
        } catch (error) {
          throw error instanceof SyntaxError ? damaged() : error;
        }
        // JSON keeps the last of two equal keys, so leave that to the fallback.
        if (seen.has(name)) throw damaged();
        seen.add(name);
        await visit(name, (output) => reader.copyDecoded(output));
        character = await reader.character();
        if (character === ",") {
          character = await reader.character();
          if (character !== '"') throw damaged();
        } else if (character !== "}") {
          throw damaged();
        }
      }
      if (await reader.character() !== "}" || !reader.atEnd()) throw damaged();
    }
  };
}

// Accepts any valid base64, such as wrapped or unpadded text. Node skips or
// misreads other characters, so check for them.
function decodeBase64(text) {
  if (typeof text !== "string") throw new BoardFileError("damaged-file");
  const decoded = Buffer.from(text, "base64");
  const ascii = Buffer.byteLength(text) === text.length;
  if (ascii && decoded.length === text.length / 4 * 3 - base64Padding(text)) return decoded;
  const compact = text.replace(/\s+/g, "");
  const badLength = compact.endsWith("=") ? compact.length % 4 !== 0 : compact.length % 4 === 1;
  if (badLength || !/^[\w+/-]*={0,2}$/.test(compact)) throw new BoardFileError("damaged-file");
  return decoded;
}

// Needs memory for the whole file, so it's only for files that can't be streamed.
async function readJson(filePath, invalidReason) {
  let payload;
  try {
    payload = JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    // The whole file has to fit in one string, and Node reports that limit differently by size.
    const tooLarge = error instanceof RangeError || ["ERR_STRING_TOO_LONG", "ERR_FS_FILE_TOO_LARGE"].includes(error.code);
    throw new BoardFileError(tooLarge ? "file-too-large" : invalidReason);
  }
  if (payload?.format !== "sounddeck-board" || !Array.isArray(payload.board?.sounds)) {
    throw new BoardFileError("not-a-board-backup");
  }
  // Even a backup with missing audio has a media object. A broken map must
  // not turn into a successful restore that deletes the user's current sounds.
  if (!payload.media || typeof payload.media !== "object" || Array.isArray(payload.media)) {
    throw new BoardFileError("damaged-file");
  }
  return {
    board: payload.board,
    async extract(visit) {
      for (const [name, data] of Object.entries(payload.media)) {
        await visit(name, (output) => output?.writeFile(decodeBase64(data)));
      }
    }
  };
}

// `chunkBytes` is for tests.
async function readBoardFile(input, filePath, { signal, chunkBytes }) {
  const { size } = await input.stat();
  const start = Buffer.alloc(VERSION_1_START.length);
  await input.read(start, 0, start.length, 0);
  if (start.subarray(0, MAGIC.length).equals(MAGIC)) return readVersion2(input, size, signal);
  if (!start.equals(VERSION_1_START)) return readJson(filePath, "unreadable-file");
  return await readVersion1(input, filePath, size, { signal, chunkBytes }) || readJson(filePath, "damaged-file");
}

module.exports = { BoardFileError, readBoardFile, writeBoardFile };
