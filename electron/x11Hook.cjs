// A missing X server or RECORD extension can abort libuiohook during
// startup, before JavaScript gets an exception. Only load it in this process.
const { uIOhook, UiohookKey } = require("uiohook-napi");
for (const type of ["keydown", "keyup"]) {
  uIOhook.on(type, ({ keycode }) => process.parentPort.postMessage({ type, keycode }));
}
uIOhook.start();
process.parentPort.postMessage({ keys: UiohookKey });
