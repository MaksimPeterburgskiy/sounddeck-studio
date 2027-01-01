import { appendFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import linuxStartup from "./linuxStartup.cjs";

const { createLinuxStartup, linuxStartupExecutable } = linuxStartup;

it("uses the stable launcher only when this executable belongs to the AppImage", () => {
  const mount = path.join(os.tmpdir(), ".mount_SoundDeck");
  const image = path.join(os.homedir(), "Applications", "SoundDeck Studio.AppImage");
  const bundled = path.join(mount, "usr", "bin", "sounddeck-studio");
  const other = path.join(mount + "-other", "sounddeck-studio");
  const env = { APPDIR: mount, APPIMAGE: image };

  expect(linuxStartupExecutable(bundled, env)).toBe(image);
  expect(linuxStartupExecutable(other, env)).toBe(other);
  expect(linuxStartupExecutable(bundled, { ...env, APPIMAGE: "SoundDeck.AppImage" })).toBe(bundled);
  expect(linuxStartupExecutable(bundled, {})).toBe(bundled);
});

it("registers the packaged executable under XDG autostart and removes its own entry", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "sounddeck-startup-"));
  try {
    const configHome = path.join(home, "xdg");
    const execPath = path.join(home, "SoundDeck Studio").replaceAll("\\", "/");
    const startup = createLinuxStartup({ home, configHome, execPath });
    expect(await startup.get([])).toMatchObject({ enabled: false, hideOnStartup: false });

    await startup.set(true, false);
    const directory = path.join(configHome, "autostart");
    const [name] = await readdir(directory);
    const file = path.join(directory, name);
    expect(await readFile(file, "utf8")).toContain('Exec="' + execPath + '" --sounddeck-startup');

    await startup.set(true, true);
    expect(await startup.get(["--sounddeck-startup"])).toMatchObject({
      enabled: true, hideOnStartup: true, wasOpenedAtLogin: true
    });
    await appendFile(file, "X-GNOME-Autostart-enabled=false\n");
    expect(await startup.get([])).toMatchObject({ enabled: false });

    await startup.set(false, false);
    expect(await readdir(directory)).toEqual([]);
    expect(await startup.get([])).toMatchObject({ enabled: false, hideOnStartup: false });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
