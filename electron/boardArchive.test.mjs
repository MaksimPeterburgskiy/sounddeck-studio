import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import archiveModule from "./boardArchive.cjs";

const { createBoardArchive } = archiveModule;

let root, sourceRoot, mediaRoot, file, archive;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "sounddeck-board-"));
  sourceRoot = path.join(root, "source");
  mediaRoot = path.join(root, "media");
  await fs.mkdir(sourceRoot);
  await fs.mkdir(mediaRoot);
  file = path.join(root, "board.sdboard");
  archive = createBoardArchive();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function addSound(name, bytes) {
  const mediaPath = path.join(sourceRoot, name);
  await fs.writeFile(mediaPath, bytes);
  return { id: name, title: `Title ${name}`, storedName: name, mediaPath, ext: path.extname(name), volume: 0.4 };
}

function version1(board, media) {
  return JSON.stringify({ format: "sounddeck-board", version: 1, board, media });
}

function restoredBytes(result) {
  return Promise.all(result.board.sounds.map((sound) => fs.readFile(sound.mediaPath)));
}

async function expectRejected(reason) {
  expect(await archive.importBoard(file, mediaRoot)).toEqual({ ok: false, reason });
  expect(await fs.readdir(mediaRoot)).toEqual([]);
}

describe("board files", () => {
  it("round-trips settings, order and byte-identical audio", async () => {
    // Empty, smaller than a copy chunk, exactly one chunk, and spanning chunks.
    const clips = [0, 1000, 1024 * 1024, 2.5 * 1024 * 1024].map((size) => randomBytes(size));
    const sounds = await Promise.all(clips.map((bytes, index) => addSound(`clip-${index}.wav`, bytes)));
    const board = { id: "b", name: "Szenen 🎧", color: "#123456", sounds };

    expect(await archive.exportBoard(board, file)).toEqual({ ok: true, filePath: file, missing: 0 });
    await fs.rm(sourceRoot, { recursive: true });
    const result = await archive.importBoard(file, mediaRoot);

    expect(result).toMatchObject({ ok: true, missing: 0, board: { name: "Szenen 🎧", color: "#123456" } });
    expect(result.board.sounds.map(({ title, volume }) => ({ title, volume }))).toEqual(sounds.map(({ title, volume }) => ({ title, volume })));
    for (const [index, sound] of result.board.sounds.entries()) {
      expect(sound.id).not.toBe(sounds[index].id);
      expect(sound.mediaPath).toBe(path.join(mediaRoot, sound.storedName));
    }
    const restored = await restoredBytes(result);
    restored.forEach((bytes, index) => expect(bytes.equals(clips[index])).toBe(true));
  });

  it("stores and restores shared audio once", async () => {
    const bytes = randomBytes(300_000);
    const sound = await addSound("shared.mp3", bytes);
    await archive.exportBoard({ sounds: [sound, { ...sound, id: "copy", title: "Copy" }] }, file);

    expect((await fs.stat(file)).size).toBeLessThan(2 * bytes.length);
    const { board } = await archive.importBoard(file, mediaRoot);
    expect(board.sounds.map((entry) => entry.title)).toEqual(["Title shared.mp3", "Copy"]);
    expect(board.sounds[0].mediaPath).toBe(board.sounds[1].mediaPath);
    expect(await fs.readdir(mediaRoot)).toHaveLength(1);
  });

  it("imports version 1 files and reports sounds without audio", async () => {
    const bytes = randomBytes(1000);
    const sounds = [
      { id: "a", storedName: "a.wav" },
      { id: "b", storedName: "a.wav" },
      { id: "c", storedName: "missing.wav" }
    ];
    await fs.writeFile(file, version1({ name: "Old", sounds }, { "a.wav": bytes.toString("base64") }));

    const result = await archive.importBoard(file, mediaRoot);
    expect(result).toMatchObject({ ok: true, missing: 1, board: { name: "Old" } });
    expect(await fs.readdir(mediaRoot)).toHaveLength(1);
    expect((await restoredBytes(result)).map((restored) => restored.equals(bytes))).toEqual([true, true]);
  });

  it("rejects a version 1 file that is too large to parse", async () => {
    await fs.writeFile(file, version1({ sounds: [] }, {}));
    // Sparse, so this takes no real disk space. Node refuses to read it as text.
    await fs.truncate(file, 3 * 1024 ** 3);
    await expectRejected("file-too-large");
  });

  it("writes only app-named audio files inside the media folder", async () => {
    const data = Buffer.from("x").toString("base64");
    const names = ["../escape.wav", "..\\escape.wav", "/tmp/escape.wav", "script.exe", "ok.wav"];
    await fs.writeFile(file, version1({ sounds: names.map((storedName) => ({ storedName, mediaPath: "/etc/passwd" })) },
      Object.fromEntries(names.map((name) => [name, data]))));

    const { board, missing } = await archive.importBoard(file, mediaRoot);
    expect(missing).toBe(4);
    expect(board.sounds).toHaveLength(1);
    expect(await fs.readdir(mediaRoot)).toEqual([board.sounds[0].storedName]);
    expect(board.sounds[0].storedName).toMatch(/^[0-9a-f-]{36}\.wav$/);
    expect((await fs.readdir(root)).sort()).toEqual(["board.sdboard", "media", "source"]);
  });

  it("rejects truncated, corrupt, newer and unrelated files without leaving audio behind", async () => {
    const sounds = [await addSound("a.wav", randomBytes(5000)), await addSound("b.wav", randomBytes(5000))];
    await archive.exportBoard({ sounds }, file);
    const valid = await fs.readFile(file);
    const flipped = (offset) => {
      const bytes = Buffer.from(valid);
      bytes[offset] ^= 1;
      return bytes;
    };
    const newer = Buffer.from(valid);
    newer.writeUInt32LE(3, 8);

    for (const [bytes, reason] of [
      [valid.subarray(0, 10), "damaged-file"],
      [valid.subarray(0, 100), "damaged-file"],
      [valid.subarray(0, -1), "damaged-file"],
      [Buffer.concat([valid, Buffer.from("x")]), "damaged-file"],
      [flipped(12), "damaged-file"], // Manifest length
      [flipped(40), "damaged-file"], // Manifest
      [flipped(valid.length - 100), "damaged-file"], // Last clip, after the first was written
      [newer, "newer-version"],
      ["", "unreadable-file"],
      ["not json", "unreadable-file"],
      ['{"format":"other"}', "not-a-board-backup"]
    ]) {
      await fs.writeFile(file, bytes);
      await expectRejected(reason);
    }
  });

  it("reports sounds whose source audio is gone", async () => {
    const kept = await addSound("kept.wav", randomBytes(10));
    const gone = await addSound("gone.wav", randomBytes(10));
    await fs.rm(gone.mediaPath);

    expect(await archive.exportBoard({ sounds: [gone, kept] }, file)).toMatchObject({ ok: true, missing: 1 });
    const result = await archive.importBoard(file, mediaRoot);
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

    expect(await archive.exportBoard({ sounds }, file)).toEqual({ ok: false, reason: "failed" });
    expect(await fs.readFile(file, "utf8")).toBe("previous backup");
    expect((await fs.readdir(root)).sort()).toEqual(["board.sdboard", "media", "source"]);
  });

  it.each(["export", "import"])("removes partial files when the app quits during an %s", async (kind) => {
    const sounds = [await addSound("a.wav", randomBytes(10)), await addSound("b.wav", randomBytes(10))];
    await archive.exportBoard({ sounds }, file);
    const before = await fs.readFile(file);
    const partialRoot = kind === "export" ? root : mediaRoot;
    const listed = await fs.readdir(partialRoot);
    const open = fs.open;
    let opened = 0;
    let synchronouslyLeft;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      // The third open is the second clip, after partial output exists.
      if (++opened === 3) {
        archive.cancel();
        synchronouslyLeft = (await fs.readdir(partialRoot)).sort();
      }
      return handle;
    });

    const result = kind === "export" ? archive.exportBoard({ sounds }, file) : archive.importBoard(file, mediaRoot);
    expect(await result).toEqual({ ok: false, canceled: true });
    expect(synchronouslyLeft).toEqual(listed.sort());
    expect((await fs.readdir(partialRoot)).sort()).toEqual(listed);
    expect((await fs.readFile(file)).equals(before)).toBe(true);
  });
});
