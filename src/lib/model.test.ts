import { describe, expect, it } from "vitest";
import { acceleratorLooksReserved, applySoundDefault, formatBytes, formatDuration, nextBoard, normalizeLibrary, normalizeRetriggerMode, normalizeSoundEffects, soundEffectsAreActive, soundEffectsAreDefault, soundFromImport } from "./model";
import type { SoundDefaults, SoundLibrary, SoundSlot } from "../types";

function soundWithVolume(id: string, volume: number): SoundSlot {
  return {
    id,
    title: id,
    mediaPath: "",
    storedName: "",
    mime: "",
    ext: "",
    size: 0,
    color: "#fff",
    icon: "zap",
    volume,
    fadeInMs: 0,
    fadeOutMs: 0,
    loop: false,
    soloPlay: true,
    retriggerMode: "restart",
    triggerMode: "tap",
    hotkey: "",
    outputTarget: "both",
    createdAt: "",
    updatedAt: ""
  };
}

describe("model helpers", () => {
  it("cycles consecutive current states in either direction and wraps", () => {
    const boards = ["a", "b", "c"].map((id) => ({ id, name: id.toUpperCase(), color: "#fff", icon: "zap", createdAt: "", updatedAt: "", sounds: [] }));
    for (const [direction, expected] of [[1, ["b", "c", "a"]], [-1, ["c", "b", "a"]]] as const) {
      let current = { boards, activeBoardId: "a" };
      for (const id of expected) {
        const next = nextBoard(current, direction)!;
        expect(next.id).toBe(id);
        current = { ...current, activeBoardId: next.id };
      }
    }
    const activated = { boards, activeBoardId: "b" };
    expect(nextBoard(activated)?.id).toBe("c");
    expect(nextBoard(activated, -1)?.id).toBe("a");
    expect(nextBoard({ boards: [], activeBoardId: "" })).toBeUndefined();
    expect(nextBoard({ boards: boards.slice(0, 1), activeBoardId: "a" })).toBeUndefined();
  });

  it("migrates legacy trigger modes to Tap and preserves Hold through board serialization", () => {
    const legacy = soundWithVolume("legacy", 1);
    delete (legacy as Partial<SoundSlot>).triggerMode;
    const sounds = [legacy, { ...legacy, id: "hold", triggerMode: "hold" }, { ...legacy, id: "invalid", triggerMode: "other" }];
    const board = JSON.parse(JSON.stringify({ id: "a", name: "A", sounds }));
    const library = normalizeLibrary({ version: 1, activeBoardId: "a", settings: {} as SoundLibrary["settings"], boards: [board] });
    expect(library.boards[0].sounds.map((sound) => sound.triggerMode)).toEqual(["tap", "hold", "tap"]);
  });
  it("normalizes missing settings and keeps a valid active board", () => {
    const library = normalizeLibrary({
      version: 1,
      activeBoardId: "missing",
      settings: {} as SoundLibrary["settings"],
      boards: [{ id: "a", name: "A", color: "#fff", icon: "zap", createdAt: "", updatedAt: "", sounds: [] }]
    });

    expect(library.activeBoardId).toBe("a");
    expect(library.settings.stopAllHotkey).toBe("Ctrl+Alt+Space");
    expect(library.settings.cycleBoardsHotkey).toBe("");
    expect(library.settings.hotkeysEnabled).toBe(true);
    expect(library.settings.toggleHotkeysHotkey).toBe("");
    expect(library.settings.micVirtualVolume).toBe(1);
    expect(library.settings.micMonitorVolume).toBe(1);
    expect(library.settings.soundboardVirtualVolume).toBe(1);
    expect(library.settings.soundboardMonitorVolume).toBe(1);
    expect(library.settings.virtualOutputDeviceId).toBe("");
    expect(library.settings.virtualOutputMode).toBe("managed");
    expect(library.settings.virtualBackend).toBe("windows-apo");
    expect(library.settings.echoCancellationEnabled).toBe(false);
    expect(library.settings.noiseSuppressionEnabled).toBe(false);
    expect(library.settings.noiseSuppressionAttenuationDb).toBe(100);
    expect(library.settings.monitorDeviceLabel).toBe("");
    expect(library.settings.microphoneDeviceLabel).toBe("");
    expect(library.settings.soundDefaults).toEqual({
      volume: 1, fadeInMs: 0, fadeOutMs: 0, outputTarget: "both",
      triggerMode: "tap", retriggerMode: "stop", loop: false, soloPlay: true
    });
  });

  it("migrates the legacy second-press default independently of existing sounds", () => {
    const base = { version: 1, activeBoardId: "a", boards: [{ id: "a", name: "A", color: "#fff", icon: "zap", createdAt: "", updatedAt: "", sounds: [{ ...soundWithVolume("s", 1), retriggerMode: "bogus" as SoundSlot["retriggerMode"] }] }] };
    expect(normalizeLibrary({ ...base, settings: { defaultRetriggerMode: "overlap" } as unknown as SoundLibrary["settings"] }).settings.soundDefaults.retriggerMode).toBe("overlap");
    const normalized = normalizeLibrary({ ...base, settings: { defaultRetriggerMode: "nope" } as unknown as SoundLibrary["settings"] });
    expect(normalized.settings.soundDefaults.retriggerMode).toBe("stop");
    expect(normalized.boards[0].sounds[0].retriggerMode).toBe("restart");
    expect(normalizeRetriggerMode("stop")).toBe("stop");
    expect(normalizeRetriggerMode(undefined, "overlap")).toBe("overlap");
  });

  it("migrates missing mute flags and normalizes saved flags without changing volumes", () => {
    const library = normalizeLibrary({
      version: 1,
      activeBoardId: "",
      boards: [],
      settings: {
        micVirtualVolume: 0.25,
        micMonitorVolume: 2,
        soundboardVirtualVolume: -0.5,
        micVirtualMuted: true,
        micMonitorMuted: "true",
        soundboardVirtualMuted: null,
        soundboardMonitorMuted: false
      } as unknown as SoundLibrary["settings"]
    });
    expect(library.settings.micVirtualVolume).toBe(0.25);
    expect(library.settings.micMonitorVolume).toBe(1);
    expect(library.settings.soundboardVirtualVolume).toBe(0);
    expect(library.settings.micVirtualMuted).toBe(true);
    expect(library.settings.micMonitorMuted).toBe(false);
    expect(library.settings.soundboardVirtualMuted).toBe(false);
    expect(library.settings.soundboardMonitorMuted).toBe(false);
    const legacy = normalizeLibrary({ ...library, settings: {} as SoundLibrary["settings"] });
    expect([legacy.settings.micVirtualMuted, legacy.settings.micMonitorMuted, legacy.settings.soundboardVirtualMuted, legacy.settings.soundboardMonitorMuted]).toEqual([false, false, false, false]);
  });

  it("normalizes microphone processing settings", () => {
    const library = normalizeLibrary({
      version: 1,
      activeBoardId: "a",
      settings: {
        echoCancellationEnabled: true,
        noiseSuppressionEnabled: "yes",
        noiseSuppressionAttenuationDb: 99
      } as unknown as SoundLibrary["settings"],
      boards: [{ id: "a", name: "A", color: "#fff", icon: "zap", createdAt: "", updatedAt: "", sounds: [] }]
    });

    expect(library.settings.echoCancellationEnabled).toBe(true);
    expect(library.settings.noiseSuppressionEnabled).toBe(false);
    expect(library.settings.noiseSuppressionAttenuationDb).toBe(100);
  });

  it.each(["dpdfnet8", "unknown", undefined])("normalizes noise model %s and preserves saved attenuation", (model) => {
    const library = normalizeLibrary({ version: 1, activeBoardId: "", boards: [], settings: { noiseSuppressionModel: model, noiseSuppressionAttenuationDb: 18 } } as unknown as SoundLibrary);
    expect(library.settings.noiseSuppressionModel).toBe(model && model !== "unknown" ? model : "dfn3");
    expect(library.settings.noiseSuppressionAttenuationDb).toBe(18);
  });

  it.each([[6, 6], [30, 30], [31, 100], [100, 100], [150, 100], [0, 6], [NaN, 100], [undefined, 100]])("normalizes attenuation %s to %s", (value, expected) => {
    const library = normalizeLibrary({ version: 1, activeBoardId: "", boards: [], settings: { noiseSuppressionAttenuationDb: value } } as unknown as SoundLibrary);
    expect(library.settings.noiseSuppressionAttenuationDb).toBe(expected);
  });

  it("normalizes the saved audio device labels", () => {
    const library = normalizeLibrary({
      version: 1,
      activeBoardId: "a",
      settings: { monitorDeviceLabel: false, microphoneDeviceLabel: 42 } as unknown as SoundLibrary["settings"],
      boards: [{ id: "a", name: "A", color: "#fff", icon: "zap", createdAt: "", updatedAt: "", sounds: [] }]
    });

    expect(library.settings.monitorDeviceLabel).toBe("false");
    expect(library.settings.microphoneDeviceLabel).toBe("42");
  });

  it("creates a default board when a library has no boards", () => {
    const library = normalizeLibrary({
      version: 1,
      activeBoardId: "missing",
      settings: {} as SoundLibrary["settings"],
      boards: []
    });

    expect(library.boards).toHaveLength(1);
    expect(library.boards[0].name).toBe("Board 1");
    expect(library.activeBoardId).toBe(library.boards[0].id);
  });

  it("uses 100% defaults instead of migrating legacy shared volume settings", () => {
    const library = normalizeLibrary({
      version: 1,
      activeBoardId: "a",
      settings: {
        micVolume: 0.6,
        soundboardVolume: 0.7,
        monitorVolume: 0.5
      } as unknown as SoundLibrary["settings"],
      boards: [{ id: "a", name: "A", color: "#fff", icon: "zap", createdAt: "", updatedAt: "", sounds: [] }]
    });

    expect(library.settings.micVirtualVolume).toBe(1);
    expect(library.settings.micMonitorVolume).toBe(1);
    expect(library.settings.soundboardVirtualVolume).toBe(1);
    expect(library.settings.soundboardMonitorVolume).toBe(1);
  });

  it("lifts only the legacy 90% sound volume default", () => {
    const library = normalizeLibrary({
      version: 1,
      activeBoardId: "a",
      settings: {} as SoundLibrary["settings"],
      boards: [{
        id: "a",
        name: "A",
        color: "#fff",
        icon: "zap",
        createdAt: "",
        updatedAt: "",
        sounds: [
          soundWithVolume("lift", 0.9),
          soundWithVolume("keep", 0.89)
        ]
      }]
    });

    expect(library.boards[0].sounds[0].volume).toBe(1);
    expect(library.boards[0].sounds[1].volume).toBe(0.89);
  });

  it("normalizes browser audio role aliases back to system default", () => {
    const library = normalizeLibrary({
      version: 1,
      activeBoardId: "a",
      settings: {
        microphoneDeviceId: "default",
        monitorDeviceId: "communications",
        virtualOutputDeviceId: "default"
      } as SoundLibrary["settings"],
      boards: [{ id: "a", name: "A", color: "#fff", icon: "zap", createdAt: "", updatedAt: "", sounds: [] }]
    });

    expect(library.settings.microphoneDeviceId).toBe("");
    expect(library.settings.monitorDeviceId).toBe("");
    expect(library.settings.virtualOutputDeviceId).toBe("");
  });

  it("resets the monitor device when it is the virtual output device", () => {
    const library = normalizeLibrary({
      version: 1,
      activeBoardId: "a",
      settings: {
        monitorDeviceId: "cable-device",
        virtualOutputDeviceId: "cable-device"
      } as SoundLibrary["settings"],
      boards: [{ id: "a", name: "A", color: "#fff", icon: "zap", createdAt: "", updatedAt: "", sounds: [] }]
    });

    expect(library.settings.monitorDeviceId).toBe("");
    expect(library.settings.virtualOutputDeviceId).toBe("cable-device");
  });

  it("migrates legacy Electron accelerators to canonical tokens", () => {
    const library = normalizeLibrary({
      version: 1,
      activeBoardId: "a",
      settings: { stopAllHotkey: "CommandOrControl+Alt+Space" } as SoundLibrary["settings"],
      boards: [{
        id: "a", name: "A", color: "#fff", icon: "zap", createdAt: "", updatedAt: "", switchHotkey: "CommandOrControl+num1",
        sounds: [{
          id: "s", title: "S", mediaPath: "", storedName: "", mime: "", ext: "", size: 0, color: "#fff", icon: "zap",
          volume: 1, fadeInMs: 0, fadeOutMs: 0, loop: false, soloPlay: true, retriggerMode: "restart", triggerMode: "tap",
          hotkey: "Shift+numadd", outputTarget: "both", createdAt: "", updatedAt: ""
        }]
      }]
    });

    expect(library.settings.stopAllHotkey).toBe("Ctrl+Alt+Space");
    expect(library.boards[0].switchHotkey).toBe("Ctrl+Num1");
    expect(library.boards[0].sounds[0].hotkey).toBe("Shift+NumAdd");
  });

  it("creates a sound from a successful media import", () => {
    const sound = soundFromImport({
      ok: true,
      id: "sound-1",
      title: "Airhorn",
      sourcePath: "C:/tmp/airhorn.mp3",
      mediaPath: "C:/app/media/sound-1.mp3",
      storedName: "sound-1.mp3",
      ext: ".mp3",
      mime: "audio/mpeg",
      size: 1234
    }, 0);

    expect(sound?.title).toBe("Airhorn");
    expect(sound?.outputTarget).toBe("both");
    expect(sound?.retriggerMode).toBe("stop");
    expect(sound?.triggerMode).toBe("tap");
    expect(sound?.soloPlay).toBe(true);
    expect(soundEffectsAreDefault(sound?.effects)).toBe(true);
  });

  it("uses saved playback defaults for imports and keeps an intentional 90% volume on reload", () => {
    const defaults: SoundDefaults = {
      volume: 0.9, fadeInMs: 180, fadeOutMs: 350, outputTarget: "monitor",
      triggerMode: "hold", retriggerMode: "overlap", loop: true, soloPlay: false
    };
    const result = { ok: true, id: "sound-2", title: "Laugh", sourcePath: "", mediaPath: "/m/sound-2.mp3", storedName: "sound-2.mp3", ext: ".mp3", mime: "audio/mpeg", size: 10 };
    const library = normalizeLibrary({ version: 1, activeBoardId: "", boards: [], settings: { soundDefaults: defaults } as SoundLibrary["settings"] });
    const sound = soundFromImport(result, 0, library.settings.soundDefaults)!;
    expect(sound).toMatchObject(defaults);
    library.boards[0].sounds.push(sound);
    const reloaded = normalizeLibrary(JSON.parse(JSON.stringify(library)));
    expect(reloaded.settings.soundDefaults).toEqual(defaults);
    expect(reloaded.boards[0].sounds[0]).toMatchObject(defaults);
  });

  it("validates saved defaults without copying unrelated fields to new sounds", () => {
    const soundDefaults = { volume: 2, fadeInMs: -5, fadeOutMs: Infinity, outputTarget: "bad", loop: "false", soloPlay: false, id: "other" };
    const library = normalizeLibrary({ version: 1, activeBoardId: "", boards: [], settings: { soundDefaults } as unknown as SoundLibrary["settings"] });
    expect(library.settings.soundDefaults).toEqual({
      volume: 1, fadeInMs: 0, fadeOutMs: 0, outputTarget: "both",
      triggerMode: "tap", retriggerMode: "stop", loop: false, soloPlay: false
    });
  });

  it("applies just one default across boards and preserves unchanged sounds", () => {
    const library = normalizeLibrary({ version: 1, activeBoardId: "", boards: [], settings: {} as SoundLibrary["settings"] });
    library.settings.soundDefaults.fadeInMs = 250;
    const first = { ...soundWithVolume("one", 0.25), loop: true, hotkey: "F1" };
    const second = { ...soundWithVolume("two", 0.8), fadeOutMs: 800 };
    const matching = { ...soundWithVolume("three", 1), fadeInMs: 250 };
    library.boards = [[first, matching], [second], [matching]].map((sounds, i) => ({ ...library.boards[0], id: String(i), sounds }));
    const updated = applySoundDefault(library, "fadeInMs");
    for (const [index, original] of [first, second].entries()) {
      expect(updated.boards[index].sounds[0]).toEqual({ ...original, fadeInMs: 250, updatedAt: expect.any(String) });
    }
    expect(updated.boards[0].sounds[1]).toEqual(matching);
    expect(updated.boards[2]).toEqual(library.boards[2]);
  });

  it("rejects invalid media import results", () => {
    expect(soundFromImport({ ok: false, sourcePath: "" }, 0)).toBeNull();
    expect(soundFromImport({
      ok: true,
      id: "sound-1",
      sourcePath: "C:/tmp/airhorn.mp3",
      storedName: "sound-1.mp3",
      ext: ".mp3",
      mime: "audio/mpeg",
      size: 1234
    }, 0)).toBeNull();
    // size 0 is treated as invalid because the import guard rejects falsy sizes.
    expect(soundFromImport({
      ok: true,
      id: "sound-1",
      sourcePath: "C:/tmp/airhorn.mp3",
      mediaPath: "C:/app/media/sound-1.mp3",
      storedName: "sound-1.mp3",
      ext: ".mp3",
      mime: "audio/mpeg",
      size: 0
    }, 0)).toBeNull();
  });

  it("normalizes sound effect defaults and clamps invalid values", () => {
    const effects = normalizeSoundEffects({
      pitchSemitones: 99,
      eq: { enabled: true, lowGainDb: -99, midGainDb: 4, highGainDb: 99 },
      compressor: { enabled: true, thresholdDb: -99, ratio: 99, attackMs: -1, releaseMs: 99999 },
      limiter: { enabled: true, ceilingDb: 10 },
      reverb: { enabled: true, mix: 2, decaySec: 99 }
    });

    expect(effects.pitchEnabled).toBe(true);
    expect(effects.pitchSemitones).toBe(24);
    expect(effects.eq.lowGainDb).toBe(-12);
    expect(effects.eq.midGainDb).toBe(4);
    expect(effects.eq.highGainDb).toBe(12);
    expect(effects.compressor.thresholdDb).toBe(-60);
    expect(effects.compressor.ratio).toBe(20);
    expect(effects.compressor.attackMs).toBe(0);
    expect(effects.compressor.releaseMs).toBe(1000);
    expect(effects.limiter.ceilingDb).toBe(0);
    expect(effects.reverb.mix).toBe(1);
    expect(effects.reverb.decaySec).toBe(6);
  });

  it("keeps explicit pitch disabled while preserving the semitone value", () => {
    const effects = normalizeSoundEffects({ pitchEnabled: false, pitchSemitones: 7 });

    expect(effects.pitchEnabled).toBe(false);
    expect(effects.pitchSemitones).toBe(7);
  });

  it("does not treat disabled effect values as active live effects", () => {
    expect(soundEffectsAreDefault({ pitchEnabled: false, pitchSemitones: 7 })).toBe(false);
    expect(soundEffectsAreActive({ pitchEnabled: false, pitchSemitones: 7 })).toBe(false);
    expect(soundEffectsAreActive({ reverb: { enabled: true, mix: 0.18, decaySec: 1.4 } })).toBe(true);
  });

  it("adds default effects to legacy sounds during library normalization", () => {
    const library = normalizeLibrary({
      version: 1,
      activeBoardId: "a",
      settings: {} as SoundLibrary["settings"],
      boards: [{
        id: "a", name: "A", color: "#fff", icon: "zap", createdAt: "", updatedAt: "",
        sounds: [{
          id: "s", title: "S", mediaPath: "", storedName: "", mime: "", ext: "", size: 0, color: "#fff", icon: "zap",
          volume: 1, fadeInMs: 0, fadeOutMs: 0, loop: false, soloPlay: true, retriggerMode: "restart", triggerMode: "tap",
          hotkey: "", outputTarget: "both", createdAt: "", updatedAt: ""
        }]
      }]
    });

    expect(soundEffectsAreDefault(library.boards[0].sounds[0].effects)).toBe(true);
  });

  it("formats metadata for compact cards", () => {
    expect(formatDuration(65.2)).toBe("1:05");
    expect(formatBytes(2048)).toBe("2 KB");
    expect(acceleratorLooksReserved("Alt+F4")).toBe(true);
  });

  it("formats duration edge cases", () => {
    expect(formatDuration(undefined)).toBe("--:--");
    expect(formatDuration(NaN)).toBe("--:--");
    expect(formatDuration(-5)).toBe("0:00");
    expect(formatDuration(59.6)).toBe("1:00");
  });

  it("formats byte counts with kilobyte minimums and megabyte precision", () => {
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(500)).toBe("1 KB");
    expect(formatBytes(1536)).toBe("2 KB");
  });

  it("detects reserved accelerators after normalization", () => {
    expect(acceleratorLooksReserved("CommandOrControl+W")).toBe(true);
    expect(acceleratorLooksReserved("Ctrl+Shift+W")).toBe(false);
  });
});
