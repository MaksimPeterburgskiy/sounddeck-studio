import { describe, expect, it } from "vitest";
import { hotkeyFallsBackToTap, claimCaptureSlot, eventToToken, formatAccelerator, getHotkeyBindings, normalizeAccelerator, orderTokens, sameHotkeyBindings, shouldRetryHotkeys } from "./hotkeys";
import { makeBoard } from "./model";
import { makeAudioSettings, makeSound } from "./testing/webAudioFakes";
import type { SoundLibrary } from "../types";

describe("eventToToken", () => {
  const tokenFor = (code: string) => eventToToken({ code } as KeyboardEvent);

  it("maps physical keyboard codes to canonical tokens", () => {
    expect(tokenFor("KeyA")).toBe("A");
    expect(tokenFor("Digit7")).toBe("7");
    expect(tokenFor("Numpad7")).toBe("Num7");
    expect(tokenFor("F1")).toBe("F1");
    expect(tokenFor("F24")).toBe("F24");
    expect(tokenFor("F25")).toBe("");
    expect(tokenFor("ControlLeft")).toBe("Ctrl");
    expect(tokenFor("ControlRight")).toBe("Ctrl");
    expect(tokenFor("MetaRight")).toBe("Meta");
    expect(tokenFor("Space")).toBe("Space");
    expect(tokenFor("NumpadEnter")).toBe("Enter");
    expect(tokenFor("Comma")).toBe(",");
    expect(tokenFor("Backquote")).toBe("`");
    expect(tokenFor("Fn")).toBe("");
    expect(tokenFor("")).toBe("");
  });
});

describe("accelerator normalization", () => {
  it("maps legacy Electron tokens to canonical ones", () => {
    expect(normalizeAccelerator("CommandOrControl+Alt+Space")).toBe("Ctrl+Alt+Space");
    expect(normalizeAccelerator("num3")).toBe("Num3");
    expect(normalizeAccelerator("Shift+numadd")).toBe("Shift+NumAdd");
    expect(normalizeAccelerator("CommandOrControl+Shift+P")).toBe("Ctrl+Shift+P");
  });

  it("keeps canonical and multi-key combos intact", () => {
    expect(normalizeAccelerator("Ctrl+Num1")).toBe("Ctrl+Num1");
    expect(normalizeAccelerator("Num1+Num2")).toBe("Num1+Num2");
    expect(normalizeAccelerator("A+S+D")).toBe("A+S+D");
  });

  it("orders modifiers first", () => {
    expect(normalizeAccelerator("A+Shift+Ctrl")).toBe("Ctrl+Shift+A");
    expect(orderTokens(["Num2", "Shift", "Num1"])).toEqual(["Shift", "Num2", "Num1"]);
  });

  it("normalizes empty, whitespace, duplicate, lowercase, and legacy plus tokens", () => {
    expect(normalizeAccelerator("")).toBe("");
    expect(normalizeAccelerator("  Ctrl + A  ")).toBe("Ctrl+A");
    expect(normalizeAccelerator("Ctrl+Ctrl+A")).toBe("Ctrl+A");
    expect(normalizeAccelerator("a")).toBe("A");
    expect(normalizeAccelerator("Ctrl+plus")).toBe("Ctrl+=");
  });

  it("passes Corsair G-keys through untouched", () => {
    expect(normalizeAccelerator("G5")).toBe("G5");
    expect(normalizeAccelerator("g12")).toBe("G12");
  });

  it("formats numpad tokens for display", () => {
    expect(formatAccelerator("Ctrl+NumAdd")).toBe("Ctrl+Num+");
    expect(formatAccelerator("num1")).toBe("Num1");
  });
});

describe("global hotkey registration", () => {
  const library: SoundLibrary = {
    version: 1,
    activeBoardId: "first",
    settings: makeAudioSettings({ stopAllHotkey: "", toggleHotkeysHotkey: "Ctrl+H" }),
    boards: [
      { ...makeBoard(1), id: "first", sounds: [makeSound({ id: "a", hotkey: "X" }), makeSound({ id: "b", hotkey: "X" })] },
      { ...makeBoard(2), id: "second", switchHotkey: "F2", sounds: [makeSound({ id: "c", hotkey: "X" })] }
    ]
  };

  it("ignores volume edits but detects a new key or a different winner of a duplicate", () => {
    const before = getHotkeyBindings(library);
    const edited = structuredClone(library);
    edited.boards[0].sounds[0].volume = 0.5;
    expect(sameHotkeyBindings(before, getHotkeyBindings(edited))).toBe(true);
    edited.boards[0].sounds.reverse();
    expect(sameHotkeyBindings(before, getHotkeyBindings(edited))).toBe(false);
    edited.boards[0].sounds.reverse();
    edited.boards[0].sounds[0].hotkey = "Y";
    expect(sameHotkeyBindings(before, getHotkeyBindings(edited))).toBe(false);
  });

  it("keeps release support for portal assignments that overlap longer shortcuts", () => {
    const key = { type: "sound" as const, accelerator: "Ctrl+B", ok: true, reason: "" };
    expect(hotkeyFallsBackToTap("B", [key])).toBe(true);
    expect(hotkeyFallsBackToTap("B", [{ ...key, desktopTrigger: "Control+B" }])).toBe(false);
  });

  it("retries a failed keyboard hook even when every key registered as tap-only", () => {
    const fallback = { advancedHookAvailable: true, globalShortcutFallbackAvailable: true, lastFailureReason: "macos-input-monitoring-permission" };
    const key = { type: "sound" as const, accelerator: "B", ok: true, reason: "" };
    expect(shouldRetryHotkeys([key], fallback)).toBe(true);
    expect(shouldRetryHotkeys([{ ...key, accelerator: "A+K", ok: false, reason: fallback.lastFailureReason }])).toBe(true);
    expect(shouldRetryHotkeys([key], { ...fallback, lastFailureReason: "" })).toBe(false);
  });

  it("retries a busy shortcut but skips permanent failures and disconnected G-keys", () => {
    const fallback = { advancedHookAvailable: false, globalShortcutFallbackAvailable: true, lastFailureReason: "hotkey-engine-unavailable" };
    const key = { type: "sound" as const, accelerator: "B", ok: false, reason: "global-shortcut-registration-failed" };
    expect(shouldRetryHotkeys([key])).toBe(true);
    expect(shouldRetryHotkeys([
      { ...key, ok: true, reason: "" },
      { ...key, reason: "duplicate" },
      { ...key, accelerator: "G1", reason: "icue-not-connected" }
    ], fallback)).toBe(false);
  });

  it("reserves unique portal keys across boards, routes the active board first and releases them when disabled", () => {
    const active = getHotkeyBindings(library, true);
    expect(active.at(-1)).toMatchObject({ accelerator: "X", boardId: "first" });
    const edited = structuredClone(library);
    edited.boards[1].sounds[0].hotkey = "F8";
    const reserved = getHotkeyBindings(edited, true);
    expect(reserved.at(-1)).toMatchObject({ accelerator: "F8", inactive: true });
    edited.activeBoardId = "second";
    const switched = getHotkeyBindings(edited, true);
    expect(switched.find((item) => item.accelerator === "F8")?.inactive).toBeUndefined();
    expect(switched.filter((item) => item.accelerator === "X")).toHaveLength(1);
    edited.settings.hotkeysEnabled = false;
    expect(getHotkeyBindings(edited, true)).toEqual([{ type: "toggle-hotkeys", accelerator: "Ctrl+H" }]);
  });

  it("keeps board shortcuts global, limits sound keys to the active board and preserves the toggle when disabled", () => {
    const toggle = { type: "toggle-hotkeys", accelerator: "Ctrl+H" };
    expect(getHotkeyBindings({ ...library, activeBoardId: "second" })).toEqual([
      toggle,
      { type: "board", boardId: "second", accelerator: "F2" },
      { type: "sound", boardId: "second", soundId: "c", accelerator: "X" }
    ]);
    expect(getHotkeyBindings({ ...library, settings: { ...library.settings, hotkeysEnabled: false } })).toEqual([toggle]);
  });
});

describe("claimCaptureSlot", () => {
  it("releases the slot when the current owner calls its release function", () => {
    const release = claimCaptureSlot(() => {});

    expect(release()).toBe(true);
    expect(release()).toBe(false);
  });

  it("cancels the previous owner and keeps newer claims active", () => {
    let firstCancelCount = 0;
    let secondCancelCount = 0;
    const releaseFirst = claimCaptureSlot(() => {
      firstCancelCount += 1;
    });
    const releaseSecond = claimCaptureSlot(() => {
      secondCancelCount += 1;
    });

    expect(firstCancelCount).toBe(1);
    expect(secondCancelCount).toBe(0);
    expect(releaseFirst()).toBe(false);
    expect(releaseSecond()).toBe(true);
  });
});


describe("Hold hotkey release hints", () => {
  const binding = (accelerator: string, ok = true) => ({ type: "sound" as const, accelerator, ok, reason: "" });
  it("detects a prefix among registered combos, including modifier order and other binding kinds", () => {
    const results = [binding("Ctrl+Num1"), { ...binding("Num2+Ctrl+Num1"), type: "board" as const }];
    expect(hotkeyFallsBackToTap("Ctrl+Num1", results)).toBe(true);
    expect(hotkeyFallsBackToTap("Ctrl+Num1+Num2", results)).toBe(false);
    expect(hotkeyFallsBackToTap("Ctrl+Num1", [binding("Ctrl+Num1+Num2", false)])).toBe(false);
  });
  it("detects fallback after module load or hook start failure, while G-keys still report release", () => {
    const fallback = { advancedHookAvailable: false, globalShortcutFallbackAvailable: true, lastFailureReason: "" };
    expect(hotkeyFallsBackToTap("A", [], fallback)).toBe(true);
    expect(hotkeyFallsBackToTap("A", [], { ...fallback, advancedHookAvailable: true, lastFailureReason: "macos-input-monitoring-permission" })).toBe(true);
    expect(hotkeyFallsBackToTap("G1", [], fallback)).toBe(false);
    expect(hotkeyFallsBackToTap("", [], fallback)).toBe(false);
    expect(hotkeyFallsBackToTap("A", [], { ...fallback, advancedHookAvailable: true })).toBe(false);
  });
});
