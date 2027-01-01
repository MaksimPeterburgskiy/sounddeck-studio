const fs = require("node:fs/promises");
const path = require("node:path");
const net = require("node:net");
const { randomUUID } = require("node:crypto");
const { promisify } = require("node:util");
const execFile = promisify(require("node:child_process").execFile);
const { setTimeout: delay } = require("node:timers/promises");

// Pulse native sample format (pulse/sample.h), independent of host endianness.
const FLOAT32LE = 5;
const SINK = "sounddeck_sink";
const MIC = "sounddeck_mic";
const MONITOR = SINK + ".monitor";
const conflict = "Another audio device uses a SoundDeck name or connection. Rename or disconnect it, then repair.";
const offline = "Can't reach your audio service. Check that PipeWire with PulseAudio support or PulseAudio is running, then repair.";
const missing = "Install PulseAudio Utilities (pactl) with your software manager, then repair.";
const failed = "Couldn't set up SoundDeck Mic. Check that your audio service allows virtual devices, then repair.";

class SetupError extends Error {}

async function pactl(...args) {
  try {
    const { stdout } = await execFile("pactl", args, {
      timeout: 3000, killSignal: "SIGKILL", env: { ...process.env, LC_ALL: "C" }
    });
    return stdout.trim();
  } catch (error) {
    if (error.code === "ENOENT") throw new SetupError(missing);
    throw new SetupError(args.includes("load-module") ? failed : offline);
  }
}

// The Electron singleton is per profile. A second profile must never race a
// load, remove another live mix, or send a second copy of the microphone.
async function claimSession() {
  const server = net.createServer(socket => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once("error", () => reject(new SetupError("Another SoundDeck window is managing the virtual mic. Close it, then repair.")));
    server.listen("\0sounddeck-mic-" + process.getuid(), () => resolve(server.unref()));
  });
}

function moduleArgs(kind, pipewire, owner) {
  // WirePlumber gives devices without a session priority zero. Even 1
  // would promote our sink above an existing unconfigured output.
  const props = `sounddeck.owner=${owner} priority.session=-1`;
  if (kind === "sink") return ["module-null-sink", "sink_name=" + SINK,
    `sink_properties='device.description="SoundDeck Sink" ${props}'`];
  // PipeWire implements remap-source with a movable loopback. If the sink
  // disappears that can start broadcasting the default speaker monitor.
  // Expose the same source with the capture side pinned to our monitor.
  if (pipewire) return ["module-loopback", "source=" + MONITOR, "source_dont_move=true",
    "source_output_properties='node.dont-fallback=true node.passive=true'",
    `sink_input_properties='media.class=Audio/Source node.name=${MIC} device.class=filter device.description="SoundDeck Mic" ${props}'`];
  return ["module-remap-source", "master=" + MONITOR, "source_name=" + MIC,
    `source_properties='device.description="SoundDeck Mic" ${props}'`];
}

function endpoint(devices, name, label) {
  const matches = devices.filter(d => d.name === name || d.description?.trim().toLowerCase() === label.toLowerCase());
  if (!matches.length) return;
  if (matches.length !== 1 || matches[0].name !== name || matches[0].description !== label) throw new SetupError(conflict);
  return matches[0];
}

function inspect({ sinks, sources, outputs, modules }) {
  const sink = endpoint(sinks, SINK, "SoundDeck Sink");
  const mic = endpoint(sources, MIC, "SoundDeck Mic");
  const monitors = sources.filter(d => d.name === MONITOR);
  const monitor = monitors[0];
  if (!sink && monitor) throw new SetupError(conflict);
  if (sink && (modules.get(sink.module)?.name !== "module-null-sink" || monitors.length !== 1 ||
      monitor.module !== sink.module || monitor.monitor.index !== sink.index || sink.monitor.index !== monitor.index)) {
    throw new SetupError(conflict);
  }
  let link;
  if (mic) {
    const module = modules.get(mic.module);
    const links = outputs.filter(o => o.module === mic.module);
    const remap = module?.name === "module-remap-source" && /(?:^|\s)master=sounddeck_sink\.monitor(?:\s|$)/.test(module.args);
    const loopback = module?.name === "module-loopback" && module.args.startsWith("source=" + MONITOR + " source_dont_move=true ");
    if (!monitor || !(remap || loopback) || links.length !== 1 || links[0].source !== monitor.index) throw new SetupError(conflict);
    link = links[0].index;
  }
  return { sink, mic, link };
}

async function snapshot(client, run) {
  // pactl 17 omits module indices even in JSON. Its tab-separated short
  // listing has them. Device and stream indices come from the live connection.
  const [sinks, sources, outputs, lines, info] = await Promise.all([
    client.getAllSinks(), client.getAllSources(), client.getSourceOutputList(),
    run("list", "short", "modules"), client.getServerInfo()
  ]);
  const modules = new Map();
  for (const line of lines.split("\n")) {
    const [index, name, args = ""] = line.split("\t");
    if (/^\d+$/.test(index)) modules.set(Number(index), { name, args });
  }
  if (!modules.size) throw new SetupError(offline);
  return { sinks, sources, outputs, modules, info };
}

function owned(device, record, graph) {
  if (!device || !record || record.cookie !== graph.info.cookie) return false;
  const module = graph.modules.get(device.module);
  return Boolean(record.owner && device.module === record.id && device.properties?.sounddeck?.owner === record.owner &&
    module?.name === record.name && module.args === record.args);
}

async function bounded(work, timeout = 4000) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new SetupError(offline)), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function localClient(run) {
  if (process.getuid() === 0) throw new SetupError("Open SoundDeck from your desktop account to set up the virtual mic.");
  const info = JSON.parse(await run("-f", "json", "info"));
  const socket = info.server_string?.replace(/^unix:/, "");
  const stat = socket?.startsWith("/") && await fs.stat(socket);
  if (info.is_local !== "yes" || !stat || !stat.isSocket() || stat.uid !== process.getuid()) {
    throw new SetupError("Use your local desktop audio service, then repair.");
  }
  // This dependency uses process.getuid() at import time. Never import it on Windows.
  const { PulseAudio } = require("pulseaudio.js");
  return new PulseAudio({ name: "SoundDeck Studio" }, undefined, socket);
}

function defaults({ sources, sinks, info }) {
  return {
    defaultInput: sources.find(d => d.name === info.defaultSource)?.description,
    defaultOutput: sinks.find(d => d.name === info.defaultSink)?.description
  };
}

// Recheck the endpoint, owner nonce, module ID and complete arguments
// immediately before unloading, on the same server connection. A stored
// index alone is never authority, even within one PipeWire session.
async function remove(session, scan, state, kind) {
  const graph = await scan();
  const source = kind === "mic";
  const device = (source ? graph.sources : graph.sinks).find(d => d.name === (source ? MIC : SINK));
  if (!owned(device, state[kind], graph)) return;
  const busy = source
    ? (graph.info.defaultSource === MIC && graph.sources.some(d => d.name !== MIC && !d.monitor.name)) ||
      graph.outputs.some(o => o.source === device.index)
    : ((graph.info.defaultSink === SINK || graph.info.defaultSource === MONITOR) && graph.sinks.length > 1) ||
      graph.outputs.some(o => o.source === device.monitor.index) ||
      (await bounded(session.getSinkInputList())).some(i => i.sink === device.index);
  if (busy) throw new SetupError("SoundDeck audio is in use. Choose different system defaults and close apps using it, then retry removal.");
  const live = await bounded(source ? session.getSourceInfo(device.index) : session.getSinkInfo(device.index));
  if (live.name !== device.name || !owned(live, state[kind], graph)) throw new SetupError(conflict);
  await bounded(session.unloadModule(live.module));
}

function createLinuxAudio({ userData, changed, reconnect, run = pactl, claim = claimSession, connect = localClient }) {
  const file = path.join(userData, "linux-audio.json");
  let queue = Promise.resolve();
  let lock, client, playback, watch;
  let serverCookie;
  let state = {};

  async function save() {
    await fs.writeFile(file + ".tmp", JSON.stringify(state), { mode: 0o600 });
    await fs.rename(file + ".tmp", file);
  }

  function close() {
    clearTimeout(watch);
    const previous = client;
    client = playback = undefined;
    previous?.sock?.destroy();
  }

  function invalidate(connection) {
    if (connection !== client) return;
    close();
    changed();
  }

  function observe(connection) {
    connection.on("event", ({ facility, operation, index }) => {
      if (client !== connection) return;
      // Chromium on Linux can miss default changes entirely. Pause writes
      // until the renderer has revalidated both sides of the graph.
      // A manually installed remap can also be moved without adding or
      // removing any devices. Recheck its actual monitor before continuing.
      if (facility === "server" || (facility === "source_output" && index === playback?.link) || (operation === "remove" &&
          ((facility === "sink" && index === playback?.sink) || (facility === "source" && index === playback?.mic)))) {
        if (playback) playback.paused = true;
        clearTimeout(watch);
        watch = setTimeout(changed, 60);
      }
    });
  }

  async function setup(action, current) {
    const disabling = action === "disable";
    if (disabling || action === "repair") close();
    const status = {};
    try {
      lock ??= await claim();
      state = await fs.readFile(file, "utf8").then(JSON.parse, error => {
        if (error.code !== "ENOENT") throw error;
        return {};
      });
      if (!state || typeof state !== "object" || Array.isArray(state)) throw new SetupError(failed);
      if (!current()) throw new SetupError(offline);
      if (disabling || action === "enable") {
        state.disabled = disabling;
        await save();
      }
      if (!client) {
        const connection = await connect(run);
        client = connection;
        connection.on("error", () => invalidate(connection));
        await bounded(connection.connect());
        observe(connection);
      }
      const session = client;
      const command = (...args) => run("--server=" + session.sockPath, ...args);
      const scan = () => bounded(snapshot(session, command));
      let graph = await scan();
      if (serverCookie !== undefined && serverCookie !== graph.info.cookie && current()) reconnect?.();
      serverCookie = graph.info.cookie;
      const pipewire = graph.info.name.includes("PipeWire");
      Object.assign(status, defaults(graph));

      const removeOwned = kind => remove(session, scan, state, kind);
      if (state.disabled) {
        if (disabling) {
          await removeOwned("mic");
          await removeOwned("sink");
        }
        const pending = !disabling && (graph.sources.some(d => owned(d, state.mic, graph)) ||
          graph.sinks.some(d => owned(d, state.sink, graph)));
        return { ...status, disabled: true, message: pending
          ? "SoundDeck devices are still installed. Close apps using them, then retry removal." : undefined };
      }

      async function load(kind) {
        if (client !== session || !current()) throw new SetupError(offline);
        const owner = randomUUID();
        const [name, ...args] = moduleArgs(kind, pipewire, owner);
        const result = await command("load-module", name, ...args);
        if (!/^\d+$/.test(result) || Number(result) >= 0xffffffff) throw new SetupError(failed);
        state[kind] = { owner, name, args: args.join(" "), id: Number(result), cookie: graph.info.cookie };
        await save();
        // WirePlumber can publish the endpoint before linking its ports.
        for (let i = 0; i < 6; i++) {
          await delay(50 * (i + 1));
          graph = await scan();
          try {
            const device = inspect(graph)[kind];
            if (owned(device, state[kind], graph)) return;
          } catch (error) {
            if (i === 5) throw error;
          }
        }
        throw new SetupError(failed);
      }

      let pair;
      try {
        pair = inspect(graph);
      } catch (error) {
        if (action !== "repair") throw error;
        await removeOwned("mic");
        graph = await scan();
        pair = inspect(graph);
      }
      try {
        if (!pair.sink) await load("sink");
        if (!pair.mic) await load("mic");
      } catch (error) {
        // Roll back only this attempt. In particular, never tear down a
        // pre-existing sink if the server refuses the second module.
        if (!pair.mic && client === session) await removeOwned("mic").catch(() => {});
        if (!pair.sink && client === session) await removeOwned("sink").catch(() => {});
        throw error;
      }
      pair = inspect(graph);
      Object.assign(status, defaults(graph));
      if (!pair.mic || !pair.sink || !current() || client !== session) throw new SetupError(failed);
      if (playback && (playback.sink !== pair.sink.index || playback.mic !== pair.mic.index || playback.link !== pair.link)) {
        close();
        return setup("check", current);
      }
      if (!playback) {
        // Chromium never requests PA_STREAM_DONT_MOVE. Both servers otherwise
        // rescue a live Web Audio send onto the default speakers on removal.
        const stream = await bounded(session.createPlaybackStream({
          index: pair.sink.index, noMove: true, adjustLatency: true,
          sampleSpec: { format: FLOAT32LE, channels: 2, rate: 48000 },
          targetLength: 15360, minimumRequest: 3840,
          properties: { "media.name": "SoundDeck Mix", "node.dont-fallback": "true", "node.dont-reconnect": "true" }
        }));
        const lost = () => invalidate(session);
        stream.on("error", lost).on("moved", lost).on("killed", lost);
        if (!current() || client !== session || stream.sink.name !== SINK || stream.sink.index !== pair.sink.index) throw new SetupError(conflict);
        playback = { stream, sink: pair.sink.index, mic: pair.mic.index, link: pair.link, token: randomUUID() };
      }
      playback.paused = false;
      return { ...status, token: playback.token };
    } catch (error) {
      close();
      if (error?.message === offline && serverCookie === undefined) serverCookie = null;
      const message = error instanceof SetupError ? error.message : failed;
      return { ...status, disabled: state?.disabled === true, message };
    }
  }

  return {
    sync(action, current = () => true) {
      if (!["check", "enable", "disable", "repair"].includes(action)) throw new Error("Unknown Linux audio action");
      queue = queue.then(() => setup(action, current));
      return queue;
    },
    write(token, samples) {
      if (!playback || playback.paused || token !== playback.token || !(samples instanceof Float32Array) || samples.length !== 960) return;
      const { stream } = playback;
      // At most 40 ms in Node in addition to the server buffer.
      if (!stream.destroyed && stream.writableLength < 4 * samples.byteLength) {
        stream.write(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
      }
    },
    close
  };
}

module.exports = { createLinuxAudio };
