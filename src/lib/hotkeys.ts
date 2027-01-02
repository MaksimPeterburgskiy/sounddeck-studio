// Canonical accelerator format: tokens joined by "+", modifiers first
// (Ctrl, Alt, Shift, Meta) then remaining keys in press order. Unlike Electron
// accelerators, any combination of keys is allowed (e.g. "Num1+Num2" or
// "A+S+D") because matching happens in a low-level keyboard hook, not
// globalShortcut. The same token names are understood by electron/hotkeys.cjs.

import type { AppCapabilities, HotkeyBinding, HotkeyResult, SoundLibrary } from "../types";

export const MODIFIER_TOKENS = ["Ctrl", "Alt", "Shift", "Meta"];

export const GKEY_PATTERN = /^G([1-9]|1[0-9]|20)$/i;

const codeTokens: Record<string, string> = {
  ControlLeft: "Ctrl",
  ControlRight: "Ctrl",
  AltLeft: "Alt",
  AltRight: "Alt",
  ShiftLeft: "Shift",
  ShiftRight: "Shift",
  MetaLeft: "Meta",
  MetaRight: "Meta",
  Space: "Space",
  Enter: "Enter",
  NumpadEnter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  NumpadAdd: "NumAdd",
  NumpadSubtract: "NumSub",
  NumpadMultiply: "NumMult",
  NumpadDivide: "NumDiv",
  NumpadDecimal: "NumDec",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`"
};

// event.code is the physical key, so numpad keys map consistently regardless
// of NumLock state.
export function eventToToken(event: KeyboardEvent): string {
  const code = event.code;
  if (codeTokens[code]) return codeTokens[code];
  let match = /^Key([A-Z])$/.exec(code);
  if (match) return match[1];
  match = /^Digit(\d)$/.exec(code);
  if (match) return match[1];
  match = /^Numpad(\d)$/.exec(code);
  if (match) return `Num${match[1]}`;
  match = /^F(\d{1,2})$/.exec(code);
  if (match && Number(match[1]) >= 1 && Number(match[1]) <= 24) return code;
  return "";
}

export function orderTokens(tokens: string[]): string[] {
  const unique = [...new Set(tokens)];
  const modifiers = MODIFIER_TOKENS.filter((modifier) => unique.includes(modifier));
  return [...modifiers, ...unique.filter((token) => !MODIFIER_TOKENS.includes(token))];
}

const legacyTokens: Record<string, string> = {
  commandorcontrol: "Ctrl",
  cmdorctrl: "Ctrl",
  command: "Ctrl",
  cmd: "Ctrl",
  control: "Ctrl",
  ctrl: "Ctrl",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  meta: "Meta",
  super: "Meta",
  numadd: "NumAdd",
  numsub: "NumSub",
  nummult: "NumMult",
  numdiv: "NumDiv",
  numdec: "NumDec",
  space: "Space",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  plus: "="
};

function normalizeToken(token: string): string {
  const lower = token.toLowerCase();
  if (legacyTokens[lower]) return legacyTokens[lower];
  let match = /^num(?:pad)?(\d)$/.exec(lower);
  if (match) return `Num${match[1]}`;
  match = /^f(\d{1,2})$/.exec(lower);
  if (match && Number(match[1]) >= 1 && Number(match[1]) <= 24) return `F${match[1]}`;
  if (token.length === 1) return token.toUpperCase();
  return token;
}

// Converts both old Electron-style accelerators ("CommandOrControl+Alt+num3")
// and already-canonical values into the canonical form. G-keys pass through.
export function normalizeAccelerator(value: string): string {
  if (!value) return "";
  const trimmed = value.trim();
  if (GKEY_PATTERN.test(trimmed)) return trimmed.toUpperCase();
  const tokens = trimmed.split("+").map((token) => token.trim()).filter(Boolean).map(normalizeToken);
  return orderTokens(tokens).join("+");
}

export function getHotkeyBindings({ settings, boards, activeBoardId }: SoundLibrary, desktopPortal = false): HotkeyBinding[] {
  const bindings: HotkeyBinding[] = [];
  if (settings.toggleHotkeysHotkey) bindings.push({ type: "toggle-hotkeys", accelerator: normalizeAccelerator(settings.toggleHotkeysHotkey) });
  // The toggle stays registered so it can turn hotkeys back on.
  if (!settings.hotkeysEnabled) return bindings;
  if (settings.stopAllHotkey) bindings.push({ type: "stop-all", accelerator: normalizeAccelerator(settings.stopAllHotkey) });
  if (settings.cycleBoardsHotkey) bindings.push({ type: "cycle-board", accelerator: normalizeAccelerator(settings.cycleBoardsHotkey) });
  for (const board of boards) {
    if (board.switchHotkey) bindings.push({ type: "board", boardId: board.id, accelerator: normalizeAccelerator(board.switchHotkey) });
  }
  const active = boards.find((board) => board.id === activeBoardId) || boards[0];
  for (const sound of active?.sounds || []) {
    if (sound.hotkey) bindings.push({ type: "sound", boardId: active.id, soundId: sound.id, accelerator: normalizeAccelerator(sound.hotkey) });
  }
  // KDE removes saved assignments omitted from a new BindShortcuts request.
  // Reserve each key once, while keeping the active board first for dispatch.
  if (desktopPortal) {
    const seen = new Set(bindings.map((item) => item.accelerator));
    for (const board of boards) {
      if (board === active) continue;
      for (const sound of board.sounds) {
        const accelerator = normalizeAccelerator(sound.hotkey);
        if (!accelerator || seen.has(accelerator) || GKEY_PATTERN.test(accelerator)) continue;
        seen.add(accelerator);
        bindings.push({ type: "sound", boardId: board.id, soundId: sound.id, accelerator, inactive: true });
      }
    }
  }
  return bindings;
}

// Order matters: the first occurrence of a duplicate accelerator wins.
export function sameHotkeyBindings(a: HotkeyBinding[], b: HotkeyBinding[]) {
  return a.length === b.length && a.every((binding, i) =>
    binding.type === b[i].type && binding.accelerator === b[i].accelerator &&
    binding.inactive === b[i].inactive && binding.boardId === b[i].boardId && binding.soundId === b[i].soundId
  );
}

export function shouldRetryHotkeys(results: HotkeyResult[], capabilities?: AppCapabilities["hotkeys"]) {
  // A failed hook can still register single keys through the tap-only fallback.
  // Retry those too so granting permission restores key releases for held sounds.
  const hookFailed = capabilities?.advancedHookAvailable && !!capabilities.lastFailureReason;
  return results.some(({ accelerator, ok, reason }) =>
    reason === "global-shortcut-registration-failed" ||
    reason === "macos-input-monitoring-permission" ||
    reason === "hotkey-engine-start-failed" ||
    (hookFailed && !GKEY_PATTERN.test(accelerator) && (ok || reason === "global-shortcut-unavailable"))
  );
}

export function hotkeyFallsBackToTap(value: string, results: HotkeyResult[], capabilities?: AppCapabilities["hotkeys"]): boolean {
  const accelerator = normalizeAccelerator(value);
  if (!accelerator || GKEY_PATTERN.test(accelerator)) return false;
  if (capabilities?.globalShortcutFallbackAvailable && (!capabilities.advancedHookAvailable || capabilities.lastFailureReason)) return true;
  const tokens = accelerator.split("+");
  return results.some((result) => {
    if (!result.ok || result.desktopTrigger || capabilities?.desktopPortal) return false;
    const other = normalizeAccelerator(result.accelerator).split("+");
    return other.length > tokens.length && tokens.every((token) => other.includes(token));
  });
}

const displayNames: Record<string, string> = {
  NumAdd: "Num+",
  NumSub: "Num-",
  NumMult: "Num*",
  NumDiv: "Num/",
  NumDec: "Num."
};

export function formatAccelerator(accelerator: string) {
  if (!accelerator) return "";
  return normalizeAccelerator(accelerator)
    .split("+")
    .map((token) => displayNames[token] || token)
    .join("+");
}

// Only one hotkey capture may run at a time; claiming the slot cancels
// whichever capture currently holds it.
let activeCaptureCancel: (() => void) | null = null;

// Releasing reports whether the slot was still owned, so a capture whose slot
// was claimed by a newer capture knows not to undo the newer capture's state.
export function claimCaptureSlot(cancel: () => void): () => boolean {
  if (activeCaptureCancel && activeCaptureCancel !== cancel) activeCaptureCancel();
  activeCaptureCancel = cancel;
  return () => {
    if (activeCaptureCancel !== cancel) return false;
    activeCaptureCancel = null;
    return true;
  };
}
