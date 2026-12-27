export function boardImportError(reason?: string) {
  if (reason === "damaged-file") return "The board file is damaged or incomplete";
  if (reason === "newer-version") return "Update SoundDeck to open this board file";
  if (reason === "file-too-large") return "The board file is too large to import";
  if (reason === "disk-full") return "Not enough disk space to import the board";
  return "Couldn't read the board file";
}

export function boardImportedMessage(replacedName: string, importedName: string, missing = 0) {
  const message = `${replacedName === importedName ? "Restored" : "Replaced board with"} ${importedName}`;
  return missing ? `${message}. ${missing} sound${missing === 1 ? " has" : "s have"} no audio file` : message;
}
