import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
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
    const execPath = path.join(home, "SoundDeck 100%").replaceAll("\\", "/");
    const startup = createLinuxStartup({ home, configHome, execPath });
    expect(await startup.get([])).toMatchObject({ enabled: false, hideOnStartup: false });

    await startup.set(true, false);
    const directory = path.join(configHome, "autostart");
    const [name] = await readdir(directory);
    const file = path.join(directory, name);
    expect(await readFile(file, "utf8")).toContain(
      'TryExec=' + execPath + '\nExec="' + execPath.replaceAll("%", "%%") + '" --sounddeck-startup'
    );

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

const legacyBinary = "/usr/lib/sounddeck-studio/sounddeck-studio";
const legacyCommand = 'Exec="' + legacyBinary + '" --sounddeck-startup';
const launcher = "/usr/bin/sounddeck-studio";

async function nativeEntry(command, extra = "") {
  const home = await mkdtemp(path.join(os.tmpdir(), "sounddeck-startup-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const directory = path.join(home, ".config", "autostart");
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, "com.sounddeck.studio-autostart.desktop");
  const original = [
    "[Desktop Entry]", "Type=Application", "Name=SoundDeck Studio", command,
    "X-SoundDeck-StartMinimized=true", "Icon=com.sounddeck.studio", "Terminal=false", extra
  ].join("\n");
  await writeFile(file, original);
  const execPath = linuxStartupExecutable(legacyBinary, {});
  return { startup: createLinuxStartup({ home, execPath }), file, original };
}

it.each(["", "Hidden=true", "X-GNOME-Autostart-enabled=false"])(
  "upgrades the native login command and preserves desktop overrides (%s)", async (override) => {
    const { startup, file, original } = await nativeEntry(legacyCommand, override);
    const state = { enabled: !override, hideOnStartup: !override, wasOpenedAtLogin: true };
    expect(await startup.get(["--sounddeck-startup"])).toMatchObject(state);
    expect(await readFile(file, "utf8")).toBe(original.replace(
      legacyCommand, 'TryExec=' + launcher + '\nExec="' + launcher + '" --sounddeck-startup'
    ));
    expect(await startup.get([])).toMatchObject({ ...state, wasOpenedAtLogin: false });
  }
);

it("leaves customized login commands and guards alone", async () => {
  for (const command of [legacyCommand + " --custom", "TryExec=/custom/guard\n" + legacyCommand]) {
    const { startup, file, original } = await nativeEntry(command);
    await startup.get([]);
    expect(await readFile(file, "utf8")).toBe(original);
  }
});
