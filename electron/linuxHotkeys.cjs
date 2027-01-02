const { EventEmitter } = require("node:events");
const path = require("node:path");
const { createHotkeyEngine } = require("./hotkeys.cjs");
const { createWaylandHotkeys } = require("./waylandHotkeys.cjs");

function startWorker() {
  return require("electron").utilityProcess.fork(path.join(__dirname, "x11Hook.cjs"));
}

function createLinuxHotkeys(options, env = process.env, fork = startWorker) {
  if (env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === "wayland" || !env.DISPLAY) {
    return createWaylandHotkeys(options);
  }

  let worker;
  let engine;
  let bindings = [];
  let suspended = false;
  let timer;

  function stop() {
    clearTimeout(timer);
    engine?.stop();
    engine = null;
    const previous = worker;
    worker = null;
    previous?.kill();
  }

  function install(hook, keys) {
    clearTimeout(timer);
    engine = createHotkeyEngine({ ...options, hook, keys });
    engine.setSuspended(suspended);
    return engine.register(bindings);
  }

  function fallback() {
    stop();
    options.onResults(install(null, null));
  }

  function register(list) {
    bindings = list;
    if (!list.length) {
      stop();
      return [];
    }
    if (engine) return engine.register(list);
    if (!worker) {
      try {
        const child = fork();
        worker = child;
        const hook = new EventEmitter();
        // The worker starts the native hook before sending the key map.
        hook.start = hook.stop = () => {};
        child.on("message", (message) => {
          if (worker !== child) return;
          if (message.keys) options.onResults(install(hook, message.keys));
          else hook.emit(message.type, message);
        });
        child.once("exit", () => {
          if (worker === child) fallback();
        });
        timer = setTimeout(fallback, 5000);
      } catch {
        stop();
        return install(null, null);
      }
    }
    return list.map((binding) => ({ ...binding, ok: false, reason: "hook-pending" }));
  }

  return {
    register, stop,
    setSuspended(value) {
      suspended = value;
      engine?.setSuspended(value);
    },
    getStatus: () => engine?.getStatus() || {}
  };
}

module.exports = { createLinuxHotkeys };
