const { app, BrowserWindow, Menu, Tray, nativeImage, ipcMain, dialog, shell, systemPreferences, powerMonitor } = require("electron");
const path = require("node:path");
const fs = require("node:fs/promises");
const { renameSync } = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const crypto = require("node:crypto");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { loadNoiseSuppressionAssets } = require("./noiseSuppression.cjs");
const { NOISE_SUPPRESSION_UNLIMITED_DB } = require("./controlSettingValues.cjs");
const { createCorsairBridge, createCorsairPressTracker, isCorsairSupportedPlatform, isGKeyAccelerator } = require("./corsair.cjs");
const { createExternalControlBridge, launcherPath } = require("./externalControl.cjs");
const { createStreamDeckInstaller } = require("./streamdeckInstall.cjs");
const { createControlRenderer } = require("./controlRenderer.cjs");
const { createLibrarySaveQueue, createAtomicLibrarySave } = require("./librarySaveQueue.cjs");
const { createBoardArchive } = require("./boardArchive.cjs");
const { createSoundImages } = require("./soundImages.cjs");
const { createHotkeyEngine, isSameHotkeyTarget } = require("./hotkeys.cjs");
const { buildCropArgs } = require("./ffmpegArgs.cjs");
const {
  packagedNativeToolPath,
  developmentNativeToolCandidates
} = require("./nativeTools.cjs");
const { shouldDetachProcessTree, terminateProcessTree } = require("./processTree.cjs");
const { ytDlpRuntimeOptions } = require("./ytDlpRuntime.cjs");
const { createUrlImporter } = require("./urlImport.cjs");
const { createMacTrayTemplateImage, MAC_TRAY_ICON_FILENAME } = require("./trayIcon.cjs");
const { createShutdownLifecycle, registerWindowShutdown } = require("./shutdownLifecycle.cjs");
const { saveSessionAudio } = require("./sessionEndSave.cjs");
const { createUpdateInstallLifecycle } = require("./updateInstallLifecycle.cjs");
const { createDirectMic } = require("./directMic.cjs");
const { createWindowsAudio } = require("./windowsAudio.cjs");
const { createCableCaptureDemandSupervisor } = require("./cableCaptureDemand.cjs");
const { installedChannel, isStalePayload, normalizeChannelPreference, requireWindowsAudioSupport, resolveUpdaterFlags } = require("./updateChannel.cjs");
const { getWindowsStartupState, hasStartupArg, hasExternalLaunchArg, shouldStartHidden, startupLoginItemOptions, STARTUP_ARG, WINDOWS_STARTUP_NAME } = require("./startupSettings.cjs");
const { createLinuxStartup, linuxStartupExecutable } = require("./linuxStartup.cjs");
const {
  sanitizeName,
  inferMime,
  allowedAudioExtensions,
  safeAudioExtension,
  isHttpUrl,
  isInsideMediaRoot,
  MAX_RANGE_BYTES,
  readFileRange,
  toArrayBuffer
} = require("./mediaFiles.cjs");
const {
  rendererPolicy,
  isTrustedIpcSender,
  installNavigationGuards,
  isAllowedExternalUrl
} = require("./security.cjs");

if (process.platform === "win32") {
  // Chromium can defer AudioWorklet port messages until the next paint
  // after a click. That can exceed Direct's 45 ms audio return budget.
  const disabled = app.commandLine.getSwitchValue("disable-features");
  app.commandLine.appendSwitch("disable-features", [disabled, "DeferRendererTasksAfterInput"].filter(Boolean).join(","));
}

const isDev = !app.isPackaged;
if (process.platform === "linux" && app.isPackaged) app.setDesktopName("com.sounddeck.studio.desktop");
const builtIndex = path.join(__dirname, "../dist/index.html");
const devServerUrl = process.env.VITE_DEV_SERVER_URL || "http://127.0.0.1:5173";
let trustedRendererPolicy;
if (isDev && process.env.SOUNDDECK_USER_DATA) app.setPath("userData", process.env.SOUNDDECK_USER_DATA);

const ownsInstanceLock = app.requestSingleInstanceLock();
const linuxLaunch = process.platform === "linux" && app.isPackaged ? require("./linuxUpdate.cjs").takeLaunch() : null;
const updateChecksSupported = process.platform === "linux" ? Boolean(linuxLaunch) : app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR;
const linuxReady = linuxLaunch && Promise.withResolvers();
if (!ownsInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    if (hasExternalLaunchArg(argv)) {
      const state = externalControl.getState();
      if (!state.enabled || !state.listening || state.error) showMainWindow();
      return;
    }
    if (!hasStartupArg(argv)) {
      showMainWindow();
      return;
    }
    if (process.platform === "linux") return;
    void readStartupPreferences()
      .then((preferences) => {
        if (!preferences.hideOnStartup) showMainWindow();
      })
      .catch(() => undefined);
  });
}

let mainWindow;
let controlRendererReady = false;
let controlRendererToken = null;
let tray;
let isQuitting = false;
let allowWindowCloseForUpdate = false;
let pendingShowMainWindow = false;
let corsairBindings = new Map();
let hotkeyCaptureActive = false;
let updateCheckTimer;
const registerIpcHandler = ipcMain.handle.bind(ipcMain);

const WINDOWS_LEGACY_STARTUP_NAMES = ["com.sounddeck.studio", "sounddeck-studio"];

function sendToMainWindow(channel, payload) {
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  const webContents = window.webContents;
  if (!webContents || webContents.isDestroyed()) return;
  webContents.send(channel, payload);
}

function handleTrustedIpc(channel, handler) {
  registerIpcHandler(channel, (event, ...args) => {
    const trustedWebContents = mainWindow?.isDestroyed() ? null : mainWindow?.webContents;
    if (!isTrustedIpcSender(event, trustedWebContents, trustedRendererPolicy)) {
      throw new Error("Untrusted IPC sender");
    }
    return handler(event, ...args);
  });
}

const hotkeyPresses = new Map();

function triggerHotkey(binding, pressToken) {
  if (!pressToken) {
    sendToMainWindow("hotkey-trigger", binding);
    return;
  }
  const event = { ...binding, pressId: crypto.randomUUID() };
  hotkeyPresses.set(pressToken, event);
  sendToMainWindow("hotkey-trigger", event);
}

function releaseHotkey(_binding, pressToken) {
  const event = hotkeyPresses.get(pressToken);
  if (!event) return;
  hotkeyPresses.delete(pressToken);
  sendToMainWindow("hotkey-release", event);
}

const createPlatformHotkeys = process.platform === "linux" ? require("./linuxHotkeys.cjs").createLinuxHotkeys : createHotkeyEngine;
const hotkeyEngine = createPlatformHotkeys({
  onTrigger: triggerHotkey,
  onRelease: releaseHotkey,
  onCapture: (key) => sendToMainWindow("hotkey-captured", key),
  onResults: (results) => sendToMainWindow("hotkeys:results", results)
});
const corsairPressTracker = createCorsairPressTracker({ onTrigger: triggerHotkey, onRelease: releaseHotkey, isSameTarget: isSameHotkeyTarget });

const corsair = createCorsairBridge({
  onKey: (key, isPressed) => {
    if (isPressed) sendToMainWindow("hotkey-captured", key);
    corsairPressTracker.onKey(key, isPressed);
  },
  onStateChange: (state) => {
    corsairPressTracker.onStateChange(state);
    sendToMainWindow("corsair-status", state);
  }
});

// Readiness is owned by control:ready; this helper only tracks command replies.
const controlRenderer = createControlRenderer({ send: (message) => sendToMainWindow("control-command", message) });

let linuxAudio;

function resetControlRenderer(restoreMic = false) {
  linuxAudio?.close();
  hotkeyCaptureActive = false;
  hotkeyEngine.setSuspended(false);
  corsairPressTracker.setSuspended(false);
  controlRendererReady = false;
  controlRendererToken = null;
  pendingSessionAudio = undefined;
  controlRenderer.cancelPending();
  externalControl.setDocument(null);
  cableCaptureDemandSupervisor.setEndpoint(null);
  directMic.setCableFilterTimers(false);
  queuedMicInputs = 0;
  return windowsAudio.reset(restoreMic);
}

const externalControl = createExternalControlBridge({
  userData: app.getPath("userData"),
  appVersion: app.getVersion(),
  appPath: linuxLaunch?.launcher || launcherPath(process.execPath, process.platform, app.isPackaged, process.env),
  onStateChange: (state) => sendToMainWindow("control-status", state),
  readImage: (image) => soundImages.read(image),
  onCommand: ({ command, args }, signal, deadlineSignal) => {
    if (hotkeyCaptureActive && command !== "sound.release") return { ok: false, code: "busy" };
    if (!controlRendererReady || !mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return { ok: false, code: "unavailable" };
    if (command === "sound.play" || command === "sound.press" || command.startsWith("setting.") || command.startsWith("volume.")) return controlRenderer.dispatch({ command, args }, signal, deadlineSignal);
    // Marked external so the renderer's "hotkeys off" switch doesn't swallow it.
    const binding = { accelerator: "", external: true };
    if (command === "playback.stopAll") binding.type = "stop-all";
    else if (command === "board.activate") Object.assign(binding, { type: "board", boardId: args.boardId });
    else {
      sendToMainWindow("control-command", { command, args });
      return { ok: true };
    }
    sendToMainWindow("hotkey-trigger", binding);
    return { ok: true };
  }
});

const boardArchive = createBoardArchive({ root: appRoot(), mediaRoot: mediaRoot(), libraryFile: libraryFile() });
let micRestoration;
let quittingDocument;
const shutdownLifecycle = createShutdownLifecycle({
  onShutdown: (reason) => {
    isQuitting = true;
    hotkeyCaptureActive = false;
    // An intentional exit releases the original mic, including during a
    // call. Updates, crashes and renderer reloads must preserve the latch.
    const restore = !allowWindowCloseForUpdate && (reason === "quit" || reason === "session-end");
    // The current document can still flush its last edit during beforeunload.
    quittingDocument = controlRendererToken;
    micRestoration = resetControlRenderer(restore);
    hotkeyEngine.stop();
    corsairPressTracker.releaseAll();
    corsair.stop();
    void externalControl.stop();
    boardArchive.cancel();
    if (updateCheckTimer) {
      clearInterval(updateCheckTimer);
      updateCheckTimer = undefined;
    }
    if (tray) {
      tray.destroy();
      tray = undefined;
    }
  },
  onError: (error) => console.error("Shutdown cleanup failed:", error)
});

const cableCaptureDemandSupervisor = createCableCaptureDemandSupervisor({
  appIsPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  platform: process.platform,
  repoRoot: path.join(__dirname, ".."),
  onDemand: (label, demand) => sendToMainWindow("audio:cableCaptureDemand", { label, demand }),
  trackChild: (child) => shutdownLifecycle.trackChild(child)
});

let queuedMicInputs = 0;
const audioHost = app.isPackaged
  ? path.join(process.resourcesPath, "native-tools", "SoundDeckHost.exe")
  : path.join(__dirname, "..", "tmp", "native-tools", "win32-x64", "SoundDeckHost.exe");
const directMic = createDirectMic({
  timerHost: audioHost,
  rendererPid: () => {
    if (!controlRendererToken || !mainWindow || mainWindow.isDestroyed()) return 0;
    const contents = mainWindow.webContents;
    return contents.isDestroyed() ? 0 : contents.getOSProcessId();
  },
  onStatus: (status) => {
    if (controlRendererToken) sendToMainWindow("audio:directStatus", status);
  },
  onAudio: (packet) => {
    if (!controlRendererToken || queuedMicInputs >= 8) return false;
    queuedMicInputs++;
    sendToMainWindow("audio:directInput", packet);
    return true;
  }
});
const windowsAudio = createWindowsAudio({
  platform: process.platform, arch: process.arch, portable: Boolean(process.env.PORTABLE_EXECUTABLE_DIR),
  development: !app.isPackaged,
  executable: audioHost,
  direct: directMic,
  reportOptions: {
    app: app.getVersion(), windows: Number(os.release().split(".")[2]),
    endpoint: app.isPackaged ? require("../package.json").directReportUrl : undefined,
    readSettings: readAppSettings, updateSettings: updateAppSettings
  },
  onEffectsChoice: (endpointId) => sendToMainWindow("audio:effectsChoice", endpointId)
});

const updateInstallLifecycle = createUpdateInstallLifecycle({
  setWindowCloseAllowed: (value) => { allowWindowCloseForUpdate = value; },
  isShuttingDown: () => shutdownLifecycle.isShuttingDown()
});

function appRoot() {
  return path.join(app.getPath("userData"), "library");
}

function libraryFile() {
  return path.join(appRoot(), "library.json");
}

function appSettingsFile() {
  return path.join(appRoot(), "app-settings.json");
}

function mediaRoot() {
  return path.join(appRoot(), "media");
}

const soundImages = createSoundImages(path.join(appRoot(), "images"), { onAvailable: externalControl.imageAvailable });

function bundledYtDlpCandidates() {
  if (app.isPackaged) {
    return [packagedNativeToolPath({
      resourcesPath: process.resourcesPath,
      platform: process.platform,
      arch: process.arch,
      tool: "yt-dlp"
    })].filter(Boolean);
  }
  return developmentNativeToolCandidates({
    repoRoot: path.join(__dirname, ".."),
    platform: process.platform,
    arch: process.arch,
    tool: "yt-dlp"
  });
}

function bundledFfmpegPath() {
  if (app.isPackaged) {
    return packagedNativeToolPath({
      resourcesPath: process.resourcesPath,
      platform: process.platform,
      arch: process.arch,
      tool: "ffmpeg"
    });
  }
  return developmentNativeToolCandidates({
    repoRoot: path.join(__dirname, ".."),
    platform: process.platform,
    arch: process.arch,
    tool: "ffmpeg"
  })[0] || "ffmpeg";
}

function sounddeckPlatform() {
  if (process.platform === "win32" || process.platform === "darwin" || process.platform === "linux") return process.platform;
  return "unknown";
}

function managedVirtualBackend() {
  if (process.platform === "darwin") return "macos-bundled-blackhole";
  if (process.platform === "linux") return "linux-managed-pactl";
  if (process.platform === "win32") return "windows-apo";
  return "manual";
}

function macOSHotkeyPermissionHelpUrl() {
  return "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent";
}

function appCapabilities() {
  const hotkeyStatus = hotkeyEngine.getStatus?.() || {};
  const macAccessibilityTrusted = process.platform === "darwin" && systemPreferences?.isTrustedAccessibilityClient
    ? systemPreferences.isTrustedAccessibilityClient(false)
    : true;
  const lastFailureReason = process.platform === "darwin" && !macAccessibilityTrusted
    ? "macos-input-monitoring-permission"
    : hotkeyStatus.lastFailureReason || "";
  return {
    platform: sounddeckPlatform(),
    managedVirtualBackend: managedVirtualBackend(),
    managedVirtualMicAvailable: process.platform === "win32" || process.platform === "darwin" || process.platform === "linux",
    runAtStartupSupported: startupSettingsSupported(),
    hotkeys: {
      desktopPortal: Boolean(hotkeyStatus.desktopPortal),
      advancedHookAvailable: Boolean(hotkeyStatus.advancedHookAvailable),
      globalShortcutFallbackAvailable: Boolean(hotkeyStatus.globalShortcutFallbackAvailable),
      lastFailureReason,
      ...(process.platform === "darwin" ? { permissionHelpUrl: macOSHotkeyPermissionHelpUrl() } : {})
    },
    updateChecksSupported,
    corsairAvailable: isCorsairSupportedPlatform()
  };
}

const linuxStartup = process.platform === "linux" && app.isPackaged && !process.env.FLATPAK_ID ? createLinuxStartup({
  home: app.getPath("home"),
  configHome: process.env.XDG_CONFIG_HOME,
  execPath: linuxLaunch?.launcher || linuxStartupExecutable(process.execPath, process.env)
}) : null;

function startupSettingsSupported() {
  if (process.platform === "win32" && process.env.PORTABLE_EXECUTABLE_DIR) return false;
  return Boolean(linuxStartup) || process.platform === "darwin" || process.platform === "win32";
}

function startupUnsupportedReason() {
  if (process.platform === "win32" && process.env.PORTABLE_EXECUTABLE_DIR) return "portable-build";
  return "unsupported-platform";
}

function startupLoginItemQueryOptions() {
  if (process.platform !== "win32") return {};
  return {
    path: process.execPath,
    args: [STARTUP_ARG]
  };
}

function clearLegacyWindowsStartupItems() {
  if (process.platform !== "win32") return;
  for (const name of WINDOWS_LEGACY_STARTUP_NAMES) {
    app.setLoginItemSettings({ openAtLogin: false, enabled: false, name });
  }
}

function clearWindowsStartupItems() {
  if (process.platform !== "win32") return;
  app.setLoginItemSettings(startupLoginItemOptions(false));
  app.setLoginItemSettings({ openAtLogin: false, enabled: false, name: WINDOWS_STARTUP_NAME });
  app.setLoginItemSettings({ openAtLogin: false, enabled: false, name: WINDOWS_STARTUP_NAME, path: process.execPath });
  app.setLoginItemSettings({ openAtLogin: false, enabled: false, path: process.execPath });
  clearLegacyWindowsStartupItems();
}

function setWindowsStartupItem(openAtLogin, approved = openAtLogin) {
  app.setLoginItemSettings({
    ...startupLoginItemOptions(openAtLogin),
    enabled: Boolean(approved)
  });
}

function windowsStartupState(settings) {
  return getWindowsStartupState(settings, {
    name: WINDOWS_STARTUP_NAME,
    executablePath: process.execPath
  });
}

let appSettingsWriteQueue = Promise.resolve();

async function readAppSettingsFile() {
  try {
    return JSON.parse(await fs.readFile(appSettingsFile(), "utf8"));
  } catch {
    return {};
  }
}

async function readAppSettings() {
  await appSettingsWriteQueue;
  return readAppSettingsFile();
}

async function updateAppSettings(update) {
  const pendingWrite = appSettingsWriteQueue.then(async () => {
    await fs.mkdir(appRoot(), { recursive: true });
    const current = await readAppSettingsFile();
    await fs.writeFile(appSettingsFile(), JSON.stringify(update(current), null, 2));
  });
  appSettingsWriteQueue = pendingWrite.catch(() => undefined);
  return pendingWrite;
}

async function readStartupPreferences() {
  const settings = await readAppSettings();
  return {
    hideOnStartup: settings?.startup?.hideOnStartup !== false,
    runAtStartup: typeof settings?.startup?.runAtStartup === "boolean" ? settings.startup.runAtStartup : undefined
  };
}

async function writeStartupPreferences(preferences) {
  await updateAppSettings((current) => {
    const startup = { ...(current.startup || {}), ...preferences };
    return { ...current, startup };
  });
}

async function readUpdateChannelPreference() {
  const settings = await readAppSettings();
  return normalizeChannelPreference(settings?.updates?.channel);
}

async function writeUpdateChannelPreference(channel) {
  await updateAppSettings((current) => {
    const updates = { ...(current.updates || {}), channel };
    return { ...current, updates };
  });
}

async function getStartupSettings(argv = process.argv) {
  if (process.platform === "linux") {
    if (!linuxStartup) return {
      supported: false, enabled: false, hideOnStartup: false,
      reason: process.env.FLATPAK_ID ? "flatpak-build" : "unpackaged-build"
    };
    try {
      return await linuxStartup.get(argv);
    } catch (error) {
      return { supported: true, enabled: false, hideOnStartup: false, reason: error?.message || "startup-settings-unavailable" };
    }
  }
  const preferences = await readStartupPreferences();
  if (!startupSettingsSupported()) {
    return { supported: false, enabled: false, hideOnStartup: preferences.hideOnStartup, reason: startupUnsupportedReason() };
  }
  try {
    const queryOptions = startupLoginItemQueryOptions();
    let settings = app.getLoginItemSettings(queryOptions);
    let windowsState = process.platform === "win32" ? windowsStartupState(settings) : null;
    if (process.platform === "win32" && preferences.runAtStartup !== false && !settings.openAtLogin && windowsState?.approved) {
      app.setLoginItemSettings(startupLoginItemOptions(true));
      clearLegacyWindowsStartupItems();
      settings = app.getLoginItemSettings(queryOptions);
      windowsState = windowsStartupState(settings);
    }
    const isStartupLaunch = hasStartupArg(argv);
    const wasOpenedAtLogin = Boolean(settings.wasOpenedAtLogin || isStartupLaunch);
    const status = process.platform === "win32" ? windowsState?.status : settings.status;
    return {
      supported: true,
      enabled: preferences.runAtStartup === false
        ? false
        : process.platform === "win32" ? Boolean(windowsState?.registered) : Boolean(settings.openAtLogin),
      hideOnStartup: preferences.hideOnStartup,
      wasOpenedAtLogin,
      wasOpenedAsHidden: Boolean(wasOpenedAtLogin && preferences.hideOnStartup),
      ...(typeof status === "string" ? { status } : {})
    };
  } catch (error) {
    return { supported: false, enabled: false, hideOnStartup: preferences.hideOnStartup, reason: error?.message || "startup-settings-unavailable" };
  }
}

// Reads the source stream's native sample rate from ffmpeg's banner (printed to stderr).
// decodeAudioData in the renderer resamples to the AudioContext rate, so the renderer's
// buffer rate is unreliable for baking speed; the file's own rate is what ffmpeg decodes at.
function probeAudioSampleRate(ffmpeg, input) {
  return new Promise((resolve) => {
    let stderr = "";
    const child = spawn(ffmpeg, ["-hide_banner", "-i", input], { windowsHide: true });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 16000) stderr = stderr.slice(-16000);
    });
    child.on("error", () => resolve(0));
    child.on("close", () => {
      const match = stderr.match(/(\d{3,6})\s*Hz/);
      resolve(match ? Number(match[1]) : 0);
    });
    shutdownLifecycle.trackChild(child);
  });
}

let libraryInitialization;

function ensureLibrary() {
  if (!libraryInitialization) {
    libraryInitialization = initializeLibrary().finally(() => { libraryInitialization = undefined; });
  }
  return libraryInitialization;
}

async function initializeLibrary() {
  await fs.mkdir(mediaRoot(), { recursive: true });
  try {
    await fs.access(libraryFile());
  } catch {
    const now = new Date().toISOString();
    await fs.writeFile(
      libraryFile(),
      JSON.stringify({
        version: 1,
        activeBoardId: "board-default",
        settings: {
          micPassthrough: false,
          micPassthroughAlwaysOn: false,
          echoCancellationEnabled: false,
          noiseSuppressionModel: "dfn3",
          noiseSuppressionEnabled: false,
          noiseSuppressionAttenuationDb: NOISE_SUPPRESSION_UNLIMITED_DB,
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
          virtualBackend: managedVirtualBackend(),
          microphoneDeviceId: "",
          microphoneDeviceLabel: "",
          stopAllHotkey: "Ctrl+Alt+Space",
          cycleBoardsHotkey: "",
          hotkeysEnabled: true,
          toggleHotkeysHotkey: ""
        },
        boards: [
          {
            id: "board-default",
            name: "Main Board",
            color: "#1db7a6",
            icon: "zap",
            createdAt: now,
            updatedAt: now,
            sounds: []
          }
        ]
      }, null, 2)
    );
  }
}

async function readJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, "utf8"));
}

async function fileExists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function importMediaPaths(filePaths, storeFile = fs.copyFile) {
  await ensureLibrary();
  const allowed = allowedAudioExtensions();
  const imported = [];
  for (const sourcePath of filePaths) {
    try {
      const stat = await fs.stat(sourcePath);
      if (!stat.isFile()) continue;
      const ext = path.extname(sourcePath).toLowerCase();
      if (!allowed.has(ext)) {
        imported.push({ ok: false, sourcePath, reason: "unsupported-format" });
        continue;
      }
      const id = crypto.randomUUID();
      const baseName = sanitizeName(path.basename(sourcePath, ext));
      const storedName = `${id}${ext}`;
      const dest = path.join(mediaRoot(), storedName);
      await storeFile(sourcePath, dest);
      imported.push({
        ok: true,
        id,
        title: baseName,
        sourcePath,
        mediaPath: dest,
        storedName,
        ext,
        mime: inferMime(ext),
        size: stat.size
      });
    } catch (error) {
      imported.push({ ok: false, sourcePath, reason: error?.message || "failed-to-import" });
    }
  }
  return imported;
}

function ytDlpCandidates(args) {
  const runtime = ytDlpRuntimeOptions(process.execPath);
  const ytDlpArgs = [...runtime.args, ...args];
  const bundledCandidates = bundledYtDlpCandidates().map((command) => ({ command, args: ytDlpArgs }));
  const developmentCandidates = process.platform === "win32"
    ? [
        { command: "yt-dlp.exe", args: ytDlpArgs },
        { command: "yt-dlp", args: ytDlpArgs },
        { command: "py", args: ["-m", "yt_dlp", ...ytDlpArgs] },
        { command: "python", args: ["-m", "yt_dlp", ...ytDlpArgs] }
      ]
    : [
        { command: "yt-dlp", args: ytDlpArgs },
        { command: "python3", args: ["-m", "yt_dlp", ...ytDlpArgs] },
        { command: "python", args: ["-m", "yt_dlp", ...ytDlpArgs] }
      ];
  return (app.isPackaged ? bundledCandidates : [...bundledCandidates, ...developmentCandidates])
    .map((candidate) => ({ ...candidate, env: runtime.env }));
}

const urlImporter = createUrlImporter({
  fs,
  spawn,
  tmpdir: () => os.tmpdir(),
  mediaRoot,
  candidates: ytDlpCandidates,
  startFailureGuidance: app.isPackaged
    ? "Reinstall SoundDeck Studio and try again."
    : "Set SOUNDDECK_YT_DLP_PATH or make sure yt-dlp is on PATH, then try again.",
  detached: shouldDetachProcessTree(),
  terminate: terminateProcessTree,
  trackChild: (child) => shutdownLifecycle.trackChild(child, { terminate: terminateProcessTree }),
  isShuttingDown: () => shutdownLifecycle.isShuttingDown(),
  prepare: ensureLibrary,
  importFiles: importMediaPaths,
  isAudioFile: (filePath) => allowedAudioExtensions().has(path.extname(filePath).toLowerCase()),
  isUrl: isHttpUrl
});

function canReachUrl(url, timeoutMs = 350) {
  return new Promise((resolve) => {
    const parsed = new URL(url);
    const client = parsed.protocol === "https:" ? https : http;
    const request = client.request(
      parsed,
      { method: "HEAD", timeout: timeoutMs },
      (response) => {
        response.resume();
        resolve(true);
      }
    );
    request.on("timeout", () => {
      request.destroy();
      resolve(false);
    });
    request.on("error", () => resolve(false));
    request.end();
  });
}

async function selectRendererTarget() {
  if (isDev) {
    if (await canReachUrl(devServerUrl)) {
      return {
        type: "url",
        value: devServerUrl,
        policy: rendererPolicy({ isPackaged: false, builtIndex, devServerUrl })
      };
    }
    if (await fileExists(builtIndex)) {
      return {
        type: "file",
        value: builtIndex,
        policy: rendererPolicy({ isPackaged: true, builtIndex, devServerUrl })
      };
    }
    throw new Error(`Renderer not available. Start Vite with "pnpm run dev" or build first with "pnpm run build". Tried ${devServerUrl} and ${builtIndex}.`);
  }

  return {
    type: "file",
    value: builtIndex,
    policy: rendererPolicy({ isPackaged: true, builtIndex, devServerUrl })
  };
}

async function loadRenderer(window, target) {
  if (target.type === "url") await window.loadURL(target.value);
  else await window.loadFile(target.value);
}

function trayIconPath() {
  const iconFile = process.platform === "win32" ? "icon.ico" : "icon.png";
  const devPath = process.platform === "win32"
    ? path.join(__dirname, "../build/icon.ico")
    : path.join(__dirname, "../docs/icon.png");
  return isDev ? devPath : path.join(process.resourcesPath, iconFile);
}

function macTrayIconPath() {
  const devPath = path.join(__dirname, "../build", MAC_TRAY_ICON_FILENAME);
  return isDev ? devPath : path.join(process.resourcesPath, MAC_TRAY_ICON_FILENAME);
}

function createMacTrayIcon() {
  const icon = nativeImage.createFromPath(macTrayIconPath());
  if (icon.isEmpty()) return createMacTrayTemplateImage(nativeImage);

  icon.setTemplateImage(true);
  return icon;
}

function createTrayIcon() {
  if (process.platform === "darwin") {
    return createMacTrayIcon();
  }

  const icon = nativeImage.createFromPath(trayIconPath());
  if (icon.isEmpty() || process.platform === "win32") return icon;

  return icon.resize({ width: 24, height: 24, quality: "best" });
}

// The renderer draws its own title bar, so the native one is hidden on every
// platform. macOS keeps its traffic lights (inset to sit inside the custom bar);
// Windows and Linux get caption buttons drawn by the renderer instead.
const TITLE_BAR_HEIGHT = 38;
const MAC_TRAFFIC_LIGHT_SIZE = 12;

function windowChromeOptions() {
  if (process.platform === "darwin") {
    return {
      titleBarStyle: "hidden",
      trafficLightPosition: { x: 16, y: Math.round((TITLE_BAR_HEIGHT - MAC_TRAFFIC_LIGHT_SIZE) / 2) }
    };
  }
  return { titleBarStyle: "hidden" };
}

function windowState(window) {
  if (!window || window.isDestroyed()) return { maximized: false, fullscreen: false };
  return { maximized: window.isMaximized(), fullscreen: window.isFullScreen() };
}

function withMainWindow(action) {
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  action(window);
}

function showMainWindow() {
  if (shutdownLifecycle.isShuttingDown()) return;
  if (mainWindow?.isDestroyed()) mainWindow = undefined;
  if (!mainWindow) {
    pendingShowMainWindow = true;
    return;
  }
  pendingShowMainWindow = false;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (shutdownLifecycle.isShuttingDown()) return;
  const icon = createTrayIcon();
  if (process.platform === "linux" && icon.isEmpty()) return;
  tray = new Tray(icon);
  tray.setToolTip("SoundDeck Studio");
  tray.setContextMenu(Menu.buildFromTemplate([
    {
      label: "Open SoundDeck Studio",
      click: () => showMainWindow()
    },
    { type: "separator" },
    {
      label: "Quit",
      click: () => {
        app.quit();
      }
    }
  ]));
  if (process.platform === "linux") tray.on("click", showMainWindow);
  tray.on("double-click", () => showMainWindow());
}

async function createWindow() {
  if (shutdownLifecycle.isShuttingDown()) return;
  const rendererTarget = await selectRendererTarget();
  trustedRendererPolicy = rendererTarget.policy;
  Menu.setApplicationMenu(null);
  const startupSettings = await getStartupSettings();
  if (shutdownLifecycle.isShuttingDown()) return;
  const startMinimized = process.platform === "linux" && !pendingShowMainWindow && startupSettings.enabled &&
    startupSettings.wasOpenedAtLogin && startupSettings.hideOnStartup;
  const startHidden = shouldStartHidden(startupSettings, pendingShowMainWindow) && !startMinimized;
  const window = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1040,
    minHeight: 700,
    show: !startHidden && !startMinimized,
    backgroundColor: "#101114",
    title: "SoundDeck Studio",
    ...(process.platform === "linux" ? { icon: trayIconPath() } : {}),
    ...windowChromeOptions(),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: process.platform === "linux",
      navigateOnDragDrop: false
    }
  });
  mainWindow = window;
  resetControlRenderer();
  const clearControlRendererState = () => {
    if (mainWindow === window) {
      quittingDocument = undefined;
      if (controlRendererToken) startupSnapshot = undefined;
      resetControlRenderer();
    }
  };
  window.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) clearControlRendererState();
  });
  window.webContents.on("did-navigate", () => {
    if (mainWindow !== window) return;
    controlRendererToken = crypto.randomUUID();
    externalControl.setDocument(controlRendererToken);
  });
  window.webContents.on("did-finish-load", () => {
    if (mainWindow === window && controlRendererToken) window.webContents.send("control-ready-token", controlRendererToken);
  });
  window.webContents.on("render-process-gone", clearControlRendererState);
  window.webContents.on("destroyed", clearControlRendererState);
  installNavigationGuards(window.webContents, rendererTarget.policy);

  if (isDev) {
    window.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      if (input.key === "F12" || (input.control && input.shift && input.key.toUpperCase() === "I")) {
        window.webContents.toggleDevTools();
        event.preventDefault();
      }
      if (input.control && input.key.toUpperCase() === "R") {
        window.webContents.reload();
        event.preventDefault();
      }
    });
  }

  // Electron skips app-level quit events during Windows shutdown and logout.
  // Ask early, while Windows is still querying applications. A session end
  // cannot be delayed, and a normal close may only hide the window.
  const flushSession = () => {
    requestLibraryFlush();
    if (saveSessionAudio(libraryFile(), pendingSessionAudio, lastLibrarySave)) pendingSessionAudio = undefined;
  };
  window.on("query-session-end", flushSession);
  window.on("session-end", flushSession);
  registerWindowShutdown(window, shutdownLifecycle);
  window.on("close", (event) => {
    requestLibraryFlush();
    if (isQuitting || allowWindowCloseForUpdate) return;
    event.preventDefault();
    // Some Linux desktops have no notification area. Minimize still keeps a taskbar entry.
    if (process.platform === "linux") setTimeout(() => app.quit(), 0);
    else window.hide();
  });
  window.on("closed", () => {
    if (mainWindow === window) {
      resetControlRenderer();
      mainWindow = undefined;
    }
  });
  for (const eventName of ["maximize", "unmaximize", "enter-full-screen", "leave-full-screen"]) {
    window.on(eventName, () => sendToMainWindow("window-state", windowState(window)));
  }

  await loadRenderer(window, rendererTarget);
  if (shutdownLifecycle.isShuttingDown()) return;
  if (pendingShowMainWindow) showMainWindow();
  else if (startMinimized && !window.isVisible()) {
    window.show();
    window.minimize();
  }
}

function registerHotkeys(bindings) {
  corsairBindings = new Map();

  const results = [];
  const keyboardBindings = [];
  for (const binding of bindings) {
    if (!binding.accelerator) continue;
    if (isGKeyAccelerator(binding.accelerator)) {
      const key = binding.accelerator.trim().toUpperCase();
      if (corsairBindings.has(key)) {
        results.push({ ...binding, ok: false, reason: "duplicate" });
        continue;
      }
      corsairBindings.set(key, binding);
      const connected = corsair.isConnected();
      results.push({ ...binding, ok: connected, reason: connected ? "" : "icue-not-connected" });
      continue;
    }
    keyboardBindings.push(binding);
  }
  corsairPressTracker.register(corsairBindings);
  results.push(...hotkeyEngine.register(keyboardBindings));
  return results;
}

const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

// The channel IPC is registered at module scope, not in setupAutoUpdates():
// the renderer queries the channel in its mount effect, which can run before
// createWindow() resolves and setupAutoUpdates() gets called. What a change
// of preference does to the live updater is injected by setupAutoUpdates()
// once one exists; until then persisting the preference is all there is to do.
let onUpdateChannelPreferenceChanged = () => undefined;

async function updateChannelState() {
  return {
    preference: await readUpdateChannelPreference(),
    installedChannel: installedChannel(app.getVersion())
  };
}

handleTrustedIpc("update:getChannel", () => updateChannelState());
handleTrustedIpc("update:setChannel", async (_event, channel) => {
  const preference = normalizeChannelPreference(channel);
  if (!preference) throw new Error("Unknown update channel");
  await writeUpdateChannelPreference(preference);
  onUpdateChannelPreferenceChanged(preference);
  return updateChannelState();
});

function setupAutoUpdates() {
  const registerUnsupportedUpdateHandlers = () => {
    // Keep the IPC usable when this build has no auto-updater.
    handleTrustedIpc("update:check", () => {
      sendToMainWindow("update-status", { state: "error", message: "Update checks are unavailable for this build." });
    });
    handleTrustedIpc("update:install", () => undefined);
  };
  // Portable Windows builds have no installer to hand updates to. Installed
  // Windows and signed/notarized macOS packages can use electron-updater.
  if (!updateChecksSupported) {
    registerUnsupportedUpdateHandlers();
    return;
  }
  if (linuxLaunch) {
    const updater = require("./linuxUpdate.cjs").createLinuxUpdater({
      ...linuxLaunch, current: app.getVersion(),
      publicKey: require("node:fs").readFileSync(path.join(__dirname, "linux-update-public.pem")),
      extractor: "/usr/lib/sounddeck-studio/extract-update.py",
      send: status => sendToMainWindow("update-status", status)
    });
    const started = linuxReady.promise.then(async () => {
      await updater.confirm();
      const preference = await readUpdateChannelPreference();
      if (shutdownLifecycle.isShuttingDown()) return;
      void updater.setChannel(preference);
      updateCheckTimer = setInterval(() => updater.check(), UPDATE_CHECK_INTERVAL_MS);
    });
    void started.catch(error => console.error("Linux updater initialization failed:", error));
    app.once("before-quit", updater.stop);
    onUpdateChannelPreferenceChanged = preference => {
      void started.then(() => updater.setChannel(preference)).catch(console.error);
    };
    handleTrustedIpc("update:check", async () => {
      await started;
      if (!shutdownLifecycle.isShuttingDown()) await updater.check(true);
    });
    handleTrustedIpc("update:install", () => {
      if (!updater.canInstall()) return;
      updateInstallLifecycle.requestInstall(() => {
        if (app.relaunch({ execPath: linuxLaunch.launcher, args: [] }) === false) throw new Error("Could not restart SoundDeck.");
        app.quit();
      });
    });
    return;
  }
  let autoUpdater;
  try {
    ({ autoUpdater } = require("electron-updater"));
  } catch (error) {
    console.error("electron-updater unavailable:", error);
    registerUnsupportedUpdateHandlers();
    return;
  }
  if (process.platform === "win32") requireWindowsAudioSupport(autoUpdater);
  const sendStatus = (status) => sendToMainWindow("update-status", status);
  autoUpdater.on("error", (error) => {
    updateInstallLifecycle.resetAfterFailure();
    console.error("Auto-update error:", error);
    sendStatus({ state: "error", message: error?.message || "Update check failed." });
  });
  autoUpdater.on("checking-for-update", () => sendStatus({ state: "checking" }));
  autoUpdater.on("update-available", (info) => sendStatus({ state: "downloading", version: info.version, percent: 0 }));
  autoUpdater.on("update-not-available", () => sendStatus({ state: "up-to-date" }));
  autoUpdater.on("download-progress", (progress) => sendStatus({ state: "downloading", percent: progress.percent }));
  // macOS hands a completed payload to the native Squirrel updater as soon
  // as autoInstallOnAppQuit is set, and a staged Squirrel update installs at
  // quit with no way to cancel — a later channel switch couldn't retract it.
  // So on macOS a payload goes native only on an explicit install; Windows
  // keeps install-on-quit, whose flag is read at quit time and can still be
  // disarmed by a switch.
  const canArmInstallOnQuit = process.platform !== "darwin";
  autoUpdater.autoInstallOnAppQuit = false;
  // In-memory mirror of the persisted preference, so the update-downloaded
  // listener can decide synchronously: macOS's updater consults
  // autoInstallOnAppQuit the moment this listener yields, so the staleness
  // decision and the arming can't sit behind an await.
  let channelPreference = null;
  // Version of the payload currently offered by the ready toast, or null when
  // nothing downloaded is installable (including after a channel switch
  // invalidated it).
  let readyPayloadVersion = null;
  autoUpdater.on("update-downloaded", (info) => {
    // A download begun before a channel switch can finish after it; never
    // offer or arm a payload the current preference wouldn't have chosen.
    if (isStalePayload(channelPreference, info.version, app.getVersion())) {
      readyPayloadVersion = null;
      // The switch-time check couldn't download anything while this download
      // held the updater's single in-flight slot (downloadUpdate() returns
      // the existing promise), and that slot is only released after this
      // event's dispatch settles. Re-check from a fresh task so the new
      // channel's payload actually arrives instead of waiting for the timer.
      setTimeout(() => void check(), 0);
      return;
    }
    // Re-arm install-on-quit where that's revocable (Windows); a channel
    // switch may have disarmed it to keep an old-channel payload from
    // installing at quit.
    if (canArmInstallOnQuit) autoUpdater.autoInstallOnAppQuit = true;
    readyPayloadVersion = info.version;
    sendStatus({ state: "ready", version: info.version });
  });
  handleTrustedIpc("update:install", () => {
    // A channel switch may have invalidated the payload while its ready toast
    // was still on screen; never install what the current channel wouldn't
    // have chosen.
    if (!readyPayloadVersion) return;
    // Silent install with auto-relaunch: no installer pages, no "run app?" prompt.
    updateInstallLifecycle.requestInstall(() => autoUpdater.quitAndInstall(true, true));
  });
  // Every metadata check — manual or automatic — funnels through
  // pendingCheck so a channel switch can wait out an in-flight old-channel
  // check (electron-updater hands concurrent callers the same cached
  // promise) before querying anew.
  let pendingCheck = null;
  const trackCheck = (run) => {
    const tracked = run.catch(() => undefined).finally(() => {
      if (pendingCheck === tracked) pendingCheck = null;
    });
    pendingCheck = tracked;
    return run;
  };
  handleTrustedIpc("update:check", async () => {
    if (shutdownLifecycle.isShuttingDown()) return;
    try {
      const result = await trackCheck(autoUpdater.checkForUpdates());
      await result?.downloadPromise;
    } catch (error) {
      console.error("Manual update check failed:", error);
      throw error;
    }
  });
  const check = () => {
    if (shutdownLifecycle.isShuttingDown()) return Promise.resolve();
    return trackCheck(autoUpdater.checkForUpdates()).catch((error) => {
      console.error("Auto-update check failed:", error);
    });
  };
  const applyChannelFlags = (preference) => {
    const flags = resolveUpdaterFlags(preference, app.getVersion());
    if (!flags) return;
    autoUpdater.channel = flags.channel;
    autoUpdater.allowPrerelease = flags.allowPrerelease;
    autoUpdater.allowDowngrade = flags.allowDowngrade;
  };
  onUpdateChannelPreferenceChanged = (preference) => {
    channelPreference = preference;
    applyChannelFlags(preference);
    // An update downloaded from the old channel may already be registered to
    // install on quit; disarm that so it can't land after the user switched
    // away. The check below downloads from the new channel if there is
    // anything to install, and update-downloaded re-arms install-on-quit.
    autoUpdater.autoInstallOnAppQuit = false;
    // A payload already offered by the ready toast may be one the new channel
    // would never pick; retract it (update:install refuses it from here on,
    // and up-to-date dismisses the toast).
    if (readyPayloadVersion && isStalePayload(preference, readyPayloadVersion, app.getVersion())) {
      readyPayloadVersion = null;
      sendStatus({ state: "up-to-date" });
    }
    // A check already in flight (startup or the four-hour timer) ran with the
    // old channel, and electron-updater would hand a concurrent call that
    // same cached promise. Let it settle first, then query the new channel.
    const settled = pendingCheck || Promise.resolve();
    void settled.then(() => check());
  };
  // The persisted channel preference must be in effect before the first check.
  void readUpdateChannelPreference().then((preference) => {
    channelPreference = preference;
    applyChannelFlags(preference);
    return check();
  });
  // Long-running sessions (app lives in the tray) should still pick up new
  // releases without a restart.
  updateCheckTimer = setInterval(check, UPDATE_CHECK_INTERVAL_MS);
}

// A secondary launch only notifies the primary instance before exiting.
if (ownsInstanceLock) app.whenReady().then(async () => {
  await createWindow();
  if (shutdownLifecycle.isShuttingDown() || !mainWindow) return;
  powerMonitor.on("suspend", requestLibraryFlush);
  void externalControl.start(() => librarySaveQueue.load(startupSnapshot));
  app.on("activate", () => {
    if (shutdownLifecycle.isShuttingDown()) return;
    if (mainWindow) {
      showMainWindow();
      return;
    }
    void createWindow();
  });
  createTray();
  if (shutdownLifecycle.isShuttingDown()) return;
  void urlImporter.reclaimAbandoned();
  corsair.start();
  void boardArchive.removeLeftovers();
  setupAutoUpdates();
});

let finishingCleanup = false;
app.on("before-quit", (event) => {
  if (finishingCleanup) {
    event.preventDefault();
    return;
  }
  if (shutdownLifecycle.isShuttingDown()) return;
  requestLibraryFlush();
  shutdownLifecycle.beginShutdown("quit");
  const cleanup = [];
  // Let any pending setup finish and release the resulting microphone
  // before Electron closes the worker pipe.
  if (micRestoration) {
    cleanup.push(micRestoration.then(restored => {
      if (!restored) console.warn("Microphone restoration could not be confirmed on quit.");
    }).catch(error => console.error("Microphone restoration failed", error)));
  }
  // Stopped URL imports still have partial files to remove. Don't hold up an
  // update install for that; the next launch reclaims them.
  const imports = allowWindowCloseForUpdate ? null : urlImporter.drain();
  if (imports) cleanup.push(imports);
  if (!cleanup.length) return;
  event.preventDefault();
  finishingCleanup = true;
  void Promise.all(cleanup).finally(() => {
    finishingCleanup = false;
    app.quit();
  });
});

app.on("will-quit", (event) => {
  shutdownLifecycle.beginShutdown();
  // All windows have now unloaded. The last queued save covers earlier writes.
  if (lastLibrarySave) {
    event.preventDefault();
    void lastLibrarySave.promise.catch(error => console.error("Library save failed on quit", error)).finally(() => app.quit());
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

function requestLibraryFlush() {
  sendToMainWindow("library:flush");
}

let startupSnapshot = {};
let lastLibrarySave;
let pendingSessionAudio;
const writeLibrary = createAtomicLibrarySave(libraryFile(), { fileSystem: fs, replace: renameSync });

// Both startup readers enter the disk queue. They can reuse a parse only
// within the same save barrier and while the file on disk is unchanged.
const librarySaveQueue = createLibrarySaveQueue({
  load: async (snapshot) => {
    await ensureLibrary();
    const file = libraryFile();
    snapshot ??= {};
    const { dev, ino, size, mtimeNs, ctimeNs } = await fs.stat(file, { bigint: true });
    const revision = `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
    if (snapshot.revision !== revision) {
      snapshot.library = await readJson(file);
      await soundImages.restoreUsed(snapshot.library);
      snapshot.revision = revision;
    }
    return snapshot.library;
  },
  save: async (library, signal) => {
    try {
      return await writeLibrary(library, signal);
    } catch (error) {
      // On quit the renderer can disappear before it can retry. Give only
      // the latest snapshot one more attempt within the same queue timeout.
      if (!isQuitting || signal.aborted || lastLibrarySave?.library !== library) throw error;
      return writeLibrary(library, signal);
    }
  }
});

// Pages from the dev server can't load file URLs, so they get data URLs instead.
function canShowImageFiles() {
  return Boolean(trustedRendererPolicy?.isPackaged);
}

let imageCleanup;

async function prepareImages(library) {
  if (!canShowImageFiles()) return { library: await soundImages.inlineLibrary(library), changed: false };
  const prepared = await soundImages.migrate(library, libraryFile());
  imageCleanup ??= soundImages.removeUnused(prepared);
  return { library: prepared, changed: prepared !== library };
}

handleTrustedIpc("library:load", (_event, token) => {
  const owner = token && externalControl.beginUpdate(token);
  if (!owner) throw new Error("Obsolete library document");
  return librarySaveQueue.load(startupSnapshot).then(prepareImages).then(({ library, changed }) => {
    startupSnapshot = undefined;
    // The page can't tell that its images moved, so it may see nothing to save.
    // Queue the new references here, ahead of the page's first save, unless a
    // newer page or save has taken over. If this fails, the next start repeats it.
    if (externalControl.updateLibrary(library, owner) && changed) {
      librarySaveQueue.save(library).catch((error) => console.warn("Could not save the moved sound images:", error));
    }
    return library;
  });
});
handleTrustedIpc("library:save", (_event, library, token) => {
  const owner = token && externalControl.beginUpdate(token);
  if (!owner && (!token || token !== quittingDocument)) return { ok: false };
  if (owner) externalControl.updateLibrary(library, owner);
  startupSnapshot = undefined;
  pendingSessionAudio = undefined;
  const saving = librarySaveQueue.save(library);
  lastLibrarySave = { promise: saving, library };
  return saving.finally(() => { if (lastLibrarySave?.promise === saving) lastLibrarySave = undefined; });
});

handleTrustedIpc("library:reveal", async () => {
  await ensureLibrary();
  await shell.openPath(appRoot());
  return { ok: true };
});

handleTrustedIpc("image:store", async (_event, image) => {
  if (!canShowImageFiles()) return image;
  await imageCleanup;
  return soundImages.store(image);
});

// Shown as a dialog so nobody relies on a backup that failed or is incomplete.
function exportNotice(name, { ok, canceled, reason, missing }) {
  if (canceled) return null;
  if (!ok) {
    return {
      type: "error",
      message: `Couldn't export “${name}”`,
      detail: reason === "disk-full"
        ? "There isn't enough disk space. If you were replacing a file, it hasn't changed."
        : "Check that SoundDeck can read the board’s audio files and save to that folder. If you were replacing a file, it hasn't changed."
    };
  }
  if (!missing) return null;
  return {
    type: "warning",
    message: missing === 1 ? "1 sound wasn't exported" : `${missing} sounds weren't exported`,
    detail: missing === 1 ? `Its audio file is missing from “${name}”.` : `Their audio files are missing from “${name}”.`
  };
}

handleTrustedIpc("board:export", async (_event, board) => {
  const target = await dialog.showSaveDialog(mainWindow, {
    title: board?.name ? `Export “${board.name}”` : "Export board",
    defaultPath: `${sanitizeName(board?.name)}.sdboard`,
    filters: [{ name: "SoundDeck Board", extensions: ["sdboard"] }]
  });
  if (target.canceled || !target.filePath) return { ok: false, canceled: true };
  // Images and audio are embedded so the backup stays valid after the originals are deleted.
  if (Array.isArray(board?.sounds)) board = { ...board, sounds: await soundImages.inlineAll(board.sounds) };
  const result = await boardArchive.exportBoard(board, target.filePath);
  const notice = exportNotice(sanitizeName(board?.name), result);
  if (notice && mainWindow) void dialog.showMessageBox(mainWindow, notice);
  return result;
});

handleTrustedIpc("board:import", async () => {
  const picked = await dialog.showOpenDialog(mainWindow, {
    title: "Replace the current board",
    message: "Importing replaces the current board and its sounds.",
    buttonLabel: "Replace board",
    properties: ["openFile"],
    filters: [{ name: "SoundDeck Board", extensions: ["sdboard"] }]
  });
  if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true };
  await ensureLibrary();
  const result = await boardArchive.importBoard(picked.filePaths[0]);
  if (!result.ok || !result.board) return result;
  await imageCleanup;
  result.board.sounds = await soundImages.importAll(result.board.sounds, canShowImageFiles());
  return result;
});

handleTrustedIpc("media:import", async (_event, filePaths) => {
  return importMediaPaths(Array.isArray(filePaths) ? filePaths : []);
});

handleTrustedIpc("media:download", (_event, urls, jobId) => urlImporter.download(urls, jobId));

handleTrustedIpc("media:cancelDownload", (_event, jobId) => urlImporter.cancel(jobId));

handleTrustedIpc("media:delete", async (_event, mediaPath) => {
  const resolved = path.resolve(String(mediaPath || ""));
  if (!isInsideMediaRoot(mediaRoot(), resolved)) {
    return { ok: false, reason: "outside-media-root" };
  }
  try {
    await fs.rm(resolved, { force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: String(error?.message || error) };
  }
});

let foregroundRead = 0;
handleTrustedIpc("media:read", async (_event, mediaPath, speculative = false) => {
  const resolved = path.resolve(String(mediaPath || ""));
  if (!isInsideMediaRoot(mediaRoot(), resolved)) {
    throw new Error("outside-media-root");
  }
  // A large IPC reply can delay the key that arrived while we were reading.
  // Drop speculative bytes before copying them across processes in that case.
  if (!speculative) foregroundRead++;
  const generation = foregroundRead;
  // Copying a huge file into one reply blocks hotkeys. The preload reads those in ranges.
  const { size } = await fs.stat(resolved);
  if (size > MAX_RANGE_BYTES) return speculative ? { size, generation } : size;
  const data = await fs.readFile(resolved);
  // Direct carries 10 ms mic packets on this same IPC path. Copying a large
  // WAV can exceed its 45 ms deadline, even if the renderer was idle at read time.
  if (speculative && data.byteLength > 8 * 1024 ** 2 && directMic.getStatus().state === "active") return "direct-mic";
  if (speculative && generation !== foregroundRead) return "playback";
  return toArrayBuffer(data);
});

handleTrustedIpc("media:size", async (_event, mediaPath) => {
  const resolved = path.resolve(String(mediaPath || ""));
  if (!isInsideMediaRoot(mediaRoot(), resolved)) {
    throw new Error("outside-media-root");
  }
  return (await fs.stat(resolved)).size;
});

handleTrustedIpc("media:readRange", async (_event, mediaPath, start, end, generation) => {
  const resolved = path.resolve(String(mediaPath || ""));
  if (!isInsideMediaRoot(mediaRoot(), resolved)) {
    throw new Error("outside-media-root");
  }
  if (generation === undefined) foregroundRead++;
  const bytes = await readFileRange(resolved, start, end);
  if (generation !== undefined) {
    if (directMic.getStatus().state === "active") return "direct-mic";
    if (generation !== foregroundRead) return "playback";
  }
  return bytes;
});

handleTrustedIpc("audio:getNoiseSuppressionAssets", async (_event, modelId) => {
  const root = app.isPackaged ? process.resourcesPath : path.join(__dirname, "..");
  return loadNoiseSuppressionAssets(root, modelId);
});

function ownsAudioDocument(token) {
  return Boolean(controlRendererToken && token === controlRendererToken && !shutdownLifecycle.isShuttingDown());
}

function handleAudioIpc(channel, handler) {
  handleTrustedIpc(channel, (_event, ...args) => {
    const token = args.pop();
    const current = () => ownsAudioDocument(token);
    if (!current()) {
      // The worklet can still send a final packet after before-quit closes Linux audio.
      if (process.platform === "linux" && channel === "audio:linuxMix" && token && token === quittingDocument) return;
      throw new Error("Obsolete audio document");
    }
    return handler(current, ...args);
  });
}

handleAudioIpc("audio:linux", (current, action) => {
  if (process.platform !== "linux") throw new Error("Linux audio unavailable");
  linuxAudio ??= require("./linuxAudio.cjs").createLinuxAudio({
    userData: app.getPath("userData"),
    changed: () => sendToMainWindow("audio:linuxChanged"),
    // After Pulse restarts, Chromium 156 keeps its dead connection and
    // enumerates no devices. Recycle only this app's audio utility once
    // the desktop service is back. Chromium starts a fresh one on demand.
    reconnect() {
      const audio = app.getAppMetrics().find(p => p.type === "Utility" && p.serviceName === "audio.mojom.AudioService");
      if (audio) {
        try { process.kill(audio.pid, "SIGTERM"); } catch { /* Already exited. */ }
      }
    }
  });
  return linuxAudio.sync(action, current);
});
handleAudioIpc("audio:linuxMonitor", (current, label) => linuxAudio?.monitor(label, current));
handleAudioIpc("audio:linuxMix", (_, token, samples) => linuxAudio?.write(token, samples));

handleAudioIpc("audio:windowsState", () => windowsAudio.inspect());
handleAudioIpc("audio:windowsSetup", (current, action, id) => windowsAudio.change(action, id, current));
handleAudioIpc("audio:directReport", (_, id, send) => windowsAudio.reports?.report(id, send) ?? null);
handleAudioIpc("audio:directReporting", (_, enabled) => windowsAudio.reports?.reporting(enabled) ?? null);
handleAudioIpc("audio:cancelEffects", (_, id) => windowsAudio.cancelEffects(id));
handleAudioIpc("audio:directConfigure", (current, config) => windowsAudio.configure(config, current));
handleAudioIpc("audio:cableFilterTimers", (_, active) => {
  if (process.platform === "win32" && typeof active === "boolean") directMic.setCableFilterTimers(active);
});

ipcMain.on("audio:directReceipt", (event, token) => {
  if (!ownsAudioDocument(token) || !isTrustedIpcSender(event, mainWindow?.webContents, trustedRendererPolicy)) return;
  if (queuedMicInputs > 0) queuedMicInputs--;
});
ipcMain.on("audio:directMix", (event, packet, token) => {
  if (!ownsAudioDocument(token) || !isTrustedIpcSender(event, mainWindow?.webContents, trustedRendererPolicy)) return;
  directMic.mix(packet);
});

handleTrustedIpc("audio:setCableCaptureEndpoint", (_event, label, token) => {
  if (ownsAudioDocument(token)) cableCaptureDemandSupervisor.setEndpoint(label);
});

handleTrustedIpc("media:saveRecording", async (_event, payload) => {
  await ensureLibrary();
  const id = crypto.randomUUID();
  const ext = safeAudioExtension(payload?.ext || ".webm");
  if (!ext) return { ok: false, reason: "unsupported-extension" };
  const title = sanitizeName(payload?.title || "Recording");
  const storedName = `${id}${ext}`;
  const dest = path.join(mediaRoot(), storedName);
  if (!isInsideMediaRoot(mediaRoot(), dest)) {
    return { ok: false, reason: "outside-media-root" };
  }
  await fs.writeFile(dest, Buffer.from(payload?.bytes || []), { flag: "wx" });
  const stat = await fs.stat(dest);
  return {
    ok: true,
    id,
    title,
    mediaPath: dest,
    storedName,
    ext,
    mime: inferMime(ext),
    size: stat.size
  };
});

handleTrustedIpc("media:crop", async (_event, payload) => {
  if (shutdownLifecycle.isShuttingDown()) return { ok: false, reason: "app-is-shutting-down" };
  await ensureLibrary();
  if (shutdownLifecycle.isShuttingDown()) return { ok: false, reason: "app-is-shutting-down" };
  const sourcePath = path.resolve(String(payload?.mediaPath || ""));
  if (!isInsideMediaRoot(mediaRoot(), sourcePath)) {
    return { ok: false, reason: "outside-media-root" };
  }
  const ffmpeg = bundledFfmpegPath();
  if (!ffmpeg) {
    return { ok: false, reason: "ffmpeg-unavailable" };
  }
  const ext = (payload?.ext || path.extname(sourcePath) || ".wav").toLowerCase();
  if (!allowedAudioExtensions().has(ext)) {
    return { ok: false, reason: "unsupported-extension" };
  }
  const id = crypto.randomUUID();
  const storedName = `${id}${ext}`;
  const dest = path.join(mediaRoot(), storedName);
  // Defence in depth: the extension is allow-listed above, but make sure the resolved
  // destination still lands inside the media root before ffmpeg writes with -y.
  if (!isInsideMediaRoot(mediaRoot(), dest)) {
    return { ok: false, reason: "outside-media-root" };
  }
  const rate = Number(payload?.rate) || 1;
  // Probe the file's real sample rate; only matters when actually re-timing.
  const sampleRate = Math.abs(rate - 1) > 1e-6
    ? (await probeAudioSampleRate(ffmpeg, sourcePath)) || Number(payload?.sampleRate) || 0
    : 0;
  if (shutdownLifecycle.isShuttingDown()) return { ok: false, reason: "app-is-shutting-down" };
  const args = buildCropArgs({
    input: sourcePath,
    output: dest,
    startSec: Number(payload?.startSec) || 0,
    endSec: Number(payload?.endSec) || 0,
    rate,
    sampleRate
  });

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(ffmpeg, args, { windowsHide: true });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
        if (stderr.length > 8000) stderr = stderr.slice(-8000);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim().split("\n").pop() || ""}`));
      });
      shutdownLifecycle.trackChild(child);
    });
    const stat = await fs.stat(dest);
    return {
      ok: true,
      mediaPath: dest,
      storedName,
      ext,
      mime: inferMime(ext),
      size: stat.size
    };
  } catch (error) {
    await fs.rm(dest, { force: true }).catch(() => {});
    return { ok: false, reason: String(error?.message || error) };
  }
});

handleTrustedIpc("hotkeys:register", async (_event, bindings, restart) => {
  if (restart && process.platform === "linux") hotkeyEngine.stop();
  return registerHotkeys(bindings);
});

handleTrustedIpc("hotkeys:capture", (_event, active, token) => {
  if (!controlRendererToken || token !== controlRendererToken) return { ok: false };
  hotkeyCaptureActive = Boolean(active);
  corsairPressTracker.setSuspended(hotkeyCaptureActive);
  hotkeyEngine.setSuspended(hotkeyCaptureActive);
  return { ok: true };
});

handleTrustedIpc("corsair:status", async () => corsair.getState());

const streamdeckInstaller = createStreamDeckInstaller({
  isPackaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
  appRoot: path.join(__dirname, ".."),
  appVersion: app.getVersion(),
  openPath: (file) => shell.openPath(file),
  getClients: () => externalControl.getState().clients
});
handleTrustedIpc("streamdeck:install", () => streamdeckInstaller.install());
handleTrustedIpc("streamdeck:status", () => streamdeckInstaller.status());

handleTrustedIpc("control:getSettings", () => externalControl.getSettings());
handleTrustedIpc("control:setSettings", (_event, patch) => externalControl.setSettings(patch));
handleTrustedIpc("control:regenerateToken", () => externalControl.regenerateToken());
handleTrustedIpc("control:ready", (_event, token) => {
  if (!controlRendererToken || token !== controlRendererToken) return { ok: false };
  controlRendererReady = true;
  linuxReady?.resolve();
  return { ok: true };
});
handleTrustedIpc("control:audio", (_event, settings, token) => {
  const owner = token && externalControl.beginUpdate(token);
  const ok = Boolean(owner && externalControl.updateAudio(settings, owner));
  if (ok && process.platform === "win32") pendingSessionAudio = settings;
  return { ok };
});
handleTrustedIpc("control:state", (_event, state, token) => {
  const owner = token && externalControl.beginUpdate(token);
  if (!owner) return { ok: false };
  externalControl.updateLiveState(state, owner);
  return { ok: true };
});
handleTrustedIpc("control:received", (_event, requestId, token) => {
  if (!controlRendererToken || token !== controlRendererToken) return { ok: false };
  return { ok: controlRenderer.receive(requestId) };
});
handleTrustedIpc("control:result", (_event, requestId, result, token) => {
  if (!controlRendererToken || token !== controlRendererToken) return { ok: false };
  return { ok: controlRenderer.complete(requestId, result) };
});

handleTrustedIpc("app:openExternal", async (_event, url) => {
  if (!isAllowedExternalUrl(url)) return { ok: false, reason: "unsupported-url" };
  await shell.openExternal(url);
  return { ok: true };
});

handleTrustedIpc("app:getVersion", () => app.getVersion());


handleTrustedIpc("window:minimize", () => withMainWindow((window) => window.minimize()));

handleTrustedIpc("window:toggleMaximize", () => withMainWindow((window) => {
  if (window.isFullScreen()) return;
  if (window.isMaximized()) window.unmaximize();
  else window.maximize();
}));

// Use the same close behavior for the caption button and native window actions.
handleTrustedIpc("window:close", () => withMainWindow((window) => window.close()));

handleTrustedIpc("window:getState", () => windowState(mainWindow));

handleTrustedIpc("app:getCapabilities", () => appCapabilities());

handleTrustedIpc("app:getStartupSettings", () => getStartupSettings());

handleTrustedIpc("app:setRunAtStartup", async (_event, enabled, options = {}) => {
  if (!startupSettingsSupported()) return { ok: false, ...(await getStartupSettings()) };
  if (linuxStartup) {
    try {
      await linuxStartup.set(Boolean(enabled), options?.hideOnStartup === true);
      return { ok: true, ...(await getStartupSettings()) };
    } catch (error) {
      return { ok: false, ...(await getStartupSettings()), reason: error?.message || "startup-settings-unavailable" };
    }
  }
  let rollbackStartupSettings = null;
  try {
    const openAtLogin = Boolean(enabled);
    const currentPreferences = await readStartupPreferences();
    const hideOnStartup = typeof options?.hideOnStartup === "boolean" ? options.hideOnStartup : currentPreferences.hideOnStartup;
    const previousSettings = app.getLoginItemSettings(startupLoginItemQueryOptions());
    if (process.platform === "win32") {
      const previousWindowsState = windowsStartupState(previousSettings);
      rollbackStartupSettings = () => {
        if (previousWindowsState.registered) setWindowsStartupItem(true, previousWindowsState.approved);
        else clearWindowsStartupItems();
      };
    } else {
      rollbackStartupSettings = () => app.setLoginItemSettings(startupLoginItemOptions(Boolean(previousSettings.openAtLogin)));
    }
    if (openAtLogin) {
      if (process.platform === "win32") setWindowsStartupItem(true);
      else app.setLoginItemSettings(startupLoginItemOptions(true));
      clearLegacyWindowsStartupItems();
    } else {
      if (process.platform === "win32") clearWindowsStartupItems();
      else app.setLoginItemSettings(startupLoginItemOptions(false));
    }
    await writeStartupPreferences({ hideOnStartup, runAtStartup: openAtLogin });
    return { ok: true, ...(await getStartupSettings()) };
  } catch (error) {
    try {
      rollbackStartupSettings?.();
    } catch {
      // Keep reporting the original failure; the refreshed settings below reflect any rollback failure.
    }
    return { ok: false, ...(await getStartupSettings()), reason: error?.message || "startup-settings-unavailable" };
  }
});
