import type { SoundLibrary } from "../types";

/**
 * Move a sound to a new file and delete the one it replaces. The original goes only once the library
 * on disk points to the new file, so a crash or a failed save never leaves a sound without its audio.
 */
export async function replaceMedia(originalPath: string, { update, save, getLibrary, deleteMedia }: {
  update: () => void;
  /** Rejects unless the updated library is on disk. */
  save: () => Promise<void>;
  getLibrary: () => SoundLibrary | null;
  deleteMedia: (mediaPath: string) => Promise<unknown>;
}) {
  update();
  const snapshot = getLibrary();
  await save();
  // A later edit may remove the last reference in memory but fail to reach disk.
  // Also keep files newly referenced while this save was in flight.
  const live = getLibrary();
  const usesOriginal = (library: SoundLibrary) =>
    library.boards.some((board) => board.sounds.some((sound) => sound.mediaPath === originalPath));
  if (!snapshot || !live || usesOriginal(snapshot) || (live !== snapshot && usesOriginal(live))) return;
  // A file that can't be deleted only takes up space.
  await deleteMedia(originalPath).catch(() => undefined);
}
