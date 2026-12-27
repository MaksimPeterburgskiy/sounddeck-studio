import { afterEach, describe, expect, it, vi } from "vitest";
import { createLibraryPersistence, soundEditMode } from "./libraryPersistence";
import { getDefaultSoundEffects, makeBoard, normalizeLibrary } from "./model";
import { deferred, makeAudioSettings, makeSound } from "./testing/webAudioFakes";

afterEach(() => vi.useRealTimers());

function setup() {
  const board = { ...makeBoard(1), sounds: [makeSound()] };
  let library = normalizeLibrary({ version: 1, activeBoardId: board.id, boards: [board], settings: makeAudioSettings() });
  const save = vi.fn(async (_snapshot: typeof library) => ({ ok: true }));
  const persistence = createLibraryPersistence(() => library, save);
  function edit(volume: number) {
    library = { ...library, settings: { ...library.settings, micVirtualVolume: volume } };
    persistence.changed("continuous");
  }
  return { persistence, edit, save, current: () => library };
}

describe("library persistence", () => {
  it("skips an unchanged reload but writes a migrated library", async () => {
    const { persistence, current, save } = setup();
    const loaded = JSON.parse(JSON.stringify(current()));
    persistence.initialize(loaded);
    await persistence.flush();
    expect(save).not.toHaveBeenCalled();
    const legacy = { ...loaded, settings: { ...loaded.settings, micVolume: 0.8 } };
    const migrated = normalizeLibrary(legacy);
    const firstRun = createLibraryPersistence(() => migrated, save);
    firstRun.initialize(legacy);
    await firstRun.flush();
    expect(save).toHaveBeenCalledExactlyOnceWith(migrated);
  });

  it("persists keyboard changes after the last input without a pointer release", async () => {
    vi.useFakeTimers();
    const { edit, current, save } = setup();
    for (let step = 1; step <= 30; step++) {
      edit(step / 100);
      await vi.advanceTimersByTimeAsync(33);
    }
    expect(save).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledExactlyOnceWith(current());
  });

  it("only coalesces sound gestures, keeping toggles, reset and destructive trims immediate", () => {
    const defaults = getDefaultSoundEffects();
    const enabled = { ...defaults, pitchEnabled: true };
    expect(soundEditMode({ volume: 0.6 })).toBe("continuous");
    expect(soundEditMode({ effects: { ...enabled, pitchSemitones: 1 } }, enabled)).toBe("continuous");
    expect(soundEditMode({ effects: enabled }, defaults)).toBe("immediate");
    expect(soundEditMode({ effects: defaults }, enabled)).toBe("immediate");
    expect(soundEditMode({ trimStartSec: 0, mediaPath: "trimmed.wav" })).toBe("immediate");
    expect(soundEditMode({ title: "Renamed" })).toBe("immediate");
  });

  it("commits a discrete edit together with the pending gesture immediately", async () => {
    vi.useFakeTimers();
    const { persistence, edit, current, save } = setup();
    edit(0.6);
    current().boards[0].name = "Renamed";
    persistence.changed();
    expect(save).toHaveBeenCalledExactlyOnceWith(current());
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledOnce();
  });

  it("flushes on release and makes a following export wait for the same write", async () => {
    vi.useFakeTimers();
    const { persistence, edit, current, save } = setup();
    const disk = deferred<{ ok: boolean }>();
    save.mockReturnValueOnce(disk.promise);
    edit(0.4);
    void persistence.flush();
    const exported = vi.fn();
    const barrier = persistence.flush().then(exported);
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledExactlyOnceWith(current());
    expect(exported).not.toHaveBeenCalled();
    disk.resolve({ ok: true });
    await barrier;
    expect(exported).toHaveBeenCalledOnce();
  });

  it("replaces a pending UI save with the external edit and keeps later UI changes", async () => {
    vi.useFakeTimers();
    const { persistence, edit, current, save } = setup();
    const disk = deferred<{ ok: boolean }>();
    save.mockReturnValueOnce(disk.promise);
    edit(0.4);
    edit(0.5);
    const command = persistence.persistControl();
    expect(save).toHaveBeenCalledExactlyOnceWith(current());
    edit(0.6);
    disk.resolve({ ok: true });
    await command;
    await vi.runAllTimersAsync();
    expect(save.mock.calls.map(([snapshot]) => snapshot.settings.micVirtualVolume)).toEqual([0.5, 0.6]);
  });
});
