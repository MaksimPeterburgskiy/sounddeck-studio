const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { STARTUP_ARG, hasStartupArg } = require("./startupSettings.cjs");

const startupFileName = "com.sounddeck.studio-autostart.desktop";
const minimizedKey = "X-SoundDeck-StartMinimized=";
const packagedBinary = "/usr/lib/sounddeck-studio/sounddeck-studio";
const packagedLauncher = "/usr/bin/sounddeck-studio";

function linuxStartupExecutable(execPath, env) {
  // Electron resolves the native packages' launcher symlink to the private binary.
  if (execPath === packagedBinary) return packagedLauncher;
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

  function execLine(executable = execPath) {
    if (!path.isAbsolute(executable) || /[\u0000-\u001f\u007f]/.test(executable)) throw new Error("Invalid startup executable path");
    // Exec is parsed first as a desktop-entry string, then as a quoted command.
    const quotedPath = executable.replace(/["\x60$\\]/g, char => "\\" + char).replaceAll("\\", "\\\\").replaceAll("%", "%%");
    return 'Exec="' + quotedPath + '" ' + STARTUP_ARG;
  }

  // TryExec is a path, without command quoting, arguments or field codes.
  const tryExec = "TryExec=" + execPath.replaceAll("\\", "\\\\");

  async function migrateLegacyEntry(entry, lines) {
    // Only repair our single desktop entry. Keep any desktop-specific overrides
    // (including disabled flags) and leave custom commands and guards alone.
    if (!lines.includes("[Desktop Entry]") || lines.filter(line => line.startsWith("[")).length !== 1 ||
        lines.filter(line => /^(Try)?Exec\s*=/.test(line)).length !== 1 ||
        !lines.some(line => line === minimizedKey + "true" || line === minimizedKey + "false")) return;

    const newline = entry.includes("\r\n") ? "\r\n" : "\n";
    const updated = entry.split(/\r?\n/);
    updated.splice(lines.indexOf(execLine(packagedBinary)), 1, tryExec, execLine());
    await writeEntry(updated.join(newline), entry);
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
    const legacy = execPath === packagedLauncher && lines.includes(execLine(packagedBinary));
    // A read-only entry still describes this login launch if the upgrade fails.
    if (legacy) await migrateLegacyEntry(entry, lines).catch(() => {});
    const enabled = (legacy || lines.includes(execLine())) &&
      !lines.some(line => /^(Hidden\s*=\s*true|X-GNOME-Autostart-enabled\s*=\s*false)$/.test(line));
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
      tryExec,
      execLine(),
      minimizedKey + minimized,
      "Icon=com.sounddeck.studio",
      "Terminal=false",
      ""
    ].join("\n");
    await fs.mkdir(directory, { recursive: true });
    await writeEntry(contents);
  }

  async function writeEntry(contents, previous) {
    const temporaryFile = path.join(directory, "." + randomUUID() + ".tmp");
    try {
      await fs.writeFile(temporaryFile, contents, { mode: 0o600, flag: "wx" });
      // Recheck before migrating in case the user changed or removed the entry.
      if (previous !== undefined && (!(await fs.lstat(file)).isFile() || await fs.readFile(file, "utf8") !== previous)) return;
      await fs.rename(temporaryFile, file);
    } finally {
      await fs.rm(temporaryFile, { force: true });
    }
  }

  return { get, set };
}

module.exports = { createLinuxStartup, linuxStartupExecutable };
