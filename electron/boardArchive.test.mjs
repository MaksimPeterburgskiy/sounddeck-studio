import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import archiveModule from "./boardArchive.cjs";
import formatsModule from "./boardFormats.cjs";

const { createBoardArchive } = archiveModule;
const { readBoardFile } = formatsModule;

// Every board fits in version 1, or none does.
const formats = [["version 1", undefined], ["version 2", 0]];

let root, sourceRoot, mediaRoot, exportRoot, file;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "sounddeck-board-"));
  sourceRoot = path.join(root, "source");
  mediaRoot = path.join(root, "media");
  exportRoot = path.join(root, "exports");
  await Promise.all([sourceRoot, mediaRoot, exportRoot].map((directory) => fs.mkdir(directory)));
  await fs.writeFile(path.join(root, "library.json"), "{}");
  file = path.join(exportRoot, "board.sdboard");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

function createArchive(version1MaxBytes) {
  return createBoardArchive({ root, mediaRoot, libraryFile: path.join(root, "library.json"), version1MaxBytes });
}

async function addSound(name, bytes) {
  const mediaPath = path.join(sourceRoot, name);
  await fs.writeFile(mediaPath, bytes);
  return { id: name, title: `Title ${name}`, storedName: name, mediaPath, ext: path.extname(name), volume: 0.4 };
}

// How earlier releases wrote every board.
function version1(board, media) {
  return JSON.stringify({ format: "sounddeck-board", version: 1, board, media });
}

function restoredBytes(result) {
  return Promise.all(result.board.sounds.map((sound) => fs.readFile(sound.mediaPath)));
}

async function expectRejected(bytes, reason) {
  await fs.writeFile(file, bytes);
  expect(await createArchive().importBoard(file)).toEqual({ ok: false, reason });
  await expectNoLeftovers();
}

async function expectNoLeftovers() {
  expect(await fs.readdir(mediaRoot)).toEqual([]);
  expect(await fs.readdir(exportRoot)).toEqual(["board.sdboard"]);
  expect((await fs.readdir(root)).sort()).toEqual(["exports", "library.json", "media", "source"]);
}

describe.each(formats)("board files in %s", (format, version1MaxBytes) => {
  it("round-trips settings, order and byte-identical audio", async () => {
    // Empty, both base64 paddings, whole and partial chunks.
    const clips = [0, 1000, 1001, 768 * 1024, 1024 * 1024, 2.5 * 1024 * 1024].map((size) => randomBytes(size));
    const sounds = await Promise.all(clips.map((bytes, index) => addSound(`clip-${index}.wav`, bytes)));
    const board = { id: "b", name: 'Szenen 🎧 ,"media":{', color: "#123456", sounds };
    const archive = createArchive(version1MaxBytes);

    expect(await archive.exportBoard(board, file)).toEqual({ ok: true, filePath: file, missing: 0 });
    if (format === "version 1") {
      // Earlier releases must be able to read it.
      const expected = version1(board, Object.fromEntries(clips.map((bytes, index) => [`clip-${index}.wav`, bytes.toString("base64")])));
      expect((await fs.readFile(file)).equals(Buffer.from(expected))).toBe(true);
    }
    await fs.rm(sourceRoot, { recursive: true });
    const result = await archive.importBoard(file);

    expect(result).toMatchObject({ ok: true, missing: 0, board: { name: board.name, color: "#123456" } });
    expect(result.board.sounds.map(({ title, volume }) => ({ title, volume }))).toEqual(sounds.map(({ title, volume }) => ({ title, volume })));
    for (const [index, sound] of result.board.sounds.entries()) {
      expect(sound.id).not.toBe(sounds[index].id);
      expect(sound.mediaPath).toBe(path.join(mediaRoot, sound.storedName));
    }
    const restored = await restoredBytes(result);
    restored.forEach((bytes, index) => expect(bytes.equals(clips[index])).toBe(true));
    expect((await fs.readdir(root)).sort()).toEqual(["exports", "library.json", "media"]);
  });

  it("stores and restores shared audio once", async () => {
    const bytes = randomBytes(300_000);
    const sound = await addSound("shared.mp3", bytes);
    const archive = createArchive(version1MaxBytes);
    await archive.exportBoard({ sounds: [sound, { ...sound, id: "copy", title: "Copy" }] }, file);

    expect((await fs.stat(file)).size).toBeLessThan(2 * bytes.length);
    const { board } = await archive.importBoard(file);
    expect(board.sounds.map((entry) => entry.title)).toEqual(["Title shared.mp3", "Copy"]);
    expect(board.sounds[0].mediaPath).toBe(board.sounds[1].mediaPath);
    expect(await fs.readdir(mediaRoot)).toHaveLength(1);
  });

  it("reports sounds whose source audio is gone", async () => {
    const kept = await addSound("kept.wav", randomBytes(10));
    const gone = await addSound("gone.wav", randomBytes(10));
    await fs.rm(gone.mediaPath);
    const archive = createArchive(version1MaxBytes);

    expect(await archive.exportBoard({ sounds: [gone, kept] }, file)).toMatchObject({ ok: true, missing: 1 });
    const result = await archive.importBoard(file);
    expect(result).toMatchObject({ ok: true, missing: 1 });
    expect(result.board.sounds.map((sound) => sound.title)).toEqual(["Title kept.wav"]);
  });

  it("fails instead of omitting a sound that can't be read, and keeps the previous backup", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sounds = [await addSound("a.wav", randomBytes(10)), await addSound("b.wav", randomBytes(10))];
    await fs.writeFile(file, "previous backup");
    const open = fs.open;
    vi.spyOn(fs, "open").mockImplementation((target, ...args) => target === sounds[1].mediaPath
      ? Promise.reject(Object.assign(new Error("I/O error"), { code: "EIO" }))
      : open(target, ...args));

    expect(await createArchive(version1MaxBytes).exportBoard({ sounds }, file)).toEqual({ ok: false, reason: "failed" });
    expect(await fs.readFile(file, "utf8")).toBe("previous backup");
    await expectNoLeftovers();
  });

  it("rejects truncated and corrupt files without leaving audio behind", async () => {
    const sounds = [await addSound("a.wav", randomBytes(5000)), await addSound("b.wav", randomBytes(5000))];
    await createArchive(version1MaxBytes).exportBoard({ sounds }, file);
    const valid = await fs.readFile(file);
    for (const length of [10, 100, valid.length - 3000, valid.length - 1]) {
      await expectRejected(valid.subarray(0, length), length === 10 && format === "version 1" ? "unreadable-file" : "damaged-file");
    }
    // In the last clip, after the first was written.
    const corrupt = Buffer.from(valid);
    corrupt[valid.length - 100] ^= 0x80; // Always changes the byte and invalidates version 1 base64.
    await expectRejected(corrupt, "damaged-file");
  });

  it.each(["export", "import"])("removes partial files when the app quits or crashes during an %s", async (kind) => {
    const sounds = [await addSound("a.wav", randomBytes(10)), await addSound("b.wav", randomBytes(10))];
    await createArchive(version1MaxBytes).exportBoard({ sounds }, file);
    const before = await fs.readFile(file);
    const open = fs.open;
    for (const ending of ["quit", "crash"]) {
      const archive = createArchive(version1MaxBytes);
      const paused = Promise.withResolvers();
      const resume = Promise.withResolvers();
      let opened = 0;
      const spy = vi.spyOn(fs, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        // The third open is the second clip, after partial output exists.
        if (++opened === 3) {
          paused.resolve();
          await resume.promise;
        }
        return handle;
      });
      const result = kind === "export" ? archive.exportBoard({ sounds }, file) : archive.importBoard(file);
      await paused.promise;
      expect([...await fs.readdir(mediaRoot), ...await fs.readdir(exportRoot)].length).toBeGreaterThan(1);

      if (ending === "quit") archive.cancel();
      else await createArchive().removeLeftovers();
      expect(await fs.readdir(mediaRoot)).toEqual([]);
      expect(await fs.readdir(exportRoot)).toEqual(["board.sdboard"]);

      archive.cancel();
      resume.resolve();
      expect(await result).toEqual({ ok: false, canceled: true });
      spy.mockRestore();
      await expectNoLeftovers();
    }
    expect((await fs.readFile(file)).equals(before)).toBe(true);
  });
});

describe("board file compatibility", () => {
  it("uses version 1 up to the size limit and version 2 above it", async () => {
    const board = { sounds: [await addSound("a.wav", randomBytes(3000))] };
    await createArchive().exportBoard(board, file);
    const { size } = await fs.stat(file);
    for (const [limit, start] of [[size, "{"], [size - 1, "S"]]) {
      await createArchive(limit).exportBoard(board, file);
      expect((await fs.readFile(file, "utf8"))[0]).toBe(start);
    }
  });

  it("reads version 1 files wherever the read chunks end", async () => {
    // One clip per padding length, an empty one, and names with escaped and multibyte characters.
    const clips = { "a.wav": randomBytes(12), 'b":".wav': randomBytes(13), "c.wav": randomBytes(14), "🎧.wav": randomBytes(0) };
    const board = { sounds: Object.keys(clips).map((storedName) => ({ storedName })) };
    const bytes = Buffer.from(version1(board, Object.fromEntries(Object.entries(clips).map(([name, clip]) => [name, clip.toString("base64")]))));
    // In memory, because creating the audio files for every position is slow on Windows.
    const input = {
      stat: async () => ({ size: bytes.length }),
      read: async (target, offset, length, position) => ({ bytesRead: bytes.copy(target, offset, position, position + length) })
    };
    const signal = new AbortController().signal;
    // Every position in the file becomes a chunk boundary for some size.
    for (let chunkBytes = 1; chunkBytes <= bytes.length; chunkBytes++) {
      // Reading the whole file instead of streaming it would fail, since this path doesn't exist.
      const reader = await readBoardFile(input, file, { signal, chunkBytes });
      const restored = {};
      await reader.extract(async (name, copy) => {
        const chunks = [];
        await copy({ writeFile: async (chunk) => { chunks.push(chunk); } });
        restored[name] = Buffer.concat(chunks);
      });
      expect(reader.board).toEqual(board);
      expect(restored).toEqual(clips);
    }
  });

  it("imports version 1 files that were edited or reformatted", async () => {
    const bytes = randomBytes(1000);
    const data = bytes.toString("base64");
    const board = { name: "Old", sounds: [{ storedName: "a.wav" }, { storedName: "missing.wav" }, null] };
    const text = version1(board, { "a.wav": data });
    const payload = JSON.parse(text);
    for (const edited of [
      JSON.stringify(payload, null, 2),
      JSON.stringify({ media: payload.media, board, version: 1, format: payload.format }),
      `${text}\n`,
      `${text.slice(0, -1)},"note":{}}`,
      text.replace(',"media":{', ', "media": { '),
      text.replace(/"}}$/, '" }}'),
      text.replace('"a.wav":"', '"a.wav":"AAAA","a.wav":"'),
      text.replace('"a.wav":"', '"other.wav":null,"a.wav":"'),
      text.replace(data, data.replaceAll("/", "\\/")),
      text.replace(data, `${data.slice(0, 76)}\\n${data.slice(76).replace(/=+$/, "")}`)
    ]) {
      await fs.writeFile(file, edited);
      const result = await createArchive().importBoard(file);
      expect(result).toMatchObject({ ok: true, missing: 2, board: { name: "Old" } });
      expect(await restoredBytes(result)).toEqual([bytes]);
      // Nothing is left from an attempt that had to start over.
      expect(await fs.readdir(mediaRoot)).toEqual([result.board.sounds[0].storedName]);
      await fs.rm(result.board.sounds[0].mediaPath);
    }
    await expectRejected(text.replace('"a.wav":"', '"b.wav":"AAAA""a.wav":"'), "damaged-file");
    for (const invalid of ["*", "\u2038"]) await expectRejected(text.replace(data, `${invalid}${data.slice(1)}`), "damaged-file");
  });

  it("doesn't replace a board with an empty one when the version 1 media map is damaged", async () => {
    const board = { sounds: [{ storedName: "a.wav" }] };
    for (const media of [undefined, null, [], "bad", { "a.wav": {} }, { "a.wav": "====" }]) {
      await expectRejected(version1(board, media), "damaged-file");
    }
  });

  it("handles trailing whitespace and truncated audio without loading the whole version 1 file", async () => {
    const board = { sounds: [{ storedName: "a.wav" }] };
    const text = version1(board, { "a.wav": "AQIDBA==" });
    const read = vi.spyOn(fs, "readFile");
    await expectRejected(text.slice(0, -5), "damaged-file");
    await fs.writeFile(file, text + "\r\n");
    const result = await createArchive().importBoard(file);
    expect(result).toMatchObject({ ok: true, missing: 0 });
    expect(read).not.toHaveBeenCalled();
    expect(await restoredBytes(result)).toEqual([Buffer.from([1, 2, 3, 4])]);
  });

  it("writes only app-named audio files inside the media folder", async () => {
    const data = Buffer.from("x").toString("base64");
    const names = ["../escape.wav", "..\\escape.wav", "/tmp/escape.wav", "script.exe", "ok.wav"];
    await fs.writeFile(file, version1({ sounds: names.map((storedName) => ({ storedName, mediaPath: "/etc/passwd" })) },
      Object.fromEntries(names.map((name) => [name, data]))));

    const { board, missing } = await createArchive().importBoard(file);
    expect(missing).toBe(4);
    expect(board.sounds).toHaveLength(1);
    expect(await fs.readdir(mediaRoot)).toEqual([board.sounds[0].storedName]);
    expect(board.sounds[0].storedName).toMatch(/^[0-9a-f-]{36}\.wav$/);
    expect((await fs.readdir(root)).sort()).toEqual(["exports", "library.json", "media", "source"]);
  });

  it("rejects newer, damaged, unrelated and oversized files", async () => {
    await createArchive(0).exportBoard({ sounds: [await addSound("a.wav", randomBytes(10))] }, file);
    const valid = await fs.readFile(file);
    const newer = Buffer.from(valid);
    newer.writeUInt32LE(3, 8);
    const badManifest = Buffer.from(valid);
    badManifest[40] ^= 1;
    await expectRejected(newer, "newer-version");
    await expectRejected(badManifest, "damaged-file");
    await expectRejected(Buffer.concat([valid, Buffer.from("x")]), "damaged-file");
    await expectRejected("", "unreadable-file");
    await expectRejected("not json", "unreadable-file");
    await expectRejected('{"format":"other"}', "not-a-board-backup");

    vi.spyOn(fs, "readFile").mockRejectedValue(new RangeError("Invalid string length"));
    await expectRejected("{ }", "file-too-large");
  });
});

it("doesn't hand deleted audio to the renderer when quitting as the import closes", async () => {
  const archive = createArchive();
  await archive.exportBoard({ sounds: [await addSound("a.wav", randomBytes(10))] }, file);
  const input = await fs.open(file, "r");
  const close = input.close.bind(input);
  vi.spyOn(fs, "open").mockResolvedValueOnce(input);
  vi.spyOn(input, "close").mockImplementation(async () => {
    archive.cancel();
    await close();
  });

  expect(await archive.importBoard(file)).toEqual({ ok: false, canceled: true });
  await expectNoLeftovers();
});

it("never removes audio the library uses, or files it didn't create", async () => {
  const name = (extension) => `${randomUUID()}.${extension}`;
  const used = path.join(mediaRoot, name("wav"));
  const unused = path.join(mediaRoot, name("wav"));
  const unrelated = [path.join(mediaRoot, "keep.wav"), path.join(exportRoot, "notes.tmp"), path.join(exportRoot, name("wav"))];
  await Promise.all([used, unused, ...unrelated].map((target) => fs.writeFile(target, "x")));
  await fs.writeFile(path.join(root, "library.json"), JSON.stringify({ boards: [{ sounds: [{ mediaPath: used }] }] }));
  await fs.writeFile(path.join(root, `board-transfer-${randomUUID()}.json`), JSON.stringify([used, unused, ...unrelated]));

  await createArchive().removeLeftovers();
  expect((await fs.readdir(mediaRoot)).sort()).toEqual(["keep.wav", path.basename(used)].sort());
  expect(await fs.readdir(exportRoot)).toHaveLength(2);
  expect((await fs.readdir(root)).sort()).toEqual(["exports", "library.json", "media", "source"]);
});
