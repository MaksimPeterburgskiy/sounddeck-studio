import type { SoundLibrary } from "../types";

interface MediaStore {
  /** Rejects unless the current library is on disk. */
  save: () => Promise<void>;
  getLibrary: () => SoundLibrary | null;
  deleteMedia: (mediaPath: string) => Promise<unknown>;
}

/**
 * Delete files that sounds stopped using. They go only once the library on disk doesn't point to them
 * either, so a crash or a failed save never leaves a sound without its audio.
 */
export async function deleteUnusedMedia(mediaPaths: string[], { save, getLibrary, deleteMedia }: MediaStore) {
  if (!mediaPaths.length) return;
  const snapshot = getLibrary();
  await save();
  const live = getLibrary();
  if (!snapshot || !live) return;

  // A later edit can remove the last reference in memory but fail to reach disk.
  // Also keep files newly referenced while this save was in flight.
  const unused = new Set(mediaPaths);
  function keepReferenced(library: SoundLibrary) {
    for (const board of library.boards) {
      for (const sound of board.sounds) unused.delete(sound.mediaPath);
    }
  }
  keepReferenced(snapshot);
  if (live !== snapshot) keepReferenced(live);
  // A file that can't be deleted only takes up space.
  await Promise.allSettled(Array.from(unused, (mediaPath) => deleteMedia(mediaPath)));
}

/** Move a sound to a new file and delete the one it replaces. */
export async function replaceMedia(originalPath: string, { update, ...store }: MediaStore & { update: () => void }) {
  update();
  await deleteUnusedMedia([originalPath], store);
}
