import { DEFAULT_SOUND_SETTINGS } from "./model";
import { NOISE_SUPPRESSION_UNLIMITED_DB } from "./noiseSuppressionModels";
import { CONTROL_DEFAULT_PORT } from "./controlProtocol";
import type { HotkeyBinding, MediaImportResult, SoundLibrary, UpdateChannel } from "../types";

const storageKey = "sounddeck-dev-library";

export function installDevBridge() {
  if (window.sounddeck) return;

  const preview = new URLSearchParams(window.location?.search ?? "").get("platform");
  const platform = preview === "win32" || preview === "darwin" || preview === "linux" ? preview : "unknown";
  window.sounddeck = {
    async loadLibrary() {
      const stored = localStorage.getItem(storageKey);
      if (stored) return JSON.parse(stored) as SoundLibrary;
      const createdAt = new Date().toISOString();
      return {
        version: 1,
        activeBoardId: "board-default",
        settings: {
          micPassthrough: false,
          micPassthroughAlwaysOn: false,
          echoCancellationEnabled: false,
          noiseSuppressionModel: "dfn3",
          noiseSuppressionEnabled: false,
          noiseSuppressionAttenuationDb: NOISE_SUPPRESSION_UNLIMITED_DB,
          micChain: [{ id: "noise-suppression", type: "noiseSuppression" }],
          soundboardToVirtualMic: false,
          monitorToHeadphones: true,
          monitorMicToHeadphones: false,
          micVirtualVolume: 1,
          micMonitorVolume: 1,
          soundboardVirtualVolume: 1,
          soundboardMonitorVolume: 1,
          micVirtualMuted: false,
          micMonitorMuted: false,
          soundboardVirtualMuted: false,
          soundboardMonitorMuted: false,
          monitorDeviceId: "",
          monitorDeviceLabel: "",
          virtualOutputDeviceId: "",
          virtualOutputMode: "managed",
          virtualBackend: platform === "win32" ? "windows-apo" : "manual",
          microphoneDeviceId: "",
          microphoneDeviceLabel: "",
          stopAllHotkey: "Ctrl+Alt+Space",
          cycleBoardsHotkey: "",
          hotkeysEnabled: true,
          toggleHotkeysHotkey: "",
          soundDefaults: { ...DEFAULT_SOUND_SETTINGS }
        },
        boards: [{ id: "board-default", name: "Main Board", color: "#1db7a6", icon: "zap", createdAt, updatedAt: createdAt, sounds: [] }]
      };
    },
    onLibraryFlush() {
      return () => undefined;
    },
    async saveLibrary(library: SoundLibrary) {
      localStorage.setItem(storageKey, JSON.stringify(library));
      return { ok: true };
    },
    async exportBoard() {
      return { ok: false, canceled: true };
    },
    async importBoard() {
      return { ok: false, canceled: true };
    },
    async revealLibrary() {
      return { ok: true };
    },
    async storeImage(image: string) {
      return image;
    },
    async importMedia(paths: string[]) {
      return paths.map((sourcePath): MediaImportResult => ({ ok: false, sourcePath, reason: "Run in Electron to import media" }));
    },
    async downloadMedia(urls: string[]) {
      return urls.map((url): MediaImportResult => ({ ok: false, sourcePath: url, sourceUrl: url, reason: "Run in Electron to download URL audio" }));
    },
    async cancelDownload() {
      return { ok: false };
    },
    async readMedia() {
      throw new Error("Run in Electron to read app-managed media");
    },
    async getMediaSize() {
      throw new Error("Run in Electron to read app-managed media");
    },
    async readMediaRange() {
      throw new Error("Run in Electron to read app-managed media");
    },
    onCableCaptureDemand(_outputLabel, callback) {
      callback(null);
      return () => {};
    },
    async syncLinuxAudio() { return { message: "Open the Linux app to set up SoundDeck Mic." }; },
    onLinuxAudioChange: () => () => {},
    async selectLinuxMonitor() { return undefined; },
    async sendLinuxMix() {},
    async getWindowsAudio() {
      return { backend: "windows-apo", endpointId: "", microphones: [], references: [], setupAvailable: false,
        cableInstalled: false, armed: false, otherUser: false, message: "Open the installed Windows app to set up your microphone." };
    },
    async changeWindowsAudio() {
      return { ok: false, message: "Audio setup requires the installed Windows app." };
    },
    async configureDirectMic(config) {
      return { endpointId: config.endpointId, listening: false, state: config.active ? "unavailable" : "off", echoCancellation: "disabled" };
    },
    async setCableFilterTimers() {},
    onEffectsChoice: () => () => {},
    directReport: async () => null,
    directReporting: async () => null,
    cancelEffectsChoice: async () => false,
    onDirectMicStatus: () => () => {},
    onDirectMicAudio: () => () => {},
    sendDirectMicAudio() {},
    async getNoiseSuppressionAssets() {
      throw new Error("Noise suppression requires the Electron app");
    },
    async deleteMedia() {
      return { ok: true };
    },
    async cropMedia() {
      return { ok: false, reason: "Run in Electron to cut clips" };
    },
    async saveRecording() {
      return { ok: false, sourcePath: "", reason: "Run in Electron to save recordings" };
    },
    async registerHotkeys(bindings: HotkeyBinding[]) {
      return bindings.map((binding) => ({ ...binding, ok: true, reason: "" }));
    },
    async setHotkeyCapture() {
      return { ok: true };
    },
    async openExternal(url: string) {
      window.open(url, "_blank", "noopener,noreferrer");
      return { ok: true };
    },
    async getVersion() {
      return "dev";
    },
    hasPreloadMemory: () => false,
    getPlatformSync() {
      return platform;
    },
    async minimizeWindow() {
      // No window to control outside Electron.
    },
    async toggleMaximizeWindow() {
      // No window to control outside Electron.
    },
    async closeWindow() {
      // No window to control outside Electron.
    },
    async getWindowState() {
      return { maximized: false, fullscreen: false };
    },
    onWindowState() {
      return () => undefined;
    },
    async getCapabilities() {
      return {
        platform,
        managedVirtualBackend: "manual",
        managedVirtualMicAvailable: false,
        hotkeys: {
          advancedHookAvailable: false,
          globalShortcutFallbackAvailable: false,
          lastFailureReason: ""
        },
        updateChecksSupported: false,
        runAtStartupSupported: false,
        corsairAvailable: false
      };
    },
    async getStartupSettings() {
      return { supported: false, enabled: false, hideOnStartup: true, reason: "Run in Electron to manage startup settings" };
    },
    async setRunAtStartup() {
      return { ok: false, supported: false, enabled: false, hideOnStartup: true, reason: "Run in Electron to manage startup settings" };
    },
    getPathForFile(file: File) {
      return file.name;
    },
    onHotkeyRelease() {
      return () => undefined;
    },
    onHotkeyResults() {
      return () => undefined;
    },
    onHotkeyTrigger() {
      return () => undefined;
    },
    async getControlSettings() {
      return { enabled: false, port: CONTROL_DEFAULT_PORT, token: "", allowLan: false, listening: false, clients: [], error: null };
    },
    async installStreamDeckPlugin() {
      return { ok: false, reason: "missing-file" };
    },
    async getStreamDeckStatus() {
      return { bundledVersion: "", installed: false, source: "unknown", updateAvailable: false };
    },
    async setControlSettings() {
      return { ...await this.getControlSettings(), error: { code: "unavailable", message: "Run in Electron to use external control." } };
    },
    async regenerateControlToken() {
      return this.setControlSettings({});
    },
    async pushControlAudio() {
      return { ok: true };
    },
    async pushControlState() {
      return { ok: true };
    },
    async controlReady() {
      return { ok: true };
    },
    onControlStatus() {
      return () => undefined;
    },
    onControlCommand() {
      return () => undefined;
    },
    cancelPendingControlPlayback() {},
    async getCorsairStatus() {
      return "unavailable";
    },
    onCorsairStatus() {
      return () => undefined;
    },
    onCapturedHotkey() {
      return () => undefined;
    },
    async checkForUpdates() {
      // No updater in browser preview; let the renderer's timeout settle the status.
    },
    async installUpdate() {
      // No updater outside Electron.
    },
    async getUpdateChannel() {
      return { preference: null, installedChannel: "stable" as const };
    },
    async setUpdateChannel(channel: UpdateChannel) {
      return { preference: channel, installedChannel: "stable" as const };
    },
    onUpdateStatus() {
      return () => undefined;
    }
  };
}
