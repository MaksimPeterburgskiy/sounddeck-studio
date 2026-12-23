const dismissalKey = (version: string) => `sounddeck:streamdeck:dismissed:${version}`;

export function isPluginUpdateDismissed(version: string): boolean {
  try { return localStorage.getItem(dismissalKey(version)) === "true"; } catch { return false; }
}

export function dismissPluginUpdate(version: string): void {
  try { localStorage.setItem(dismissalKey(version), "true"); } catch { /* Keep the current session dismissal if storage is unavailable. */ }
}

export function pluginInstallError(reason?: string): string {
  return reason === "no-handler" ? "Check that the Stream Deck app is installed and try again."
    : reason === "missing-file" ? "The plugin file is missing. Download it from the SoundDeck Studio releases page."
    : "Couldn’t open the plugin in Stream Deck.";
}
