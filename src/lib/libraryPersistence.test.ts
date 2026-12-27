import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzeImport, type ApplyAnalysis } from "./importAnalysis";
import { createAudioControlQueue } from "./audioControlQueue";
import { createLibraryPersistence, soundEditMode } from "./libraryPersistence";
import { getDefaultSoundEffects, makeBoard, normalizeLibrary } from "./model";
import { deferred, makeAudioSettings, makeSound } from "./testing/webAudioFakes";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function setup() {
  const board = { ...makeBoard(1), sounds: [makeSound()] };
  let library = normalizeLibrary({ version: 1, activeBoardId: board.id, boards: [board], settings: makeAudioSettings() });
  const save = vi.fn(async (_snapshot: typeof library) => ({ ok: true }));
  const failure = vi.fn();
  const persistence = createLibraryPersistence(() => library, save, failure);
  const queue = createAudioControlQueue({
    getSettings: () => library.settings,
    writeSettings: (settings) => {
      library = { ...library, settings };
      persistence.changed("burst");
    },
    waitForConfiguration: async () => {}
  });
  function edit(volume: number) {
    library = { ...library, settings: { ...library.settings, micVirtualVolume: volume } };
    persistence.changed("continuous");
  }
  function rename(title: string) {
    const sound = { ...library.boards[0].sounds[0], title };
    library = { ...library, boards: [{ ...library.boards[0], sounds: [sound] }] };
    persistence.changed(soundEditMode({ title }));
  }
  return { persistence, queue, edit, rename, save, failure, current: () => library, replace: (next: typeof library) => { library = next; } };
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

  it("checkpoints an uninterrupted slider drag and saves the final keyboard input without release", async () => {
    vi.useFakeTimers();
    const { edit, current, save } = setup();
    for (let step = 1; step <= 30; step++) {
      edit(step / 100);
      await vi.advanceTimersByTimeAsync(33);
    }
    expect(save.mock.calls.map(([snapshot]) => snapshot.settings.micVirtualVolume)).toEqual([0.08, 0.16, 0.24]);
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledTimes(4);
    expect(save).toHaveBeenLastCalledWith(current());
  });

  it("coalesces checkpoints behind a slow disk but submits the final value on release", async () => {
    vi.useFakeTimers();
    const { edit, persistence, save, current } = setup();
    const disk = deferred<{ ok: boolean }>();
    save.mockReturnValueOnce(disk.promise);
    for (let step = 1; step <= 10; step++) {
      edit(step / 100);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(save).toHaveBeenCalledOnce();
    persistence.release();
    expect(save).toHaveBeenLastCalledWith(current());
    disk.resolve({ ok: true });
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("schedules toggles, reset and destructive trims promptly while sliders wait for release", () => {
    const defaults = getDefaultSoundEffects();
    const enabled = { ...defaults, pitchEnabled: true };
    expect(soundEditMode({ volume: 0.6 })).toBe("continuous");
    expect(soundEditMode({ effects: { ...enabled, pitchSemitones: 1 } }, enabled)).toBe("continuous");
    expect(soundEditMode({ effects: enabled }, defaults)).toBe("prompt");
    expect(soundEditMode({ effects: defaults }, enabled)).toBe("prompt");
    expect(soundEditMode({ trimStartSec: 0, mediaPath: "trimmed.wav" })).toBe("prompt");
  });

  it("lets a burst of toggles paint and saves promptly even when frames are suspended", async () => {
    vi.useFakeTimers();
    const { persistence, edit, current, save } = setup();
    edit(0.6);
    for (const loop of [true, false, true]) {
      current().boards[0].sounds[0].loop = loop;
      persistence.changed(soundEditMode({ loop }));
      await vi.advanceTimersByTimeAsync(15);
      persistence.release();
    }
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(80);
    expect(save).toHaveBeenCalledExactlyOnceWith(current());
  });

  it("saves the final typed title once, including when flushed before the timer", async () => {
    vi.useFakeTimers();
    const { persistence, rename, current, save } = setup();
    for (const letter of "Airhorn mega") {
      rename(current().boards[0].sounds[0].title + letter);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(save).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledExactlyOnceWith(current());
    rename("Final");
    void persistence.flush();
    expect(save).toHaveBeenLastCalledWith(current());
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("publishes a board switch immediately and checkpoints sustained volume commands", async () => {
    vi.useFakeTimers();
    const { persistence, queue, current, replace, save } = setup();
    persistence.initialize(current());
    const board = makeBoard(2);
    replace({ ...current(), boards: [...current().boards, board], activeBoardId: board.id });
    persistence.changed("board");
    expect(save).toHaveBeenCalledExactlyOnceWith(current());
    for (let i = 1; i <= 20; i++) {
      await queue.enqueue({ command: "volume.set", args: { bus: "micVirtual", value: i / 100 } });
      await vi.advanceTimersByTimeAsync(125);
    }
    expect(save).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledTimes(3);
    expect(save).toHaveBeenLastCalledWith(current());
  });

  it("saves 40 imports together and preserves concurrent edits and replacements during analysis", async () => {
    vi.useFakeTimers();
    const { persistence, save, current, replace } = setup();
    const sounds = Array.from({ length: 40 }, (_, i) => makeSound({ id: String(i), mediaPath: i + ".wav", duration: undefined }));
    current().boards[0].sounds = sounds;
    persistence.changed("import");
    const analysis = analyzeImport(sounds, async (sound) => {
      if (sound.id === "2") throw new Error("cannot decode");
      return { duration: 5, getChannelData: () => new Float32Array(48) } as unknown as AudioBuffer;
    });
    current().boards[0].sounds = sounds.map((sound, i) => i === 0 ? { ...sound, title: "Edited" }
      : i === 1 ? { ...sound, mediaPath: "new.wav" } : sound);
    replace((await analysis)(current()));
    persistence.changed("import");
    await persistence.flush();
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledExactlyOnceWith(current());
    const saved = save.mock.calls[0][0].boards[0].sounds;
    expect(saved[0]).toMatchObject({ title: "Edited", duration: 5 });
    expect(saved[1].duration).toBeUndefined();
    expect(saved[2].duration).toBeUndefined();
    expect(saved[39].waveform).toHaveLength(48);
  });

  it("still saves additions if media analysis never finishes", async () => {
    vi.useFakeTimers();
    const { persistence, save, current } = setup();
    persistence.changed("import");
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledExactlyOnceWith(current());
  });

  it("saves ready waveforms while another import is stalled and merges its late result", async () => {
    vi.useFakeTimers();
    const { persistence, save, current, replace } = setup();
    const sounds = ["short", "long"].map(id => makeSound({ id, mediaPath: id + ".wav", duration: undefined }));
    current().boards[0].sounds = sounds;
    persistence.changed("import");
    const slow = deferred<AudioBuffer>();
    const buffer = { duration: 5, getChannelData: () => new Float32Array(48) } as unknown as AudioBuffer;
    const commit = (apply: ApplyAnalysis) => {
      replace(apply(current()));
      void persistence.flush();
    };
    const analysis = analyzeImport(sounds, async sound => sound.id === "long" ? slow.promise : buffer, commit);
    await vi.advanceTimersByTimeAsync(2000);
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0][0].boards[0].sounds.map(sound => sound.duration)).toEqual([5, undefined]);
    slow.resolve(buffer);
    commit(await analysis);
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledTimes(2);
    expect(current().boards[0].sounds.map(sound => sound.duration)).toEqual([5, 5]);
  });

  it("flushes an acknowledged command on quit before its background timer", async () => {
    vi.useFakeTimers();
    const { persistence, queue, save, current } = setup();
    expect(await queue.enqueue({ command: "volume.set", args: { bus: "micVirtual", value: 0.37 } }))
      .toMatchObject({ ok: true, data: { value: 0.37 } });
    expect(save).not.toHaveBeenCalled();
    await persistence.flush();
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledExactlyOnceWith(current());
    expect(current().settings.micVirtualVolume).toBe(0.37);
  });

  it("waits for paint on a slow board and cancels scheduled work when flushed early", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("requestAnimationFrame", (paint: () => void) => setTimeout(paint, 200));
    vi.stubGlobal("cancelAnimationFrame", clearTimeout);
    const { persistence, rename, save } = setup();
    for (const title of ["A", "AB", "ABC"]) {
      rename(title);
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(save).not.toHaveBeenCalled();
    await persistence.flush();
    expect(save).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledOnce();
  });

  it("flushes on release and makes a following export wait for the same write", async () => {
    vi.useFakeTimers();
    const { persistence, edit, current, save } = setup();
    const disk = deferred<{ ok: boolean }>();
    save.mockReturnValueOnce(disk.promise);
    edit(0.4);
    persistence.release();
    const exported = vi.fn();
    const barrier = persistence.flush().then(exported);
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledExactlyOnceWith(current());
    expect(exported).not.toHaveBeenCalled();
    disk.resolve({ ok: true });
    await barrier;
    expect(exported).toHaveBeenCalledOnce();
  });

  it("acknowledges commands in order with a pending save and never retries an obsolete value", async () => {
    vi.useFakeTimers();
    const { persistence, queue, edit, save, current } = setup();
    const disk = deferred<{ ok: boolean }>();
    save.mockReturnValueOnce(disk.promise);
    edit(0.4);
    persistence.release();
    const adjust = () => queue.enqueue({ command: "volume.adjust", args: { bus: "micVirtual", delta: 0.1 } });
    expect(await Promise.all([adjust(), adjust()])).toMatchObject([
      { ok: true, data: { value: 0.5 } }, { ok: true, data: { value: 0.6 } }
    ]);
    expect(save).toHaveBeenCalledOnce();
    disk.reject(new Error("stalled write"));
    await vi.runAllTimersAsync();
    expect(save.mock.calls.map(([snapshot]) => snapshot.settings.micVirtualVolume)).toEqual([0.4, 0.6]);
    expect(current().settings.micVirtualVolume).toBe(0.6);
  });

  it("retries a failed save once and keeps it eligible for a later flush", async () => {
    vi.useFakeTimers();
    const { persistence, rename, save, failure, current } = setup();
    save.mockRejectedValueOnce(new Error("disk full")).mockResolvedValueOnce({ ok: false });
    rename("Retry me");
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledTimes(2);
    expect(failure).toHaveBeenCalledOnce();
    expect(await persistence.flush()).toEqual({ ok: true });
    expect(save).toHaveBeenLastCalledWith(current());
  });
});
