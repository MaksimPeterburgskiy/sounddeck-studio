import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import soundImagesModule from "./soundImages.cjs";

const { createSoundImages } = soundImagesModule;
const png = (text) => `data:image/png;base64,${Buffer.from(`synthetic image ${text}`).toString("base64")}`;
const libraryOf = (...images) => ({ version: 1, boards: [{ id: "board", sounds: images.map((image, index) => ({ id: `sound-${index}`, title: `Sound ${index}`, ...(image ? { image } : {}) })) }] });
const imagesOf = (library) => library.boards[0].sounds.map((sound) => sound.image);

let folder, root, libraryFile, images;

async function save(library) {
  await fs.writeFile(libraryFile, JSON.stringify(library));
  return library;
}

beforeEach(async () => {
  // Spaces, # and % are legal in user names and special in URLs.
  folder = await fs.mkdtemp(path.join(os.tmpdir(), "sounddeck images #1 50% "));
  root = path.join(folder, "images");
  libraryFile = path.join(folder, "library.json");
  images = createSoundImages(root);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(folder, { recursive: true, force: true });
});

describe("sound image files", () => {
  it("moves inline images to shared files and keeps the original library", async () => {
    const svg = "data:image/svg+xml;base64,PHN2Zy8+";
    const library = await save(libraryOf(png("a"), png("a"), png("b"), svg, `${png("c")}?`, undefined));
    const migrated = await images.migrate(library, libraryFile);
    const [first, duplicate, second, ...rest] = imagesOf(migrated);
    expect(duplicate).toBe(first);
    expect(rest).toEqual([svg, `${png("c")}?`, undefined]);
    expect(await fs.readdir(root)).toHaveLength(2);
    expect(await fs.readFile(fileURLToPath(first), "utf8")).toBe("synthetic image a");
    expect(await images.read(second)).toBe(png("b"));
    expect(JSON.parse(await fs.readFile(path.join(folder, "library.before-image-files.json"), "utf8"))).toEqual(library);
    expect(await images.inlineLibrary(migrated)).toEqual(library);
  });

  it("finishes a migration that was interrupted at any point", async () => {
    const library = await save(libraryOf(png("a"), png("b"), png("c")));
    const expected = imagesOf(await images.migrate(library, libraryFile));
    const backup = path.join(folder, "library.before-image-files.json");
    // One image was cut short, one never written, and the library was never saved.
    await fs.writeFile(fileURLToPath(expected[0]), "synth");
    await fs.unlink(fileURLToPath(expected[1]));
    await fs.rename(backup, `${backup}.tmp`);
    await fs.truncate(`${backup}.tmp`, 5);

    const again = await createSoundImages(root).migrate(library, libraryFile);
    expect(imagesOf(again)).toEqual(expected);
    expect(await images.inlineLibrary(again)).toEqual(library);
    expect(JSON.parse(await fs.readFile(backup, "utf8"))).toEqual(library);

    // A later migration, such as after a downgrade, keeps the first backup.
    await save(libraryOf(...expected, png("d")));
    await images.migrate(libraryOf(...expected, png("d")), libraryFile);
    expect(JSON.parse(await fs.readFile(backup, "utf8"))).toEqual(library);
  });

  it("keeps images inline when they can't be stored or time runs out", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const library = await save(libraryOf(png("a"), png("b")));
    expect(await createSoundImages(root, { budgetMs: -1 }).migrate(library, libraryFile)).toEqual(library);
    await fs.writeFile(root, "a file where the folder should be");
    expect(await images.migrate(library, libraryFile)).toEqual(library);
    expect(await images.store(png("a"))).toBe(png("a"));
    // Without a backup nothing moves.
    await fs.rm(root);
    await fs.rm(path.join(folder, "library.before-image-files.json"));
    expect(await images.migrate(library, path.join(folder, "missing.json"))).toBe(library);
    await expect(fs.access(root)).rejects.toThrow();
  });

  it("embeds images for export, leaves out missing ones and reads only its own folder", async () => {
    const stored = await images.store(png("a"));
    const missing = stored.replace(/[0-9a-f]{64}/, "0".repeat(64));
    const outside = path.join(folder, "private.png");
    await fs.writeFile(outside, "private");
    const [embedded, dropped, inline] = await images.inlineAll([{ id: "1", image: stored }, { id: "2", image: missing }, { id: "3", image: png("b") }]);
    expect(embedded.image).toBe(png("a"));
    expect(JSON.parse(JSON.stringify(dropped))).toEqual({ id: "2" });
    expect(inline.image).toBe(png("b"));
    expect(await images.read(pathToFileURL(outside).href)).toBeNull();
    // Imports turn the embedded images back into files.
    expect((await images.storeAll([embedded]))[0].image).toBe(stored);
  });

  it("finds images after the library folder moves", async () => {
    const stored = await images.store(png("a"));
    const moved = path.join(folder, "moved");
    await fs.rename(root, moved);
    const [sound] = await createSoundImages(moved).storeAll([{ image: stored }]);
    expect(fileURLToPath(sound.image)).toBe(path.join(moved, path.basename(stored)));
  });

  it("keeps unused images for a month and restores them if an older library returns", async () => {
    const [kept, unused] = [await images.store(png("a")), await images.store(png("b"))];
    const file = fileURLToPath(unused);
    // An image stored in this session may not be in the library that was read at startup.
    await images.removeUnused(libraryOf(kept));
    expect(await fs.readdir(root)).toHaveLength(2);

    images = createSoundImages(root);
    await images.removeUnused(libraryOf(kept, kept));
    expect((await fs.readdir(root)).sort()).toEqual([path.basename(kept), `${path.basename(unused)}.unused`].sort());

    await images.removeUnused(libraryOf(kept, unused));
    expect(await fs.readFile(file, "utf8")).toBe("synthetic image b");

    await images.removeUnused(libraryOf(kept));
    await images.removeUnused(libraryOf(kept));
    expect(await fs.readdir(root)).toHaveLength(2);
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    await fs.utimes(`${file}.unused`, old, old);
    await images.removeUnused(libraryOf(kept));
    expect(await fs.readdir(root)).toEqual([path.basename(kept)]);
  });
});
