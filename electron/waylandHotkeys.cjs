const { isSameHotkeyTarget } = require("./hotkeys.cjs");
const { openPortal } = require("./shortcutPortal.cjs");

const modifiers = new Map([["Ctrl", "CTRL"], ["Shift", "SHIFT"], ["Alt", "ALT"], ["Meta", "LOGO"]]);
const keysyms = new Map(Object.entries({
  Space: "space", Enter: "Return", Backspace: "BackSpace", PageUp: "Page_Up", PageDown: "Page_Down",
  NumAdd: "KP_Add", NumSub: "KP_Subtract", NumMult: "KP_Multiply", NumDiv: "KP_Divide", NumDec: "KP_Decimal",
  ",": "comma", ".": "period", "/": "slash", ";": "semicolon", "'": "apostrophe", "[": "bracketleft",
  "]": "bracketright", "\\": "backslash", "-": "minus", "=": "equal", "`": "grave"
}));

function portalTrigger(accelerator) {
  const tokens = accelerator.split("+");
  const keys = tokens.filter((token) => !modifiers.has(token));
  if (keys.length !== 1) return "";
  const key = keys[0];
  let symbol = keysyms.get(key);
  if (/^[A-Z0-9]$/.test(key)) symbol = key.toLowerCase();
  if (/^Num[0-9]$/.test(key)) symbol = "KP_" + key.at(-1);
  if (/^(F([1-9]|1\d|2[0-4])|Tab|Delete|Insert|Home|End|Up|Down|Left|Right)$/.test(key)) symbol = key;
  if (!symbol) return "";
  return [...modifiers.keys()].filter((token) => tokens.includes(token)).map((token) => modifiers.get(token)).concat(symbol).join("+");
}

const labels = { sound: "Play sound", board: "Switch board", "stop-all": "Stop all sounds",
  "cycle-board": "Next board", "toggle-hotkeys": "Toggle hotkeys" };

function shortcutSet(bindings) {
  const entries = new Map();
  const results = bindings.map((binding) => {
    const trigger = portalTrigger(binding.accelerator);
    const id = trigger.replaceAll("+", "-");
    const reason = !trigger ? "portal-unsupported" : entries.has(id) ? "duplicate" : "portal-pending";
    const result = { ...binding, ok: false, reason };
    if (reason === "portal-pending") {
      entries.set(id, { id, trigger, binding, result, description: `${labels[binding.type]} (${binding.accelerator})` });
    }
    return result;
  });
  return { entries, results, bindings };
}

function createWaylandHotkeys({ onTrigger, onRelease, onResults, onCapture, connect = openPortal }) {
  let current;
  let suspended = false;
  let retry;
  const held = new Map();

  function release(id, keyUp = false) {
    const press = held.get(id);
    held.delete(id);
    if (!press) return;
    // Turning off hotkeys replaces the whole session. Wait for key-up so
    // auto-repeat cannot immediately turn them back on in the new session.
    if (press.binding.type === "toggle-hotkeys") {
      if (keyUp) onTrigger(press.binding);
    } else {
      onRelease(press.binding, press);
    }
  }

  function suppress(id) {
    release(id);
    held.set(id, null);
  }

  function stop() {
    clearTimeout(retry);
    const previous = current;
    current = null;
    previous?.portal?.close();
    for (const id of held.keys()) release(id);
  }

  function update(session, shortcuts, failure = "") {
    const assigned = new Map(shortcuts);
    session.assigned = assigned;
    for (const { id, result } of session.entries.values()) {
      const actual = assigned.get(id)?.trigger_description?.trim();
      if (!assigned.has(id) || result.desktopTrigger !== actual) release(id);
      result.ok = Boolean(actual);
      result.desktopTrigger = actual;
      result.reason = actual ? "" : failure || "portal-unassigned";
    }
    onResults(session.results);
  }

  function key(session, id, down) {
    if (current !== session || !session.assigned?.has(id)) return;
    const entry = session.entries.get(id);
    if (!entry) return;
    if (!down) return release(id, true);
    // GNOME may repeat Activated while a key is held.
    if (held.has(id)) return;
    const { binding, result } = entry;
    // Some desktops (e.g. Hyprland) do not expose a trigger description.
    // Their first activation proves the shortcut is usable.
    if (!result.ok) {
      result.ok = true;
      result.reason = "";
      onResults(session.results);
    }
    const press = suspended || binding.inactive ? null : { binding };
    held.set(id, press);
    if (suspended) onCapture?.(binding.accelerator);
    if (press && binding.type !== "toggle-hotkeys") onTrigger(binding, press);
  }

  function register(bindings, attempt = 0) {
    const next = shortcutSet(bindings);
    // Reroute existing keys on board changes without a permission dialog
    // or a gap in which a release could be lost.
    if (current?.assigned && next.entries.size === current.entries.size &&
        [...next.entries.keys()].every((id) => current.entries.has(id))) {
      for (const [id, { binding, result }] of next.entries) {
        const old = current.entries.get(id);
        if (held.has(id) && (!isSameHotkeyTarget(old.binding, binding) || old.binding.inactive !== binding.inactive)) {
          suppress(id);
        }
        Object.assign(result, { ok: old.result.ok, reason: old.result.reason, desktopTrigger: old.result.desktopTrigger });
      }
      Object.assign(current, next);
      return next.results;
    }

    stop();
    if (!next.entries.size) return next.results;
    const session = next;
    current = session;
    function fail(reason) {
      if (current !== session) return;
      const retryIndex = session.assigned ? 0 : attempt;
      stop();
      update(session, [], reason);
      const delay = [1000, 3000, 10000][retryIndex];
      if (delay && reason === "portal-unavailable") {
        retry = setTimeout(() => register(session.bindings, retryIndex + 1), delay);
      }
    }

    try {
      session.portal = connect({
        onLoss: () => fail("portal-unavailable"),
        onClosed: () => fail("portal-denied"),
        onChange(shortcuts) {
          if (current === session && session.assigned) update(session, shortcuts);
        },
        onKey: (id, down) => key(session, id, down)
      });
      session.portal.bind([...session.entries.values()]).then((shortcuts) => {
        if (current === session) update(session, shortcuts);
      }).catch((error) => fail(error.cause === "portal-denied" ? "portal-denied" : "portal-unavailable"));
    } catch {
      fail("portal-unavailable");
    }
    return session.results;
  }

  return {
    register, stop,
    setSuspended(value) {
      suspended = value;
      if (value) for (const id of [...held.keys()]) suppress(id);
    },
    getStatus: () => ({ desktopPortal: true, advancedHookAvailable: false, globalShortcutFallbackAvailable: false })
  };
}

module.exports = { createWaylandHotkeys, portalTrigger };
