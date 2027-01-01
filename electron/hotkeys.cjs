// Global hotkey engine built on a low-level keyboard hook (uiohook-napi)
// instead of Electron's globalShortcut. This supports arbitrary key
// combinations (several non-modifier keys at once, e.g. "Num1+Num2") and is
// not affected by NumLock state or shortcut registration conflicts.
//
// Token names mirror src/lib/hotkeys.ts: Ctrl, Alt, Shift, Meta, A-Z, 0-9,
// F1-F24, Num0-Num9, NumAdd/NumSub/NumMult/NumDiv/NumDec, Space, Enter, Tab,
// Backspace, Delete, Insert, Home, End, PageUp, PageDown, Up, Down, Left,
// Right and punctuation characters.

let globalShortcut = null;
try {
  ({ globalShortcut } = require("electron"));
} catch {
  globalShortcut = null;
}

function macOSPermissionReason(platform) {
  return platform === "darwin" ? "macos-input-monitoring-permission" : "hotkey-engine-start-failed";
}

function isSameHotkeyTarget(left, right) {
  return Boolean(left && right && left.type === right.type && left.soundId === right.soundId && left.boardId === right.boardId);
}

function electronAcceleratorFromTokens(tokens, platform) {
  const modifiers = [];
  const keys = [];
  for (const token of [...new Set(tokens)]) {
    if (token === "Ctrl") modifiers.push("Control");
    else if (token === "Alt") modifiers.push("Alt");
    else if (token === "Shift") modifiers.push("Shift");
    else if (token === "Meta") modifiers.push(platform === "darwin" ? "Command" : "Super");
    else keys.push(token);
  }
  if (keys.length !== 1) return "";
  const key = keys[0];
  const mappedKey = {
    Space: "Space",
    Enter: "Enter",
    Tab: "Tab",
    Backspace: "Backspace",
    Delete: "Delete",
    Insert: "Insert",
    Home: "Home",
    End: "End",
    PageUp: "PageUp",
    PageDown: "PageDown",
    Up: "Up",
    Down: "Down",
    Left: "Left",
    Right: "Right",
    NumAdd: "numadd",
    NumSub: "numsub",
    NumMult: "nummult",
    NumDiv: "numdiv",
    NumDec: "numdec"
  }[key] || (/^Num[0-9]$/.test(key) ? `num${key.slice(3)}` : key);
  return [...modifiers, mappedKey].join("+");
}

function createGlobalShortcutFallback(onTrigger, shortcuts, platform) {
  let registered = [];
  let suspended = false;

  function unregisterAll() {
    if (!shortcuts) return;
    for (const accelerator of registered) shortcuts.unregister(accelerator);
    registered = [];
  }

  function register(validResults) {
    unregisterAll();
    if (!shortcuts) {
      return validResults.map((result) => ({ ...result, ok: false, reason: "global-shortcut-unavailable" }));
    }
    const accelerators = new Set();
    return validResults.map((result) => {
      const tokens = String(result.accelerator || "").split("+").map((token) => token.trim()).filter(Boolean);
      const accelerator = electronAcceleratorFromTokens(tokens, platform);
      if (!accelerator) return { ...result, ok: false, reason: "advanced-hook-required-on-this-platform" };
      if (accelerators.has(accelerator)) return { ...result, ok: false, reason: "duplicate" };
      accelerators.add(accelerator);
      const ok = shortcuts.register(accelerator, () => {
        if (!suspended) onTrigger(result);
      });
      if (!ok) return { ...result, ok: false, reason: "global-shortcut-registration-failed" };
      registered.push(accelerator);
      return { ...result, ok: true, reason: "" };
    });
  }

  return {
    register,
    unregisterAll,
    setSuspended: (value) => {
      suspended = Boolean(value);
    },
    isAvailable: () => Boolean(shortcuts)
  };
}

function buildKeycodeMap(keys) {
  const map = new Map();
  const assign = (name, token) => {
    const code = keys[name];
    if (code !== undefined) map.set(code, token);
  };
  for (let i = 0; i < 26; i++) {
    const letter = String.fromCharCode(65 + i);
    assign(letter, letter);
  }
  for (let digit = 0; digit <= 9; digit++) {
    assign(String(digit), String(digit));
    assign(`Numpad${digit}`, `Num${digit}`);
  }
  for (let n = 1; n <= 24; n++) assign(`F${n}`, `F${n}`);
  assign("NumpadAdd", "NumAdd");
  assign("NumpadSubtract", "NumSub");
  assign("NumpadMultiply", "NumMult");
  assign("NumpadDivide", "NumDiv");
  assign("NumpadDecimal", "NumDec");
  assign("Ctrl", "Ctrl");
  assign("CtrlRight", "Ctrl");
  assign("Alt", "Alt");
  assign("AltRight", "Alt");
  assign("Shift", "Shift");
  assign("ShiftRight", "Shift");
  assign("Meta", "Meta");
  assign("MetaRight", "Meta");
  assign("Space", "Space");
  assign("Enter", "Enter");
  assign("Tab", "Tab");
  assign("Backspace", "Backspace");
  assign("Delete", "Delete");
  assign("Insert", "Insert");
  assign("Home", "Home");
  assign("End", "End");
  assign("PageUp", "PageUp");
  assign("PageDown", "PageDown");
  assign("ArrowUp", "Up");
  assign("ArrowDown", "Down");
  assign("ArrowLeft", "Left");
  assign("ArrowRight", "Right");
  assign("Comma", ",");
  assign("Period", ".");
  assign("Slash", "/");
  assign("Semicolon", ";");
  assign("Quote", "'");
  assign("BracketLeft", "[");
  assign("BracketRight", "]");
  assign("Backslash", "\\");
  assign("Minus", "-");
  assign("Equal", "=");
  assign("Backquote", "`");
  // With NumLock off, the hook reports numpad keys as separate
  // navigation-style codes. Map those back to the physical key so numpad
  // bindings work in either NumLock state.
  assign("NumpadArrowUp", "Num8");
  assign("NumpadArrowDown", "Num2");
  assign("NumpadArrowLeft", "Num4");
  assign("NumpadArrowRight", "Num6");
  assign("NumpadHome", "Num7");
  assign("NumpadEnd", "Num1");
  assign("NumpadPageUp", "Num9");
  assign("NumpadPageDown", "Num3");
  assign("NumpadInsert", "Num0");
  assign("NumpadDelete", "NumDec");
  map.set(0xee4c, "Num5"); // VC_KP_CLEAR: numpad 5 with NumLock off
  assign("NumpadEnter", "Enter");
  return map;
}

// Dependencies default to the real modules; tests inject fakes (the native
// uiohook cannot run inside a test worker, and `platform` selects the
// failure-reason and accelerator-mapping branches).
function createHotkeyEngine({
  onTrigger,
  onRelease = () => {},
  hook,
  keys,
  shortcuts = globalShortcut,
  engineLoadError = "",
  platform = process.platform
}) {
  // On Linux the addon opens X11 even before start(). A supplied hook
  // (including explicit null for tap-only fallback) must never load it.
  if (hook === undefined && (process.platform !== "linux" || process.env.DISPLAY)) {
    try {
      ({ uIOhook: hook, UiohookKey: keys } = require("uiohook-napi"));
    } catch (error) {
      engineLoadError = error?.message || String(error);
      console.error("uiohook-napi unavailable, global hotkeys disabled:", error);
    }
  }
  const fallback = createGlobalShortcutFallback(onTrigger, shortcuts, platform);

  if (!hook) {
    return {
      register: (bindings) => {
        const seen = new Set();
        const results = bindings.map((binding) => {
          const accelerator = String(binding.accelerator || "").trim();
          if (!accelerator) return { ...binding, ok: false, reason: "invalid-accelerator" };
          if (seen.has(accelerator)) return { ...binding, ok: false, reason: "duplicate" };
          seen.add(accelerator);
          return { ...binding, ok: true, reason: "" };
        });
        const valid = results.filter((result) => result.ok);
        const fallbackResults = fallback.register(valid);
        const byAccelerator = new Map(fallbackResults.map((result) => [result.accelerator, result]));
        return results.map((result) => result.ok ? byAccelerator.get(result.accelerator) || result : result);
      },
      setSuspended: (value) => fallback.setSuspended(value),
      stop: () => fallback.unregisterAll(),
      getStatus: () => ({
        advancedHookAvailable: false,
        globalShortcutFallbackAvailable: fallback.isAvailable(),
        started: false,
        lastFailureReason: engineLoadError ? "hotkey-engine-unavailable" : ""
      })
    };
  }

  const keycodeToToken = buildKeycodeMap(keys);
  if (platform === "win32") keycodeToToken.set(0xe04c, "Num5"); // VK_CLEAR with NumLock off
  const validTokens = new Set(keycodeToToken.values());
  let bindings = new Map(); // signature -> { binding, tokens, hasSuperset }
  // Windows can change a numpad key's code between down and up when Shift
  // or NumLock changes. Keep distinct physical codes for left/right modifiers.
  const physicalKey = (code, token) => token?.startsWith("Num") ? token : code;
  const pressed = new Map(); // physical key -> token
  const modifiers = ["Ctrl", "Alt", "Shift", "Meta"];
  const candidates = new Map(); // newly pressed token -> longest bindings first
  const pending = new Map(); // signature -> deferred chord
  const activePresses = new Map(); // press token -> { binding, physicalKeys }
  let started = false;
  let suspended = false;
  let lastFailureReason = "";

  const signatureOf = (tokens) => [...new Set(tokens)].sort().join("+");

  function releasePresses(key) {
    for (const [pressToken, press] of activePresses) {
      if (key !== undefined && !press.physicalKeys.has(key)) continue;
      activePresses.delete(pressToken);
      onRelease(press.binding, pressToken);
    }
  }

  hook.on("keydown", (event) => {
    const token = keycodeToToken.get(event.keycode);
    if (!token) return;
    const key = physicalKey(event.keycode, token);
    if (pressed.has(key)) return; // key repeat while held
    pressed.set(key, token);
    if (suspended || !bindings.size) return;
    const choices = candidates.get(token);
    if (!choices) return;
    const held = new Set(pressed.values());
    // Ignore unrelated ordinary keys, but never turn Ctrl+P into plain P.
    const entry = choices.find(({ tokens }) =>
      tokens.every((key) => held.has(key)) &&
      modifiers.every((key) => !held.has(key) || tokens.includes(key))
    );
    if (!entry) return;

    // Only completing a longer chord consumes its deferred shorter matches.
    for (const [signature, shorter] of pending) {
      if (shorter.tokens.every((key) => entry.tokens.includes(key))) pending.delete(signature);
    }
    if (entry.hasSuperset) {
      pending.set(entry.signature, entry);
      return;
    }
    const pressToken = {};
    const physicalKeys = new Set();
    for (const [id, heldToken] of pressed) {
      if (entry.tokens.includes(heldToken)) physicalKeys.add(id);
    }
    activePresses.set(pressToken, { binding: entry.binding, signature: entry.signature, physicalKeys });
    onTrigger(entry.binding, pressToken);
  });

  hook.on("keyup", (event) => {
    const token = keycodeToToken.get(event.keycode);
    const key = physicalKey(event.keycode, token);
    releasePresses(key);
    if (!pressed.delete(key)) return;
    for (const [signature, entry] of pending) {
      if (!entry.tokens.includes(token)) continue;
      pending.delete(signature);
      onTrigger(entry.binding);
    }
  });

  function ensureStarted() {
    if (started) return true;
    try {
      hook.start();
      started = true;
      lastFailureReason = "";
      return true;
    } catch (error) {
      console.error("Failed to start keyboard hook:", error);
      lastFailureReason = macOSPermissionReason(platform);
      return false;
    }
  }

  return {
    register(list) {
      fallback.unregisterAll();
      bindings = new Map();
      const results = [];
      for (const binding of list) {
        const tokens = String(binding.accelerator || "").split("+").map((token) => token.trim()).filter(Boolean);
        if (!tokens.length || tokens.some((token) => !validTokens.has(token))) {
          results.push({ ...binding, ok: false, reason: "invalid-accelerator" });
          continue;
        }
        const signature = signatureOf(tokens);
        if (bindings.has(signature)) {
          results.push({ ...binding, ok: false, reason: "duplicate" });
          continue;
        }
        bindings.set(signature, { binding, signature, tokens: [...new Set(tokens)], hasSuperset: false });
        results.push({ ...binding, ok: true, reason: "" });
      }
      candidates.clear();
      const entries = [...bindings.values()].sort((a, b) => b.tokens.length - a.tokens.length);
      for (const entry of entries) {
        for (const token of entry.tokens) {
          if (!candidates.has(token)) candidates.set(token, []);
          candidates.get(token).push(entry);
        }
        entry.hasSuperset = entries.some(
          (other) => other.tokens.length > entry.tokens.length && entry.tokens.every((token) => other.tokens.includes(token))
        );
      }
      for (const [pressToken, press] of activePresses) {
        if (isSameHotkeyTarget(press.binding, bindings.get(press.signature)?.binding)) continue;
        activePresses.delete(pressToken);
        onRelease(press.binding, pressToken);
      }
      for (const [signature, entry] of pending) {
        if (!isSameHotkeyTarget(entry.binding, bindings.get(signature)?.binding)) pending.delete(signature);
      }
      if (bindings.size && !ensureStarted()) {
        const fallbackResults = fallback.register(results.filter((result) => result.ok));
        const byAccelerator = new Map(fallbackResults.map((result) => [result.accelerator, result]));
        bindings = new Map();
        return results.map((result) => {
          if (!result.ok) return result;
          const fallbackResult = byAccelerator.get(result.accelerator);
          if (!fallbackResult) return { ...result, ok: false, reason: lastFailureReason || "hotkey-engine-start-failed" };
          if (
            !fallbackResult.ok &&
            fallbackResult.reason === "advanced-hook-required-on-this-platform" &&
            lastFailureReason
          ) {
            return { ...fallbackResult, reason: lastFailureReason };
          }
          return fallbackResult;
        });
      }
      return results;
    },
    // Pause triggering while the renderer is capturing a new bind so existing
    // hotkeys don't fire mid-capture.
    setSuspended(value) {
      suspended = Boolean(value);
      fallback.setSuspended(suspended);
      if (suspended) {
        pending.clear();
        releasePresses();
      }
    },
    stop() {
      releasePresses();
      pressed.clear();
      pending.clear();
      fallback.unregisterAll();
      if (!started) return;
      started = false;
      try {
        hook.stop();
      } catch (error) {
        console.error("Failed to stop keyboard hook:", error);
      }
    },
    getStatus() {
      return {
        advancedHookAvailable: true,
        globalShortcutFallbackAvailable: fallback.isAvailable(),
        started,
        lastFailureReason
      };
    }
  };
}

module.exports = { createHotkeyEngine, isSameHotkeyTarget };
