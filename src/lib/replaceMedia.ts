import type { SoundLibrary } from "../types";

interface MediaStore {
  /** Rejects unless the current library is on disk. */
  save: () => Promise<unknown>;
  getLibrary: () => SoundLibrary | null;
  deleteMedia: (mediaPath: string) => Promise<unknown>;
}

/**
 * Delete files that sounds stopped using. They go only once the library on disk doesn't point to them
 * either, so a crash or a failed save never leaves a sound without its audio.
 */
export async function deleteUnusedMedia(mediaPaths: string[], { save, getLibrary, deleteMedia }: MediaStore) {
  if (!mediaPaths.length) return;
  await save();
  const library = getLibrary();
  if (!library) return;
  // Other sounds can share a file, including ones added during the save.
  const inUse = new Set(library.boards.flatMap((board) => board.sounds.map((sound) => sound.mediaPath)));
  const unused = [...new Set(mediaPaths)].filter((mediaPath) => !inUse.has(mediaPath));
  // A file that can't be deleted only takes up space.
  await Promise.allSettled(unused.map((mediaPath) => deleteMedia(mediaPath)));
}

/** Move a sound to a new file and delete the one it replaces. */
export async function replaceMedia(originalPath: string, { update, ...store }: MediaStore & { update: () => void }) {
  update();
  await deleteUnusedMedia([originalPath], store);
}
