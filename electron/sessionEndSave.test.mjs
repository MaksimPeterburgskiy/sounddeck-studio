import { mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import sessionEndSave from "./sessionEndSave.cjs";

const { saveSessionAudio } = sessionEndSave;

it("preserves committed boards and only patches mixer settings when the writer is idle", ({ onTestFinished }) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sounddeck-session-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "library.json");
  const library = { version: 1, boards: [{ id: "a", sounds: [{ title: "Saved" }] }], settings: { soundboardMonitorVolume: 1 } };
  const settings = { soundboardMonitorVolume: 0.38 };
  writeFileSync(file, JSON.stringify(library));
  expect(saveSessionAudio(file, settings, Promise.resolve())).toBe(false);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(library);
  expect(saveSessionAudio(file, settings)).toBe(true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...library, settings });
  expect(readdirSync(dir)).toEqual(["library.json"]);

  // A large image library must not block the Windows shutdown message.
  truncateSync(file, 5 * 1024 * 1024);
  expect(saveSessionAudio(file, settings)).toBe(false);
});
