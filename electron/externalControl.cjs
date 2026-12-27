const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { WebSocketServer } = require("ws");
const { TOGGLE_SETTING_KEYS, TOGGLE_SETTING_DEFAULT_ON, validControlSettingValue, normalizeAttenuation } = require("./controlSettingValues.cjs");
const { MODEL_IDS } = require("./noiseSuppression.cjs");

const PROTOCOL_VERSION = 1;
const DEFAULT_PORT = 41730;
const MAX_PAYLOAD = 64 * 1024;
const MAX_CLIENTS = 64;
const MAX_PENDING_COMMANDS = 32;
const MAX_BUFFERED = 8 * 1024 * 1024;
// Bound encoded image data, leaving ample envelope headroom below the plugin's
// 16 MiB receive limit. Imported artwork is preserved in the app's library.
const MAX_IMAGE_DATA_BYTES = 8 * 1024 * 1024;
// Budget the published summary by size rather than count, so ordinary libraries
// are never cut while hostile titles can't approach the plugin's 16 MiB frames.
const MAX_SUMMARY_BYTES = 8 * 1024 * 1024;
const MAX_SUMMARY_TITLE_LENGTH = 256;
const MAX_SUMMARY_COLOR_LENGTH = 32;
const HTTP_PRESS_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_PRESSES = 4096;
const VOLUME_BUSES = ["micVirtual", "micMonitor", "soundboardVirtual", "soundboardMonitor"];

function audioState(value) {
  const settings = Object.fromEntries(TOGGLE_SETTING_KEYS.map((key) => [key, typeof value?.[key] === "boolean" ? value[key] : TOGGLE_SETTING_DEFAULT_ON.includes(key)]));
  settings.noiseSuppressionModel = MODEL_IDS.includes(value?.noiseSuppressionModel) ? value.noiseSuppressionModel : "dfn3";
  settings.noiseSuppressionAttenuationDb = normalizeAttenuation(value?.noiseSuppressionAttenuationDb);
  const volumes = Object.fromEntries(VOLUME_BUSES.map((bus) => [bus, {
    value: Number.isFinite(value?.[`${bus}Volume`]) ? Math.min(1, Math.max(0, value[`${bus}Volume`])) : 1,
    muted: value?.[`${bus}Muted`] === true
  }]));
  return { settings, volumes };
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fields(value, allowed) {
  return object(value) && Object.keys(value).every((key) => allowed.includes(key));
}

function text(value, limit = 256) {
  return typeof value === "string" && value.length > 0 && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value);
}

function id(value) {
  return text(value, 128) && /^[a-zA-Z0-9_-]+$/.test(value);
}

function validPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function sameBoards(previous, next) {
  return previous.length === next.length && next.every((board, index) => {
    const before = previous[index];
    return board.id === before.id && board.name === before.name && board.color === before.color
      && board.sounds.length === before.sounds.length && board.sounds.every((sound, soundIndex) => {
        const old = before.sounds[soundIndex];
        return sound.id === old.id && sound.title === old.title && sound.color === old.color && sound.hasImage === old.hasImage;
      });
  });
}

function sameImages(previous, next) {
  if (previous.size !== next.size) return false;
  // Compare in insertion order after duplicate IDs have resolved to their last valid image.
  const entries = previous.entries();
  for (const [id, image] of next) {
    const [oldId, oldImage] = entries.next().value;
    if (id !== oldId || image !== oldImage) return false;
  }
  return true;
}

function validateCommand(command, args) {
  if (!object(args)) return "invalid-args";
  switch (command) {
    case "sound.play":
      return fields(args, ["soundId", "boardId", "title"]) && id(args.soundId)
        && (args.boardId === undefined || id(args.boardId))
        && (args.title === undefined || text(args.title)) ? null : "invalid-args";
    case "sound.press":
      return fields(args, ["soundId", "boardId", "title", "pressId"]) && id(args.soundId) && id(args.pressId)
        && (args.boardId === undefined || id(args.boardId))
        && (args.title === undefined || text(args.title)) ? null : "invalid-args";
    case "sound.release":
      return fields(args, ["pressId"]) && id(args.pressId) ? null : "invalid-args";
    case "sound.stop":
    case "sound.image":
      return fields(args, ["soundId"]) && id(args.soundId) ? null : "invalid-args";
    case "board.activate":
      return fields(args, ["boardId"]) && id(args.boardId) ? null : "invalid-args";
    case "board.cycle":
      return fields(args, ["direction"]) && (args.direction === undefined || args.direction === 1 || args.direction === -1) ? null : "invalid-args";
    case "setting.set":
      return fields(args, ["key", "value"]) && validControlSettingValue(args.key, args.value) ? null : "invalid-args";
    case "setting.toggle":
      return fields(args, ["key"]) && TOGGLE_SETTING_KEYS.includes(args.key) ? null : "invalid-args";
    case "volume.set":
      return fields(args, ["bus", "value"]) && VOLUME_BUSES.includes(args.bus) && Number.isFinite(args.value) && args.value >= 0 && args.value <= 1 ? null : "invalid-args";
    case "volume.adjust":
      return fields(args, ["bus", "delta"]) && VOLUME_BUSES.includes(args.bus) && Number.isFinite(args.delta) ? null : "invalid-args";
    case "volume.mute":
      return fields(args, ["bus", "muted"]) && VOLUME_BUSES.includes(args.bus) && (args.muted === undefined || typeof args.muted === "boolean") ? null : "invalid-args";
    case "playback.stopAll":
    case "library.get":
      return fields(args, []) ? null : "invalid-args";
    default:
      return "unknown-command";
  }
}

function launcherPath(execPath, platform = process.platform, packaged = false, env = process.env) {
  // Portable Electron runs from a temporary extraction that disappears on exit.
  const portable = env.PORTABLE_EXECUTABLE_FILE;
  if (platform === "win32" && typeof portable === "string"
    && path.win32.isAbsolute(portable) && /^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/])/i.test(portable) && /\.exe$/i.test(portable)
    && !/[\x00-\x1f\x7f]/.test(portable)) return portable;
  if (packaged && platform === "darwin") {
    const bundle = execPath.match(/^(.+\.app)\/Contents\/MacOS\/[^/]+$/);
    if (bundle) return bundle[1];
  }
  return execPath;
}

function createExternalControlBridge({
  userData, appVersion, appPath,
  onCommand = () => ({ ok: false, code: "unavailable" }),
  onStateChange = () => {},
  readImage = (image) => image,
  createServer = http.createServer,
  createWebSocketServer = (options) => new WebSocketServer(options),
  fileSystem = fs,
  randomBytes = crypto.randomBytes,
  now = Date.now,
  defaultPort = DEFAULT_PORT,
  helloTimeoutMs = 5000,
  cooldownMs = 30000,
  operationTimeoutMs = 60000,
  httpPressTimeoutMs = HTTP_PRESS_TIMEOUT_MS
}) {
  const stateFile = path.join(userData, "external-control.json");
  let settings = { enabled: false, port: defaultPort, token: "", allowLan: false };
  let error = null;
  let server = null;
  let webSockets = null;
  let initialized = false;
  let stopped = false;
  let queue = Promise.resolve();
  let library = { boards: [] };
  let images = new Map();
  let libraryPublished = false;
  let documentToken = null;
  let generation = 0;
  let appliedLibraryGeneration = 0;
  let appliedLiveGeneration = 0;
  let appliedAudioGeneration = 0;
  // Both library and live updates can publish the active board.
  let appliedBoardGeneration = 0;

  // Capture ownership when work is requested, before any asynchronous reads.
  function beginUpdate(token = documentToken) {
    if (token !== documentToken) return null;
    return { token, generation: ++generation };
  }

  function ownsDocument(owner) {
    return Boolean(owner && owner.token === documentToken);
  }

  function currentUpdate(owner, appliedGeneration) {
    return ownsDocument(owner) && owner.generation >= appliedGeneration;
  }

  function setDocument(token) {
    if (token !== documentToken) void releaseAll(presses);
    documentToken = token;
    updateLiveState({ playback: [] }, beginUpdate());
  }
  let live = { activeBoardId: "", playback: [] };
  let audio = audioState();
  const missingImages = new Set();
  const clients = new Map();
  const failures = new Map();
  const pendingHttpCommands = new Map();
  const httpControllers = new Set();
  const sessionControllers = new Map();
  const sessionPresses = new Map();
  const presses = new Set();
  const httpPresses = new Map();

  function abortCommands(controllers) {
    for (const cancellation of [...(controllers || [])]) cancellation.abort();
  }

  function revokeSession(ws) {
    abortCommands(sessionControllers.get(ws));
    void releaseAll(sessionPresses.get(ws)?.values() || []);
    if (clients.delete(ws)) notify();
  }

  function getState() {
    return { ...settings, listening: Boolean(server?.listening), error, clients: [...clients.values()] };
  }

  function notify() {
    onStateChange(getState());
  }

  function getLibrary() {
    return { ...library, activeBoardId: live.activeBoardId };
  }

  function getSnapshot() {
    return { ...live, library: getLibrary(), ...audio };
  }

  function canSend(ws) {
    if (ws.readyState !== 1) return false;
    if (ws.bufferedAmount > MAX_BUFFERED) {
      revokeSession(ws);
      ws.terminate();
      return false;
    }
    return true;
  }

  function send(ws, message) {
    if (canSend(ws)) ws.send(JSON.stringify(message));
  }

  function event(name, data) {
    let encoded;
    for (const ws of clients.keys()) {
      if (!canSend(ws)) continue;
      encoded ??= JSON.stringify({ type: "event", event: name, data });
      ws.send(encoded);
    }
  }

  function updateLiveState(state, owner = beginUpdate()) {
    if (!currentUpdate(owner, appliedLiveGeneration)) return false;
    if (!fields(state, ["activeBoardId", "playback"]) || (state.activeBoardId !== undefined && (typeof state.activeBoardId !== "string"
      || (state.activeBoardId !== "" && !id(state.activeBoardId)))) || !Array.isArray(state.playback)
      || state.playback.length > 4096 || !state.playback.every((voice) => fields(voice, ["soundId", "startedAt", "duration", "loop"])
        && id(voice.soundId) && Number.isFinite(voice.startedAt) && voice.startedAt >= 0
        && Number.isFinite(voice.duration) && voice.duration > 0 && typeof voice.loop === "boolean")) {
      throw new Error("Invalid control state");
    }
    const updatesBoard = state.activeBoardId !== undefined && currentUpdate(owner, appliedBoardGeneration);
    const activeBoardId = updatesBoard ? state.activeBoardId : live.activeBoardId;
    const boardChanged = live.activeBoardId !== activeBoardId;
    const playbackChanged = JSON.stringify(live.playback) !== JSON.stringify(state.playback);
    appliedLiveGeneration = owner.generation;
    if (updatesBoard) appliedBoardGeneration = owner.generation;
    live = { activeBoardId, playback: state.playback.map((voice) => ({ ...voice })) };
    if (boardChanged) event("board.changed", { activeBoardId: live.activeBoardId });
    if (playbackChanged) event("playback.changed", live.playback);
    return true;
  }

  function publishAudioChanges(previous) {
    if (JSON.stringify(previous.settings) !== JSON.stringify(audio.settings)) event("settings.changed", audio.settings);
    if (JSON.stringify(previous.volumes) !== JSON.stringify(audio.volumes)) event("volumes.changed", audio.volumes);
  }

  // Mixer gestures publish settings without resending every board and image.
  function updateAudio(settings, owner = beginUpdate()) {
    if (!currentUpdate(owner, appliedAudioGeneration)) return false;
    const previous = audio;
    appliedAudioGeneration = owner.generation;
    audio = audioState(settings);
    publishAudioChanges(previous);
    return true;
  }

  function updateLibrary(value, owner = beginUpdate()) {
    if (!currentUpdate(owner, appliedLibraryGeneration)) return false;
    const requestedBoardId = value?.activeBoardId ?? "";
    if (typeof requestedBoardId !== "string" || (requestedBoardId !== "" && !id(requestedBoardId))) throw new Error("Invalid active board");
    // A pending library load can supply the boards without reverting newer audio.
    const previousAudio = audio;
    const nextAudio = currentUpdate(owner, appliedAudioGeneration) ? audioState(value?.settings) : audio;
    const boards = [];
    // Reserve the envelope and the longest valid active ID, including the
    // completeness marker, before accounting for metadata entries.
    let summaryBytes = Buffer.byteLength(JSON.stringify({ boards: [], activeBoardId: "x".repeat(128), incomplete: true }));
    let incomplete = false;
    const fits = (entry) => {
      summaryBytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (summaryBytes > MAX_SUMMARY_BYTES) incomplete = true;
      return !incomplete;
    };
    const nextImages = new Map();
    summarize: for (const board of Array.isArray(value?.boards) ? value.boards : []) {
      if (!id(board?.id)) continue;
      const sounds = [];
      const summary = { id: board.id, name: typeof board.name === "string" ? board.name.slice(0, MAX_SUMMARY_TITLE_LENGTH) : "",
        color: typeof board.color === "string" ? board.color.slice(0, MAX_SUMMARY_COLOR_LENGTH) : "", sounds };
      if (!fits(summary)) break;
      boards.push(summary);
      for (const sound of Array.isArray(board.sounds) ? board.sounds : []) {
        if (!id(sound?.id)) continue;
        const entry = { id: sound.id, title: typeof sound.title === "string" ? sound.title.slice(0, MAX_SUMMARY_TITLE_LENGTH) : "",
          color: typeof sound.color === "string" ? sound.color.slice(0, MAX_SUMMARY_COLOR_LENGTH) : "", hasImage: Boolean(sound.image) };
        if (!fits(entry)) break summarize;
        sounds.push(entry);
        if (typeof sound.image === "string" && /^(?:data:image\/[a-zA-Z0-9.+-]+;base64,|file:)/.test(sound.image)) nextImages.set(sound.id, sound.image);
      }
    }
    // Images are fetched separately, but replacing one must invalidate client caches.
    const changed = !libraryPublished || (library.incomplete === true) !== incomplete
      || !sameBoards(library.boards, boards) || !sameImages(images, nextImages);
    const updatesBoard = currentUpdate(owner, appliedBoardGeneration);
    const activeBoardId = updatesBoard
      // Budgeting controls metadata, not the desktop's selected board.
      ? (Array.isArray(value?.boards) ? value.boards : []).find((board) => board?.id === requestedBoardId)?.id || boards[0]?.id || ""
      : live.activeBoardId;
    const boardChanged = live.activeBoardId !== activeBoardId;
    appliedLibraryGeneration = owner.generation;
    if (nextAudio !== audio) appliedAudioGeneration = owner.generation;
    if (updatesBoard) appliedBoardGeneration = owner.generation;
    libraryPublished = true;
    library = { boards, ...(incomplete ? { incomplete: true } : {}) };
    images = nextImages;
    live = { ...live, activeBoardId };
    audio = nextAudio;
    if (changed) {
      missingImages.clear();
      event("library.changed", getLibrary());
    }
    if (boardChanged) event("board.changed", { activeBoardId });
    publishAudioChanges(previousAudio);
    return true;
  }

  // A client caches a missing icon until library.changed, even when the same
  // file is repaired in place and the library fingerprint doesn't change.
  function imageAvailable(image) {
    if (missingImages.delete(image)) event("library.changed", getLibrary());
  }

  async function forward(command, args, cancellation) {
    // A minute accommodates large decodes while bounding hung renderer work.
    // Abort requests cancellation; only the renderer can acknowledge its outcome.
    // Releases remain fire-and-forget and have no operation controller.
    const deadline = cancellation && new AbortController();
    const deadlineTimer = cancellation && setTimeout(() => {
      cancellation.abort("operation-timeout");
      // Disconnect may have consumed the request's one-shot abort already.
      deadline.abort("operation-timeout");
    }, operationTimeoutMs);
    deadlineTimer?.unref?.();
    try {
      return await onCommand({ command, args }, cancellation?.signal, deadline?.signal);
    } catch {
      return { ok: false, code: "internal-error" };
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  async function releasePress(record) {
    if (!presses.has(record)) return { ok: true };
    record.owner.delete(record.publicId);
    presses.delete(record);
    clearTimeout(record.timer);
    return forward("sound.release", { pressId: record.internalId });
  }

  async function releaseAll(records) {
    await Promise.all([...records].map(releasePress));
  }

  async function dispatch(command, args, cancellation, owner = httpPresses) {
    const invalid = validateCommand(command, args);
    if (invalid) return { ok: false, code: invalid };
    if (!settings.enabled || stopped || !server) return { ok: false, code: "disabled" };
    if (command === "sound.release") {
      const record = owner.get(args.pressId);
      return record ? releasePress(record) : { ok: true };
    }
    const sounds = library.boards.flatMap((board) => board.sounds);
    if (command === "library.get") return { ok: true, data: getLibrary() };
    if (command.startsWith("sound.")) {
      let sound = sounds.find((candidate) => candidate.id === args.soundId);
      if (!sound && !library.incomplete && (command === "sound.play" || command === "sound.press") && args.boardId && args.title) {
        const matches = library.boards.find((board) => board.id === args.boardId)?.sounds.filter((candidate) => candidate.title === args.title) || [];
        // At the truncation boundary distinct original titles may collide.
        // Preserve first-duplicate lookup for shorter, untruncated titles.
        sound = args.title.length === MAX_SUMMARY_TITLE_LENGTH && matches.length > 1 ? undefined : matches[0];
      }
      if (!sound) return { ok: false, code: "not-found" };
      if (command === "sound.image") {
        const image = images.get(sound.id);
        const data = { image: image ? await readImage(image) : null };
        if (image && !data.image) missingImages.add(image);
        if (Buffer.byteLength(JSON.stringify(data)) > MAX_IMAGE_DATA_BYTES) return { ok: false, code: "payload-too-large" };
        return { ok: true, data };
      }
      if (command === "sound.press") {
        if (owner.has(args.pressId)) return { ok: false, code: "invalid-args" };
        if (presses.size >= MAX_PRESSES) return { ok: false, code: "busy" };
        const record = { soundId: sound.id, owner, publicId: args.pressId, internalId: `external-${crypto.randomUUID()}`, timer: null };
        owner.set(record.publicId, record);
        presses.add(record);
        if (owner === httpPresses) {
          record.timer = setTimeout(() => { void releasePress(record); }, httpPressTimeoutMs);
          record.timer.unref?.();
        }
        const result = await forward(command, { soundId: sound.id, pressId: record.internalId }, cancellation);
        if (!result.ok && owner.get(record.publicId) === record) await releasePress(record);
        return result;
      }
      args = { soundId: sound.id };
    }
    if (command === "board.activate" && !library.boards.some((board) => board.id === args.boardId)) return { ok: false, code: "not-found" };
    if (command === "sound.stop" || command === "playback.stopAll") {
      const held = [...presses].filter((record) => command === "playback.stopAll" || record.soundId === args.soundId);
      // Invoke release synchronously before dispatching the stop, without yielding
      // to later commands while cancellation is being delivered.
      const releases = held.map(releasePress);
      const result = await forward(command, args, cancellation);
      await Promise.all(releases);
      return result;
    }
    return forward(command, args, cancellation);
  }

  function serial(operation) {
    const pending = queue.then(operation).catch(async (caught) => {
      await closeServer();
      error = { code: caught.code || "initialization-error", message: "Could not initialize or save external control. Check your app data folder." };
      notify();
      return getState();
    });
    queue = pending.catch(() => {});
    return pending;
  }

  async function persist(next = settings) {
    const data = { enabled: next.enabled, protocol: PROTOCOL_VERSION, host: next.allowLan ? "0.0.0.0" : "127.0.0.1",
      port: next.port, token: next.token, allowLan: next.allowLan, appVersion, appPath };
    await fileSystem.mkdir(userData, { recursive: true });
    const temporary = `${stateFile}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      await fileSystem.writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      if (process.platform !== "win32") await fileSystem.chmod(temporary, 0o600);
      await fileSystem.rename(temporary, stateFile);
    } finally {
      await fileSystem.unlink(temporary).catch(() => {});
    }
  }

  async function initialize() {
    if (initialized) return;
    let stored;
    try {
      stored = JSON.parse(await fileSystem.readFile(stateFile, "utf8"));
    } catch (caught) {
      if (caught.code !== "ENOENT" && !(caught instanceof SyntaxError)) throw caught;
    }
    settings = {
      enabled: stored?.enabled === true,
      allowLan: stored?.allowLan === true,
      port: validPort(stored?.port) ? stored.port : defaultPort,
      token: typeof stored?.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(stored.token) ? stored.token : randomBytes(32).toString("base64url")
    };
    await persist();
    initialized = true;
  }

  function isThrottled(address) {
    const record = failures.get(address);
    if (!record) return false;
    if (record.until > now()) return true;
    if (now() - record.at > 60000 || record.until) failures.delete(address);
    return false;
  }

  function authFailure(address) {
    isThrottled(address);
    const record = failures.get(address) || { count: 0, until: 0 };
    record.count += 1;
    record.at = now();
    if (record.count >= 5) record.until = now() + cooldownMs;
    if (failures.size >= 1024 && !failures.has(address)) failures.delete(failures.keys().next().value);
    failures.set(address, record);
  }

  function authenticated(token) {
    // Compare fixed-length digests, including for malformed or missing tokens.
    const expected = crypto.createHash("sha256").update(settings.token).digest();
    const supplied = crypto.createHash("sha256").update(typeof token === "string" ? token : "").digest();
    return crypto.timingSafeEqual(expected, supplied);
  }

  function requestError(req) {
    if (!settings.enabled || stopped || !server) return [503, "disabled"];
    if (Object.hasOwn(req.headers, "origin")) return [403, "forbidden"];
    const port = server?.address()?.port || settings.port;
    if (!settings.allowLan && ![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return [403, "forbidden"];
    if (isThrottled(req.socket.remoteAddress)) return [429, "rate-limited"];
    return null;
  }

  function errorMessage(code) {
    return { type: "error", code, message: code, protocol: PROTOCOL_VERSION };
  }

  function respond(res, status, body) {
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...(status >= 400 ? { Connection: "close" } : {}) });
    res.end(JSON.stringify(body));
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let bytes = 0;
      const chunks = [];
      req.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > MAX_PAYLOAD) {
          chunks.length = 0;
          reject(new Error("payload-too-large"));
        } else chunks.push(chunk);
      });
      req.on("error", () => reject(new Error("invalid-args")));
      req.on("aborted", () => reject(new Error("invalid-args")));
      req.on("end", () => {
        if (bytes > MAX_PAYLOAD) return;
        try {
          resolve(bytes ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
        } catch {
          reject(new Error("invalid-args"));
        }
      });
    });
  }

  async function handleHttp(req, res) {
    const rejected = requestError(req);
    if (rejected) return respond(res, rejected[0], errorMessage(rejected[1]));
    const authorization = req.headers.authorization;
    const token = typeof authorization === "string" && authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (!authenticated(token)) {
      if (token.length > 0) authFailure(req.socket.remoteAddress);
      return respond(res, 401, errorMessage("unauthorized"));
    }
    if (Number(req.headers["content-length"]) > MAX_PAYLOAD) return respond(res, 413, errorMessage("payload-too-large"));
    if (req.method === "GET" && (Number(req.headers["content-length"]) > 0 || req.headers["transfer-encoding"])) return respond(res, 400, errorMessage("invalid-args"));
    const url = req.url;
    if (/^\/v\d+(?:\/|$)/.test(url) && !url.startsWith("/v1/")) return respond(res, 400, errorMessage("protocol-mismatch"));
    if (req.method === "GET" && url === "/v1/state") return respond(res, 200, getSnapshot());
    if (req.method === "GET" && url === "/v1/library") return respond(res, 200, getLibrary());
    if (req.method !== "POST") return respond(res, 404, errorMessage("not-found"));
    let command;
    let routeArgs = {};
    let allowedBody = [];
    const sound = url.match(/^\/v1\/sounds\/([^/]+)\/(play|stop|press)$/);
    const release = url.match(/^\/v1\/presses\/([^/]+)\/release$/);
    const board = url.match(/^\/v1\/boards\/([^/]+)\/activate$/);
    const setting = url.match(/^\/v1\/settings\/([^/]+)$/);
    const volume = url.match(/^\/v1\/volumes\/([^/]+)$/);
    if (sound) {
      command = `sound.${sound[2]}`;
      routeArgs = { soundId: sound[1] };
      if (sound[2] === "play" || sound[2] === "press") allowedBody = ["boardId", "title"];
      if (sound[2] === "press") routeArgs.pressId = crypto.randomUUID();
    } else if (release) {
      command = "sound.release";
      routeArgs = { pressId: release[1] };
    } else if (board) {
      command = "board.activate";
      routeArgs = { boardId: board[1] };
    } else if (url === "/v1/boards/cycle") {
      command = "board.cycle";
      allowedBody = ["direction"];
    } else if (setting) {
      routeArgs = { key: setting[1] };
      allowedBody = ["value", "toggle"];
    } else if (volume) {
      routeArgs = { bus: volume[1] };
      allowedBody = ["value", "delta", "muted", "toggleMute"];
    } else if (url === "/v1/stop-all") command = "playback.stopAll";
    else return respond(res, 404, errorMessage("not-found"));
    const address = req.socket.remoteAddress;
    if ((pendingHttpCommands.get(address) || 0) >= MAX_PENDING_COMMANDS) {
      return respond(res, 503, { ok: false, code: "busy" });
    }
    // Reserve before reading the body so streaming requests share the same bound.
    pendingHttpCommands.set(address, (pendingHttpCommands.get(address) || 0) + 1);
    try {
      const body = await readBody(req);
      if (!fields(body, allowedBody)) return respond(res, 400, errorMessage("invalid-args"));
      let args = { ...body, ...routeArgs };
      if (setting || volume) {
        if (Object.keys(body).length !== 1) return respond(res, 400, errorMessage("invalid-args"));
        if (setting) {
          if (Object.hasOwn(body, "toggle")) {
            if (body.toggle !== true) return respond(res, 400, errorMessage("invalid-args"));
            command = "setting.toggle";
            args = routeArgs;
          } else command = "setting.set";
        } else if (Object.hasOwn(body, "toggleMute")) {
          if (body.toggleMute !== true) return respond(res, 400, errorMessage("invalid-args"));
          command = "volume.mute";
          args = routeArgs;
        } else command = Object.hasOwn(body, "value") ? "volume.set" : Object.hasOwn(body, "delta") ? "volume.adjust" : "volume.mute";
      }
      // Recheck after body receipt: settings/token may change while a request streams.
      if (!settings.enabled || stopped) return respond(res, 503, errorMessage("disabled"));
      if (!authenticated(authorization.slice(7))) return respond(res, 401, errorMessage("unauthorized"));
      // Body/header deadlines still apply; decoding/routing owns the response
      // lifetime once an authenticated command has been fully received.
      res.setTimeout(0);
      const cancellation = new AbortController();
      httpControllers.add(cancellation);
      const disconnected = () => {
        if (res.writableFinished) return;
        cancellation.abort();
        if (command === "sound.press") {
          const record = httpPresses.get(args.pressId);
          if (record) void releasePress(record);
        }
      };
      res.once("close", disconnected);
      // An accepted press still needs cleanup if the client disconnects while
      // its generated ID is waiting for the response to flush.
      res.once("finish", () => res.removeListener("close", disconnected));
      if (res.destroyed) cancellation.abort();
      let result;
      try {
        result = await dispatch(command, args, cancellation);
      } finally {
        httpControllers.delete(cancellation);
      }
      const status = result.ok ? 200 : result.code === "not-found" ? 404 : result.code === "busy" || result.code === "unavailable" || result.code === "disabled" ? 503 : result.code === "internal-error" ? 500 : 400;
      respond(res, status, result.ok && command === "sound.press" ? { ok: true, data: { pressId: args.pressId } } : result);
    } catch (caught) {
      respond(res, caught.message === "payload-too-large" ? 413 : 400, errorMessage(caught.message));
    } finally {
      const remaining = pendingHttpCommands.get(address) - 1;
      if (remaining) pendingHttpCommands.set(address, remaining);
      else pendingHttpCommands.delete(address);
    }
  }

  function rejectSocket(ws, code) {
    revokeSession(ws);
    send(ws, errorMessage(code));
    ws.close(1008, code);
    const timer = setTimeout(() => ws.terminate(), 250);
    timer.unref?.();
    ws.once("close", () => clearTimeout(timer));
  }

  function connect(ws, req) {
    const address = req.socket.remoteAddress;
    const pendingCommands = new Set();
    sessionControllers.set(ws, pendingCommands);
    const ownedPresses = new Map();
    sessionPresses.set(ws, ownedPresses);
    const timer = setTimeout(() => rejectSocket(ws, "unauthorized"), helloTimeoutMs);
    timer.unref?.();
    ws.on("error", () => revokeSession(ws));
    ws.on("close", () => {
      clearTimeout(timer);
      revokeSession(ws);
      sessionControllers.delete(ws);
      sessionPresses.delete(ws);
    });
    ws.on("message", async (data, binary) => {
      if (ws.readyState !== 1) return;
      let message;
      try {
        if (binary) throw new Error();
        message = JSON.parse(data.toString());
      } catch {
        clearTimeout(timer);
        rejectSocket(ws, "invalid-message");
        return;
      }
      if (!clients.has(ws)) {
        clearTimeout(timer);
        if (isThrottled(address)) return rejectSocket(ws, "rate-limited");
        if (message?.type !== "hello") return rejectSocket(ws, "invalid-message");
        if (Number.isInteger(message.protocol) && message.protocol !== PROTOCOL_VERSION) return rejectSocket(ws, "protocol-mismatch");
        const hasToken = typeof message.token === "string" && message.token.length > 0;
        if (!fields(message, ["type", "protocol", "token", "client"])
          || !Number.isInteger(message.protocol) || (message.token !== undefined && (typeof message.token !== "string" || message.token.length > 256))
          || !fields(message.client, ["name", "version", "distribution"]) || !text(message.client.name, 128) || !text(message.client.version, 64)
          || (message.client.distribution !== undefined && !["github", "marketplace"].includes(message.client.distribution))) {
          // Schema rejection is not a credential mismatch (for example, a newer
          // client can send metadata that this server does not understand).
          return rejectSocket(ws, "invalid-message");
        }
        if (!authenticated(message.token)) {
          if (hasToken) authFailure(address);
          return rejectSocket(ws, "unauthorized");
        }
        clients.set(ws, { name: message.client.name, version: message.client.version,
          ...(message.client.distribution !== undefined ? { distribution: message.client.distribution } : {}) });
        send(ws, { type: "welcome", protocol: PROTOCOL_VERSION, app: { version: appVersion }, state: getSnapshot() });
        notify();
        return;
      }
      if (!fields(message, ["type", "id", "command", "args"]) || message.type !== "command" || !id(message.id) || typeof message.command !== "string") {
        return rejectSocket(ws, "invalid-message");
      }
      if (pendingCommands.size >= MAX_PENDING_COMMANDS) {
        send(ws, { type: "result", id: message.id, ok: false, code: "busy" });
        return;
      }
      const cancellation = new AbortController();
      pendingCommands.add(cancellation);
      try {
        const result = await dispatch(message.command, message.args, cancellation, ownedPresses);
        send(ws, { type: "result", id: message.id, ...result });
      } finally {
        pendingCommands.delete(cancellation);
      }
    });
  }

  async function closeServer(code = "disabled") {
    const oldServer = server;
    const oldSockets = webSockets;
    server = null;
    webSockets = null;
    abortCommands(httpControllers);
    for (const ws of oldSockets?.clients || []) {
      revokeSession(ws);
      send(ws, errorMessage(code));
      ws.terminate();
    }
    await releaseAll(presses);
    clients.clear();
    oldSockets?.close();
    if (oldServer) {
      const closed = new Promise((resolve) => oldServer.close(resolve));
      oldServer.closeAllConnections?.();
      await closed;
    }
    notify();
  }

  async function listen() {
    if (!settings.enabled || stopped || server) return;
    error = null;
    const listener = createServer((req, res) => { void handleHttp(req, res); });
    const sockets = createWebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
    server = listener;
    webSockets = sockets;
    listener.requestTimeout = 10000;
    listener.headersTimeout = 10000;
    listener.setTimeout(10000, (socket) => socket.destroy());
    listener.on("upgrade", (req, socket, head) => {
      // HTTP no longer handles socket errors once an upgrade reaches us.
      socket.on("error", () => socket.destroy());
      const rejected = requestError(req) || (req.url !== "/" ? [404, "not-found"] : null)
        || (sockets.clients.size >= MAX_CLIENTS ? [503, "busy"] : null);
      if (rejected) {
        const body = JSON.stringify(errorMessage(rejected[1]));
        socket.end(`HTTP/1.1 ${rejected[0]} Rejected\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, () => socket.destroy());
        return;
      }
      sockets.handleUpgrade(req, socket, head, (ws) => {
        sockets.emit("connection", ws, req);
      });
    });
    sockets.on("connection", connect);
    sockets.on("error", () => {});
    try {
      await new Promise((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(settings.port, settings.allowLan ? "0.0.0.0" : "127.0.0.1", () => {
          listener.removeListener("error", reject);
          resolve();
        });
      });
      listener.on("error", () => { error = { code: "listen-error", message: "External control stopped. Turn it off and back on." }; void closeServer(); });
      if (stopped) return closeServer();
      if (settings.port === 0) {
        settings.port = listener.address().port;
        await persist();
      }
    } catch (caught) {
      await closeServer();
      error = { code: caught.code || "listen-error", message: caught.code === "EADDRINUSE" ? "Port is already in use. Choose another port." : "Could not start external control." };
    }
    notify();
  }

  function start(loadLibrary) {
    stopped = false;
    const owner = { token: documentToken, generation };
    return serial(async () => {
      await initialize();
      if (loadLibrary && !libraryPublished) {
        try {
          const value = await loadLibrary();
          updateLibrary(value, owner);
        } catch (caught) {
          // A failed obsolete read cannot take a newer renderer cache offline.
          if (currentUpdate(owner, appliedLibraryGeneration)) throw caught;
        }
      }
      error = null;
      await listen();
      notify();
      return getState();
    });
  }

  function stop() {
    stopped = true;
    return closeServer();
  }

  function getSettings() {
    return serial(async () => {
      await initialize();
      return getState();
    });
  }

  function setSettings(patch) {
    return serial(async () => {
      await initialize();
      if (!fields(patch, ["enabled", "port", "allowLan"]) || (patch.port !== undefined && !validPort(patch.port))
        || (patch.enabled !== undefined && typeof patch.enabled !== "boolean") || (patch.allowLan !== undefined && typeof patch.allowLan !== "boolean")) {
        return { ...getState(), error: { code: "invalid-settings", message: "Enter a port from 1 to 65535." } };
      }
      const next = { ...settings, ...patch };
      await persist(next);
      settings = next;
      await closeServer();
      error = null;
      await listen();
      notify();
      return getState();
    });
  }

  function regenerateToken() {
    return serial(async () => {
      await initialize();
      const next = { ...settings, token: randomBytes(32).toString("base64url") };
      await persist(next);
      settings = next;
      abortCommands(httpControllers);
      for (const ws of webSockets?.clients || []) rejectSocket(ws, "unauthorized");
      await releaseAll(presses);
      clients.clear();
      notify();
      return getState();
    });
  }

  return { start, stop, getState, getSettings, setSettings, regenerateToken, beginUpdate, setDocument, updateLibrary, updateAudio, imageAvailable, updateLiveState, getSnapshot };
}

module.exports = { createExternalControlBridge, launcherPath, PROTOCOL_VERSION, DEFAULT_PORT, MAX_IMAGE_DATA_BYTES, HTTP_PRESS_TIMEOUT_MS };
