import type { SoundLibrary } from "../types";

/**
 * Move a sound to a new file and delete the one it replaces. The original goes only once the library
 * on disk points to the new file, so a crash or a failed save never leaves a sound without its audio.
 */
export async function replaceMedia(originalPath: string, { update, save, getLibrary, deleteMedia }: {
  update: () => void;
  /** Rejects unless the updated library is on disk. */
  save: () => Promise<unknown>;
  getLibrary: () => SoundLibrary | null;
  deleteMedia: (mediaPath: string) => Promise<unknown>;
}) {
  update();
  await save();
  // Other sounds can share the file, including ones added during the save.
  const inUse = getLibrary()?.boards.some((board) => board.sounds.some((sound) => sound.mediaPath === originalPath)) ?? true;
  // A file that can't be deleted only takes up space.
  if (!inUse) await deleteMedia(originalPath).catch(() => undefined);
}
