import { CONTROL_MAX_TITLE_LENGTH, type ControlLibrary } from "../../src/lib/controlProtocol";

export type SoundBinding = { soundId?: string; boardId?: string; title?: string };
export type LibrarySound = ControlLibrary["boards"][number]["sounds"][number];
type Match = { sound: LibrarySound; boardId: string };

// Welcome and library.changed replace the boards array. Playback and active
// board changes reuse it, so all visible keys can share one index per snapshot.
const indexes = new WeakMap<ControlLibrary["boards"], Map<string, Match>>();

function soundsById(boards: ControlLibrary["boards"]): Map<string, Match> {
  let index = indexes.get(boards);
  if (!index) {
    index = new Map<string, Match>();
    for (const board of boards) {
      for (const sound of board.sounds) {
        // The server uses the first match in board order.
        if (!index.has(sound.id)) index.set(sound.id, { sound, boardId: board.id });
      }
    }
    indexes.set(boards, index);
  }
  return index;
}

/** Match the server's sound.play lookup, including re-imported sound fallback. */
function resolveMatch(library: ControlLibrary, binding: SoundBinding): Match | undefined {
  const byId = binding.soundId === undefined ? undefined : soundsById(library.boards).get(binding.soundId);
  if (byId) return byId;
  if (library.incomplete || !binding.boardId || !binding.title) return undefined;
  // Older bindings can contain the full title from before summaries were bounded.
  const sounds = library.boards.find((board) => board.id === binding.boardId)?.sounds ?? [];
  let title = binding.title;
  let matches = sounds.filter((sound) => sound.title === title);
  if (!matches.length && title.length > CONTROL_MAX_TITLE_LENGTH) {
    title = title.slice(0, CONTROL_MAX_TITLE_LENGTH);
    matches = sounds.filter((sound) => sound.title === title);
  }
  if (!matches.length || (title.length === CONTROL_MAX_TITLE_LENGTH && matches.length > 1)) return undefined;
  return { sound: matches[0], boardId: binding.boardId };
}

export function resolveSound(library: ControlLibrary, binding: SoundBinding): LibrarySound | undefined {
  return resolveMatch(library, binding)?.sound;
}

/** Keep import fallback metadata current while the stable id still resolves. */
export function currentSoundBinding<T extends SoundBinding>(library: ControlLibrary, binding: T): T {
  const match = resolveMatch(library, binding);
  if (!match) return binding;
  const { sound, boardId } = match;
  return binding.soundId === sound.id && binding.boardId === boardId && binding.title === sound.title
    ? binding : { ...binding, soundId: sound.id, boardId, title: sound.title };
}
