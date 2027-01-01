const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { STARTUP_ARG, hasStartupArg } = require("./startupSettings.cjs");

const startupFileName = "com.sounddeck.studio-autostart.desktop";
const minimizedKey = "X-SoundDeck-StartMinimized=";

function linuxStartupExecutable(execPath, env) {
  const { APPIMAGE = "", APPDIR = "" } = env;
  // Child processes can inherit these variables from an unrelated AppImage.
  if (path.isAbsolute(APPIMAGE) && path.isAbsolute(APPDIR) && execPath.startsWith(path.resolve(APPDIR) + path.sep)) {
    return APPIMAGE;
  }
  return execPath;
}

function createLinuxStartup({ home, configHome, execPath }) {
  const config = path.isAbsolute(configHome || "") ? configHome : path.join(home, ".config");
  const directory = path.join(config, "autostart");
  const file = path.join(directory, startupFileName);

  function execLine() {
    if (!path.isAbsolute(execPath) || /[\u0000-\u001f\u007f]/.test(execPath)) throw new Error("Invalid startup executable path");
    // Exec is parsed first as a desktop-entry string, then as a quoted command.
    const quotedPath = execPath.replace(/["\x60$\\]/g, char => "\\" + char).replaceAll("\\", "\\\\").replaceAll("%", "%%");
    return 'Exec="' + quotedPath + '" ' + STARTUP_ARG;
  }

  async function get(argv) {
    let entry;
    try {
      entry = await fs.readFile(file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      entry = "";
    }
    const lines = entry.split(/\r?\n/).map(line => line.trim());
    const enabled = lines.includes(execLine()) &&
      !lines.includes("Hidden=true") && !lines.includes("X-GNOME-Autostart-enabled=false");
    const hideOnStartup = enabled && lines.includes(minimizedKey + "true");
    return { supported: true, enabled, hideOnStartup, wasOpenedAtLogin: hasStartupArg(argv) };
  }

  async function set(enabled, minimized) {
    if (!enabled) {
      await fs.rm(file, { force: true });
      return;
    }
    const contents = [
      "[Desktop Entry]",
      "Type=Application",
      "Name=SoundDeck Studio",
      execLine(),
      minimizedKey + minimized,
      "Icon=com.sounddeck.studio",
      "Terminal=false",
      ""
    ].join("\n");
    await fs.mkdir(directory, { recursive: true });
    const temporaryFile = path.join(directory, "." + randomUUID() + ".tmp");
    try {
      await fs.writeFile(temporaryFile, contents, { mode: 0o600, flag: "wx" });
      await fs.rename(temporaryFile, file);
    } finally {
      await fs.rm(temporaryFile, { force: true });
    }
  }

  return { get, set };
}

module.exports = { createLinuxStartup, linuxStartupExecutable };
