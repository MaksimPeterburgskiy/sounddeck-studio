const { build } = require("../../package.json");

module.exports = {
  appId: build.appId,
  productName: build.productName,
  directories: { output: "release/linux" },
  afterPack: build.afterPack,
  // uiohook ships an N-API binary. cue-sdk has no Linux backend.
  npmRebuild: false,
  publish: null,
  files: [
    ...build.files,
    "!electron/**/*.test.mjs",
    "!node_modules/{cue-sdk,electron-updater}/**/*",
    "!**/node-gyp-build/{bin,build-test,optional}.js",
    "!node_modules/uiohook-napi/dist/{*.map,prebuild-test-noop.js}",
    "!node_modules/uiohook-napi/{src,libuiohook}/**/*",
    "!node_modules/uiohook-napi/prebuilds/!(linux-x64)/**/*"
  ],
  extraResources: [
    { from: "deepfilter", to: "deepfilter" },
    { from: "noise-models", to: "noise-models", filter: ["*.onnx", "*.wasm", "LICENSE-*", "NOTICE.txt", "manifest.json"] },
    { from: "docs/icon.png", to: "icon.png" }
  ]
};
