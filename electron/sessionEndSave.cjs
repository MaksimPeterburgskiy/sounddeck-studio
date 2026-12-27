const fs = require("node:fs");
const { randomUUID } = require("node:crypto");

// Windows can freeze the renderer before query-session-end and terminate
// the app before another async write. Only patch the last committed library
// when the normal writer is idle. Large files rely on periodic checkpoints.
function saveSessionAudio(file, settings, saveInProgress) {
  if (!settings || saveInProgress) return false;
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return false;
    const library = JSON.parse(fs.readFileSync(file, "utf8"));
    if (library.version !== 1 || !Array.isArray(library.boards)) return false;
    library.settings = settings;
    fs.writeFileSync(temporary, JSON.stringify(library), { flag: "wx" });
    fs.renameSync(temporary, file);
    return true;
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    console.warn("Could not save mixer settings at session end", error);
    return false;
  }
}

module.exports = { saveSessionAudio };
