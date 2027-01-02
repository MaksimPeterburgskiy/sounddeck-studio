const { contextBridge, ipcRenderer, webUtils } = require("electron");

// Each preload belongs to one document. Retain its token so late readiness,
// state updates or command results from an outgoing document cannot own the next one.
let documentToken;
const controlReadyToken = new Promise((resolve) => {
  ipcRenderer.once("control-ready-token", (_event, token) => {
    resolve(token);
    // Drain calls already waiting on readiness before using the fast path.
    void controlReadyToken.then(() => { documentToken = token; });
  });
});

// Pending callbacks survive renderer subscription changes within this document.
const controlCommandRequests = new Map();
let controlCommandStarts = Promise.resolve();

function cancelControlRequest(requestId, request, reason) {
  if (!request || (request.cancelled && (reason !== "operation-timeout" || request.deadlineCancelled))) return;
  request.cancelled = true;
  // A disconnect/stop must not swallow the independent operation deadline.
  if (reason === "operation-timeout") request.deadlineCancelled = true;
  if (request.started) {
    try { void Promise.resolve(request.callback({ command: "control.cancel", requestId, ...(reason === "operation-timeout" ? { reason } : {}) })).catch(() => {}); } catch {}
  }
}

function cancelPendingControlPlayback(soundId) {
  // Started playback is owned by SoundTriggers; include requests still waiting
  // for receipt without running renderer callbacks before the stop snapshot.
  const earlier = [...controlCommandRequests].filter(([, request]) =>
    !request.started &&
    (request.command.command === "sound.play" || request.command.command === "sound.press") &&
    (soundId === undefined || request.command.args.soundId === soundId));
  for (const [requestId, request] of earlier) cancelControlRequest(requestId, request);
}

function audioRequest(channel, ...args) {
  return controlReadyToken.then(token => ipcRenderer.invoke(channel, ...args, token));
}

// Start the IPC before returning from an unload handler. Keep mixer previews
// and full saves on the same ordered path, including while waiting for a token.
function libraryRequest(channel, ...args) {
  if (documentToken) return ipcRenderer.invoke(channel, ...args, documentToken);
  return audioRequest(channel, ...args);
}

function audioSubscription(channel, callback) {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// Receipt is independent of worklet replies. An unresponsive renderer may
// have at most eight outstanding inputs, including while a graph restarts.
ipcRenderer.on("audio:directInput", () => {
  void controlReadyToken.then((token) => ipcRenderer.send("audio:directReceipt", token));
});

const MEDIA_RANGE_BYTES = 4 * 1024 * 1024;

async function readMedia(mediaPath, speculative = false) {
  const reply = await ipcRenderer.invoke("media:read", mediaPath, speculative);
  const media = reply?.size ?? reply;
  // Files too large for one reply answer with their size instead.
  if (typeof media !== "number") return media;
  const bytes = new Uint8Array(media);
  for (let start = 0; start < media; start += MEDIA_RANGE_BYTES) {
    const end = Math.min(media, start + MEDIA_RANGE_BYTES);
    const chunk = await ipcRenderer.invoke("media:readRange", mediaPath, start, end, reply.generation);
    if (typeof chunk === "string") return chunk;
    const range = new Uint8Array(chunk);
    if (range.length !== end - start) throw new Error("media-changed");
    bytes.set(range, start);
  }
  return bytes.buffer;
}

contextBridge.exposeInMainWorld("sounddeck", {
  syncLinuxAudio: (action) => audioRequest("audio:linux", action),
  onLinuxAudioChange: (callback) => audioSubscription("audio:linuxChanged", callback),
  selectLinuxMonitor: (label) => audioRequest("audio:linuxMonitor", label),
  sendLinuxMix: (token, samples) => audioRequest("audio:linuxMix", token, samples),
  getWindowsAudio: () => audioRequest("audio:windowsState"),
  changeWindowsAudio: (action, id = "") => audioRequest("audio:windowsSetup", action, id),
  directReport: (id, send = false) => audioRequest("audio:directReport", id, send),
  directReporting: (enabled) => audioRequest("audio:directReporting", enabled),
  onEffectsChoice: (callback) => audioSubscription("audio:effectsChoice", callback),
  cancelEffectsChoice: (id) => audioRequest("audio:cancelEffects", id),
  configureDirectMic: (config) => audioRequest("audio:directConfigure", config),
  setCableFilterTimers: (active) => audioRequest("audio:cableFilterTimers", active),
  onDirectMicStatus: (callback) => audioSubscription("audio:directStatus", callback),
  onDirectMicAudio: (callback) => audioSubscription("audio:directInput", callback),
  sendDirectMicAudio: (packet) => { void controlReadyToken.then((token) => ipcRenderer.send("audio:directMix", packet, token)); },
  loadLibrary: () => libraryRequest("library:load"),
  saveLibrary: (library) => libraryRequest("library:save", library),
  onLibraryFlush: (callback) => audioSubscription("library:flush", callback),
  exportBoard: (board) => ipcRenderer.invoke("board:export", board),
  importBoard: () => ipcRenderer.invoke("board:import"),
  revealLibrary: () => ipcRenderer.invoke("library:reveal"),
  storeImage: (image) => ipcRenderer.invoke("image:store", image),
  importMedia: (paths) => ipcRenderer.invoke("media:import", paths),
  downloadMedia: (urls, jobId) => ipcRenderer.invoke("media:download", urls, jobId),
  cancelDownload: (jobId) => ipcRenderer.invoke("media:cancelDownload", jobId),
  readMedia: (mediaPath, speculative = false) => readMedia(mediaPath, speculative),
  getMediaSize: (mediaPath) => ipcRenderer.invoke("media:size", mediaPath),
  readMediaRange: (mediaPath, start, end) => ipcRenderer.invoke("media:readRange", mediaPath, start, end),
  onCableCaptureDemand: (label, callback) => {
    let subscribed = true;
    const listener = (_event, state) => {
      if (state?.label === label) callback(typeof state.demand === "boolean" ? state.demand : null);
    };
    ipcRenderer.on("audio:cableCaptureDemand", listener);
    void controlReadyToken.then((token) => {
      if (subscribed) return ipcRenderer.invoke("audio:setCableCaptureEndpoint", label, token);
    }).catch(() => { if (subscribed) callback(null); });
    return () => {
      subscribed = false;
      ipcRenderer.removeListener("audio:cableCaptureDemand", listener);
      void controlReadyToken.then((token) => ipcRenderer.invoke("audio:setCableCaptureEndpoint", null, token)).catch(() => {});
    };
  },
  getNoiseSuppressionAssets: (model) => ipcRenderer.invoke("audio:getNoiseSuppressionAssets", model),
  deleteMedia: (mediaPath) => ipcRenderer.invoke("media:delete", mediaPath),
  cropMedia: (payload) => ipcRenderer.invoke("media:crop", payload),
  saveRecording: (payload) => ipcRenderer.invoke("media:saveRecording", payload),
  onHotkeyResults: (callback) => audioSubscription("hotkeys:results", callback),
  registerHotkeys: (bindings, restart) => ipcRenderer.invoke("hotkeys:register", bindings, restart),
  setHotkeyCapture: (active) => controlReadyToken.then((token) => ipcRenderer.invoke("hotkeys:capture", active, token)),
  openExternal: (url) => ipcRenderer.invoke("app:openExternal", url),
  getVersion: () => ipcRenderer.invoke("app:getVersion"),
  hasPreloadMemory: () => {
    try {
      // Electron reports KiB. Linux excludes reclaimable cache from free, macOS lists purgeable separately.
      const { total, available, free, purgeable } = process.getSystemMemoryInfo();
      return total > 4 * 1024 ** 2 && (available ?? free + (purgeable ?? 0)) >= 1024 ** 2;
    } catch {
      return false;
    }
  },
  getPlatformSync: () => (["win32", "darwin", "linux"].includes(process.platform) ? process.platform : "unknown"),
  minimizeWindow: () => ipcRenderer.invoke("window:minimize"),
  toggleMaximizeWindow: () => ipcRenderer.invoke("window:toggleMaximize"),
  closeWindow: () => ipcRenderer.invoke("window:close"),
  getWindowState: () => ipcRenderer.invoke("window:getState"),
  onWindowState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("window-state", listener);
    return () => ipcRenderer.removeListener("window-state", listener);
  },
  getCapabilities: () => ipcRenderer.invoke("app:getCapabilities"),
  getStartupSettings: () => ipcRenderer.invoke("app:getStartupSettings"),
  setRunAtStartup: (enabled, options) => ipcRenderer.invoke("app:setRunAtStartup", enabled, options),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  onHotkeyTrigger: (callback) => {
    const listener = (_event, binding) => callback(binding);
    ipcRenderer.on("hotkey-trigger", listener);
    return () => ipcRenderer.removeListener("hotkey-trigger", listener);
  },
  onHotkeyRelease: (callback) => {
    const listener = (_event, binding) => callback(binding);
    ipcRenderer.on("hotkey-release", listener);
    return () => ipcRenderer.removeListener("hotkey-release", listener);
  },
  getControlSettings: () => ipcRenderer.invoke("control:getSettings"),
  installStreamDeckPlugin: () => ipcRenderer.invoke("streamdeck:install"),
  getStreamDeckStatus: () => ipcRenderer.invoke("streamdeck:status"),
  setControlSettings: (patch) => ipcRenderer.invoke("control:setSettings", patch),
  regenerateControlToken: () => ipcRenderer.invoke("control:regenerateToken"),
  pushControlAudio: (settings) => libraryRequest("control:audio", settings),
  pushControlState: (state) => controlReadyToken.then((token) => ipcRenderer.invoke("control:state", state, token)),

  controlReady: () => controlReadyToken.then((token) => ipcRenderer.invoke("control:ready", token)),
  cancelPendingControlPlayback: cancelPendingControlPlayback,
  onControlStatus: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("control-status", listener);
    return () => ipcRenderer.removeListener("control-status", listener);
  },
  onControlCommand: (callback) => {
    const listener = (_event, { requestId, ...command }) => {
      if (command.command === "control.cancel") {
        cancelControlRequest(requestId, controlCommandRequests.get(requestId), command.reason);
        return Promise.resolve();
      }
      // Apply the stop boundary at arrival, before later requests register while
      // its ordered renderer callback waits for earlier acceptance replies.
      if (command.command === "sound.stop") cancelPendingControlPlayback(command.args.soundId);
      // Register before receipt can yield, so cancellation cannot get lost
      // while main's acceptance reply is still in flight.
      const request = { cancelled: false, started: false, callback, command };
      if (requestId) controlCommandRequests.set(requestId, request);
      const start = controlCommandStarts.then(async () => {
        const token = await controlReadyToken;
        try {
          if (requestId) {
            const receipt = await ipcRenderer.invoke("control:received", requestId, token);
            if (!receipt.ok) return { skipped: true };
          }
          if (request.cancelled) return { token, result: { ok: false, code: "unavailable" } };
          request.started = true;
          // Return the operation promise inside an object: only callback
          // invocation is ordered, while completion may await saves or audio.
          return { token, result: callback({ ...command, requestId }) };
        } catch {
          return { token, result: { ok: false, code: "internal-error" } };
        }
      });
      controlCommandStarts = start.then(() => undefined, () => undefined);
      return start.then(async ({ skipped, token, result }) => {
        if (skipped) return;
        try { result = await result; } catch { result = { ok: false, code: "internal-error" }; }
        if (requestId) await ipcRenderer.invoke("control:result", requestId, result, token).catch(() => {});
      }).finally(() => {
        if (requestId) controlCommandRequests.delete(requestId);
      });
    };
    ipcRenderer.on("control-command", listener);
    return () => ipcRenderer.removeListener("control-command", listener);
  },
  getCorsairStatus: () => ipcRenderer.invoke("corsair:status"),
  onCorsairStatus: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on("corsair-status", listener);
    return () => ipcRenderer.removeListener("corsair-status", listener);
  },
  checkForUpdates: () => ipcRenderer.invoke("update:check"),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  getUpdateChannel: () => ipcRenderer.invoke("update:getChannel"),
  setUpdateChannel: (channel) => ipcRenderer.invoke("update:setChannel", channel),
  onUpdateStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("update-status", listener);
    return () => ipcRenderer.removeListener("update-status", listener);
  },
  onCapturedHotkey: (callback) => audioSubscription("hotkey-captured", callback)
});
