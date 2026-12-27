import { describe, expect, it, vi } from "vitest";
import type { SoundLibrary, SoundSlot } from "../types";
import { replaceMedia } from "./replaceMedia";
import { deferred, makeAudioSettings } from "./testing/webAudioFakes";

const libraryWith = (...mediaPaths: string[]): SoundLibrary => ({
  version: 1,
  activeBoardId: "board",
  boards: [{ id: "board", name: "Board", color: "", icon: "", createdAt: "", updatedAt: "", sounds: mediaPaths.map((mediaPath, index) => ({ id: `sound-${index}`, mediaPath }) as SoundSlot) }],
  settings: makeAudioSettings()
});
const mediaPaths = (library: SoundLibrary) => library.boards.flatMap((board) => board.sounds.map((sound) => sound.mediaPath));

/** An app whose first sound uses original.mp3, just after cut.mp3 was written. */
function setup(...others: string[]) {
  let library = libraryWith("original.mp3", ...others);
  const files = new Set([...mediaPaths(library), "cut.mp3"]);
  let saved = library;
  const write = vi.fn(async (snapshot: SoundLibrary) => { saved = snapshot; });
  const deleteMedia = vi.fn(async (mediaPath: string) => { files.delete(mediaPath); });
  return {
    files, write, deleteMedia,
    edit: (next: SoundLibrary) => { library = next; },
    /** Sounds that would have lost their audio if the app had stopped now. */
    missing: () => mediaPaths(saved).filter((mediaPath) => !files.has(mediaPath)),
    savedPaths: () => mediaPaths(saved),
    replace: (index = 0, cut = "cut.mp3") => replaceMedia("original.mp3", {
      update: () => {
        const paths = mediaPaths(library);
        paths[index] = cut;
        library = libraryWith(...paths);
      },
      save: () => write(library),
      getLibrary: () => library,
      deleteMedia
    })
  };
}

describe("replacing a sound's file", () => {
  it("keeps the original until the library on disk points to the new file", async () => {
    const app = setup();
    const disk = deferred<void>();
    const write = app.write.getMockImplementation()!;
    app.write.mockImplementation(async (snapshot) => { await disk.promise; return write(snapshot); });
    const replacing = app.replace();
    await new Promise((resolve) => setTimeout(resolve));
    expect(app.write).toHaveBeenCalledOnce();
    expect(app.files).toContain("original.mp3");
    expect(app.missing()).toEqual([]);

    disk.resolve();
    await replacing;
    expect(app.savedPaths()).toEqual(["cut.mp3"]);
    expect([...app.files]).toEqual(["cut.mp3"]);
  });

  it("keeps both files when the save fails", async () => {
    const app = setup();
    app.write.mockRejectedValueOnce(new Error("disk full"));
    await expect(app.replace()).rejects.toThrow("disk full");
    expect(app.savedPaths()).toEqual(["original.mp3"]);
    expect([...app.files]).toEqual(["original.mp3", "cut.mp3"]);
  });

  it("keeps an original that another sound uses", async () => {
    const app = setup("original.mp3");
    await app.replace();
    expect(app.files).toContain("original.mp3");
    expect(app.missing()).toEqual([]);
  });

  it("keeps a shared original when the second of two overlapping cuts fails to save", async () => {
    const app = setup("original.mp3");
    const disk = deferred<void>();
    const write = app.write.getMockImplementation()!;
    app.write.mockImplementationOnce(async (snapshot) => { await disk.promise; return write(snapshot); });
    const first = app.replace();
    app.files.add("second.mp3");
    const pending = deferred<void>();
    app.write.mockReturnValueOnce(pending.promise);
    const second = app.replace(1, "second.mp3");

    disk.resolve();
    await first;
    expect(app.files).toContain("original.mp3");
    pending.reject(new Error("disk full"));
    await expect(second).rejects.toThrow("disk full");
    expect(app.savedPaths()).toEqual(["cut.mp3", "original.mp3"]);
    expect(app.missing()).toEqual([]);
  });

  it("keeps an original that a sound added during the save uses", async () => {
    const app = setup();
    const write = app.write.getMockImplementation()!;
    app.write.mockImplementation(async (snapshot) => {
      app.edit(libraryWith("cut.mp3", "original.mp3"));
      return write(snapshot);
    });
    await app.replace();
    expect(app.files).toContain("original.mp3");
  });

  it("succeeds when the original can't be deleted", async () => {
    const app = setup();
    app.deleteMedia.mockRejectedValueOnce(new Error("file in use"));
    await app.replace();
    expect(app.savedPaths()).toEqual(["cut.mp3"]);
    expect(app.missing()).toEqual([]);
  });
});
