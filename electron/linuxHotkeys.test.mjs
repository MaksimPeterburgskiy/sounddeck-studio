import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const portalModule = require("./shortcutPortal.cjs");
const linux = require("./linuxHotkeys.cjs");
const wayland = require("./waylandHotkeys.cjs");

const sound = { type: "sound", accelerator: "F8", soundId: "hold" };
const assigned = [["F8", { trigger_description: "Super+F8" }]];
const callbacks = () => ({ onTrigger: vi.fn(), onRelease: vi.fn(), onResults: vi.fn(), onCapture: vi.fn() });

function setup(env = { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":1" }) {
  const events = callbacks();
  const sessions = [];
  const connect = (listeners) => {
    const { promise, resolve, reject } = Promise.withResolvers();
    const session = { ...listeners, bind: vi.fn(() => promise), close: vi.fn(), resolve, reject };
    sessions.push(session);
    return session;
  };
  const fork = vi.fn();
  const engine = linux.createLinuxHotkeys({ ...events, connect }, env, fork);
  return { ...events, engine, sessions, fork };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("Wayland shortcuts", () => {
  it("converts canonical keys to XKB triggers and rejects unsupported chords", () => {
    expect(["Ctrl+Alt+Space", "Shift+Num3", "Meta+PageUp", "Ctrl+;", "F24", "A+B", "Ctrl", "unknown"]
      .map(wayland.portalTrigger)).toEqual(["CTRL+ALT+space", "SHIFT+KP_3", "LOGO+Page_Up", "CTRL+semicolon", "F24", "", "", ""]);
  });

  it("never starts X11 under Wayland or without a display, even on denial", async () => {
    for (const env of [{}, { DISPLAY: ":2", XDG_SESSION_TYPE: "wayland" }, { DISPLAY: ":1", WAYLAND_DISPLAY: "wayland-0" }]) {
      const { engine, fork, sessions, onResults, onTrigger } = setup(env);
      const results = engine.register([sound, sound, { ...sound, accelerator: "J+K" }]);
      expect(results.map((r) => r.reason)).toEqual(["portal-pending", "duplicate", "portal-unsupported"]);
      expect(sessions[0].bind.mock.calls[0][0]).toHaveLength(1);
      sessions[0].onKey("F8", true);
      sessions[0].reject(new Error("cancel", { cause: "portal-denied" }));
      await vi.waitFor(() => expect(onResults).toHaveBeenCalledOnce());
      expect(onResults.mock.calls[0][0][0].reason).toBe("portal-denied");
      expect(onTrigger).not.toHaveBeenCalled();
      expect(fork).not.toHaveBeenCalled();
      expect(engine.getStatus().desktopPortal).toBe(true);
    }
  });

  it("uses actual assignments and pairs one release per press across repeats, capture and revocation", async () => {
    const { engine, sessions, onTrigger, onRelease, onResults } = setup();
    engine.register([sound]);
    const portal = sessions[0];
    portal.resolve([]);
    await Promise.resolve();
    expect(onResults.mock.lastCall[0][0].reason).toBe("portal-unassigned");
    portal.onKey("F8", true);
    expect(onTrigger).not.toHaveBeenCalled();
    portal.onChange(assigned);
    expect(onResults.mock.lastCall[0][0]).toMatchObject({ ok: true, desktopTrigger: "Super+F8" });
    portal.onKey("F8", true);
    portal.onKey("F8", true);
    portal.onKey("F8", false);
    expect(onTrigger).toHaveBeenCalledOnce();
    expect(onRelease.mock.lastCall[1]).toBe(onTrigger.mock.lastCall[1]);
    portal.onKey("F8", true);
    engine.setSuspended(true);
    engine.setSuspended(false);
    portal.onKey("F8", true);
    portal.onKey("F8", false);
    expect(onTrigger).toHaveBeenCalledTimes(2);
    expect(onRelease).toHaveBeenCalledTimes(2);
    portal.onKey("F8", true);
    portal.onChange([["F8", { trigger_description: "" }]]);
    expect(onRelease).toHaveBeenCalledTimes(3);
  });

  it("drops stale approval and key events on rebind and releases held keys when disabled", async () => {
    const { engine, sessions, onTrigger, onRelease, onResults } = setup();
    engine.register([sound]);
    const next = { ...sound, soundId: "next" };
    engine.register([next]);
    for (const session of sessions) session.resolve(assigned);
    await Promise.resolve();
    sessions[0].onKey("F8", true);
    sessions[0].onLoss();
    sessions[1].onKey("F8", true);
    expect(onResults).toHaveBeenCalledOnce();
    expect(onTrigger).toHaveBeenCalledOnce();
    expect(onTrigger.mock.lastCall[0]).toEqual(next);
    engine.register([]);
    expect(onRelease).toHaveBeenCalledOnce();
    expect(sessions.every((session) => session.close.mock.calls.length === 1)).toBe(true);
  });

  it("accepts activation of a listed key even when the compositor hides its assignment", async () => {
    const { engine, sessions, onTrigger, onResults } = setup();
    engine.register([sound]);
    sessions[0].resolve([["F8", { trigger_description: "" }]]);
    await Promise.resolve();
    expect(onResults.mock.lastCall[0][0].ok).toBe(false);
    sessions[0].onKey("F8", true);
    expect(onTrigger).toHaveBeenCalledOnce();
    expect(onResults.mock.lastCall[0][0].ok).toBe(true);
  });

  it("reroutes board keys without losing approval or retriggering a held key", async () => {
    const { engine, sessions, onTrigger, onRelease, onCapture } = setup();
    const next = { ...sound, soundId: "next" };
    engine.register([sound]);
    const portal = sessions[0];
    portal.resolve(assigned);
    await Promise.resolve();
    portal.onKey("F8", true);
    engine.register([next]);
    expect(onRelease).toHaveBeenCalledOnce();
    portal.onKey("F8", true);
    expect(onTrigger).toHaveBeenCalledOnce();
    portal.onKey("F8", false);
    portal.onKey("F8", true);
    expect(onTrigger.mock.lastCall[0]).toEqual(next);
    portal.onKey("F8", false);
    engine.register([{ ...next, inactive: true }]);
    portal.onKey("F8", true);
    portal.onKey("F8", false);
    engine.setSuspended(true);
    portal.onKey("F8", true);
    expect(onCapture).toHaveBeenCalledWith("F8");
    expect(onTrigger).toHaveBeenCalledTimes(2);
    expect(sessions).toHaveLength(1);
  });

  it("toggles only once on key-up and never on revocation", async () => {
    vi.useFakeTimers();
    const { engine, sessions, onTrigger } = setup();
    engine.register([{ type: "toggle-hotkeys", accelerator: "F8" }]);
    const portal = sessions[0];
    portal.resolve(assigned);
    await Promise.resolve();
    portal.onKey("F8", true);
    portal.onKey("F8", true);
    expect(onTrigger).not.toHaveBeenCalled();
    portal.onKey("F8", false);
    portal.onKey("F8", true);
    portal.onClosed();
    await vi.runAllTimersAsync();
    expect(onTrigger).toHaveBeenCalledOnce();
    expect(sessions).toHaveLength(1);
  });

  it("backs off on slow recovery and stops retrying after denial", async () => {
    vi.useFakeTimers();
    const { engine, sessions } = setup();
    engine.register([sound]);
    sessions[0].resolve(assigned);
    await Promise.resolve();
    sessions[0].onLoss();
    await vi.advanceTimersByTimeAsync(1000);
    sessions[1].reject(new Error("not ready"));
    await vi.advanceTimersByTimeAsync(3000);
    sessions[2].reject(new Error("cancel", { cause: "portal-denied" }));
    await vi.runAllTimersAsync();
    expect(sessions).toHaveLength(3);
  });

  it("recovers a lost session once per successful bind and cancels retries on stop", async () => {
    vi.useFakeTimers();
    const { engine, sessions, onRelease, onResults } = setup();
    engine.register([sound]);
    for (let i = 0; i < 2; i++) {
      sessions[i].resolve(assigned);
      await Promise.resolve();
      sessions[i].onKey("F8", true);
      sessions[i].onLoss();
      expect(onResults.mock.lastCall[0][0].reason).toBe("portal-unavailable");
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(onRelease).toHaveBeenCalledTimes(2);
    sessions[2].resolve(assigned);
    await Promise.resolve();
    sessions[2].onLoss();
    engine.stop();
    await vi.runAllTimersAsync();
    expect(sessions).toHaveLength(3);
  });
});

describe("X11 hook process", () => {
  it("respects capture during startup, handles timeout and ignores late events after retry", () => {
    vi.useFakeTimers();
    const events = callbacks();
    const children = [];
    const fork = () => {
      const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
      children.push(child);
      return child;
    };
    const shortcuts = { register: vi.fn(() => true), unregister: vi.fn() };
    const engine = linux.createLinuxHotkeys({ ...events, shortcuts }, { DISPLAY: ":1" }, fork);
    engine.register([sound]);
    engine.setSuspended(true);
    vi.advanceTimersByTime(5000);
    shortcuts.register.mock.lastCall[1]();
    expect(events.onTrigger).not.toHaveBeenCalled();
    expect(children[0].kill).toHaveBeenCalledOnce();
    engine.stop();
    engine.register([sound]);
    children[0].emit("message", { keys: {} });
    children[1].emit("message", { keys: { F8: 8 } });
    expect(engine.getStatus().advancedHookAvailable).toBe(true);
    engine.setSuspended(false);
    expect(engine.register([sound])[0].ok).toBe(true);
    children[1].emit("message", { type: "keydown", keycode: 8 });
    expect(events.onTrigger).toHaveBeenCalledOnce();
    expect(engine.register([])).toEqual([]);
    expect(events.onRelease).toHaveBeenCalledOnce();
  });

  it("uses the newest bindings, releases on crash and falls back to tap shortcuts", () => {
    const events = callbacks();
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    const shortcuts = { register: vi.fn(() => true), unregister: vi.fn() };
    const engine = linux.createLinuxHotkeys({ ...events, shortcuts }, { DISPLAY: ":1" }, () => child);
    expect(engine.register([sound])[0].reason).toBe("hook-pending");
    engine.register([{ ...sound, accelerator: "F9" }]);
    child.emit("message", { keys: { F8: 8, F9: 9 } });
    child.emit("message", { type: "keydown", keycode: 9 });
    expect(events.onTrigger).toHaveBeenCalledOnce();
    child.emit("exit", 134);
    expect(events.onRelease).toHaveBeenCalledOnce();
    expect(shortcuts.register).toHaveBeenCalledWith("F9", expect.any(Function));
    expect(engine.getStatus().advancedHookAvailable).toBe(false);
    engine.stop();
    expect(shortcuts.unregister).toHaveBeenCalledWith("F9");
  });
});

describe("desktop portal connection", () => {
  function connection() {
    vi.stubEnv("FLATPAK_ID", "");
    vi.stubEnv("XDG_CURRENT_DESKTOP", "KDE");
    const bus = {
      name: ":1.28", connection: new EventEmitter(), close: vi.fn(),
      getNameOwner: async () => ":1.5", addMatch: vi.fn(),
      invoke: vi.fn(async ({ member, path, body }) => {
        if (member !== "CreateSession" && member !== "BindShortcuts") return;
        // The signal may arrive before the invoke promise resolves.
        const response = member === "CreateSession" ? { session_handle: "/session" } : { shortcuts: assigned };
        signal("Response", [0, response], {
          interface: "org.freedesktop.portal.Request",
          path: path + "/request/1_28/" + body.at(-1).handle_token
        });
      })
    };
    const events = { onKey: vi.fn(), onChange: vi.fn(), onLoss: vi.fn(), onClosed: vi.fn() };
    function signal(member, body, fields = {}) {
      bus.connection.emit("message", {
        type: 4, sender: ":1.5", interface: "org.freedesktop.portal.GlobalShortcuts", member, body, ...fields
      });
    }
    return { bus, events, signal, portal: portalModule.openPortal(events, bus) };
  }

  it("identifies the app, accepts early responses, filters senders and detects a backend restart", async () => {
    const { bus, events, signal, portal } = connection();
    expect(await portal.bind([{ id: "F8", trigger: "F8", description: "Play" }])).toEqual(assigned);
    expect(bus.invoke).toHaveBeenCalledWith(expect.objectContaining({ member: "Register", body: ["com.sounddeck.studio", {}] }));
    signal("Activated", ["/session", "F8"], { sender: ":1.6" });
    signal("Activated", ["/other", "F8"]);
    expect(events.onKey).not.toHaveBeenCalled();
    signal("Activated", ["/session", "F8"]);
    signal("Deactivated", ["/session", "F8"]);
    expect(events.onKey.mock.calls).toEqual([["F8", true], ["F8", false]]);
    signal("NameOwnerChanged", ["org.freedesktop.impl.portal.desktop.kde", ":1.13", ""], { sender: "org.freedesktop.DBus" });
    expect(events.onLoss).toHaveBeenCalledOnce();
    expect(bus.close).toHaveBeenCalledOnce();
  });

  it("handles a session closed by the desktop separately from owner loss", async () => {
    const { events, signal, portal } = connection();
    await portal.bind([]);
    signal("ShortcutsChanged", ["/session", assigned]);
    expect(events.onChange).toHaveBeenCalledWith(assigned);
    signal("Closed", [], { interface: "org.freedesktop.portal.Session", path: "/session" });
    expect(events.onClosed).toHaveBeenCalledOnce();
    expect(events.onLoss).not.toHaveBeenCalled();
    portal.close();
  });

  it("times out a missing session response even if the method call succeeded", async () => {
    vi.useFakeTimers();
    const { bus, portal } = connection();
    bus.invoke.mockResolvedValue(undefined);
    const assertion = expect(portal.bind([])).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(10000);
    await assertion;
    portal.close();
  });

  it("does not request permissions under a different identity on registration failure", async () => {
    const { bus, portal } = connection();
    bus.invoke.mockRejectedValueOnce(new Error("missing desktop file"));
    await expect(portal.bind([])).rejects.toThrow("missing desktop file");
    expect(bus.invoke).toHaveBeenCalledOnce();
    portal.close();
  });
});
