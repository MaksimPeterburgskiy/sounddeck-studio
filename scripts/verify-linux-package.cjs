// Run with the packaged Electron as Node so fs sees both ASAR and unpacked files.
const assert = require("node:assert/strict");
const { createHash, createPublicKey } = require("node:crypto");
const { accessSync, constants, existsSync, readFileSync, readdirSync } = require("node:fs");
const { dirname, join } = require("node:path");

const app = dirname(process.execPath);
const resources = join(app, "resources");
const modules = join(resources, "app.asar", "node_modules");
assert.equal(process.platform, "linux");
assert.equal(process.arch, "x64");
assert.ok(process.versions.electron);
assert.equal(createPublicKey(readFileSync(join(resources, "app.asar", "electron/linux-update-public.pem"))).asymmetricKeyType, "ml-dsa-87");
assert.ok(existsSync(join(resources, "app.asar", "electron/linuxUpdate.cjs")));
if (!process.env.FLATPAK_ID) {
  accessSync(join(app, "../../bin/sounddeck-studio"), constants.X_OK);
  accessSync(join(app, "extract-update.py"));
}
if (process.argv[2]) {
  const pkg = JSON.parse(readFileSync(join(resources, "app.asar", "package.json")));
  assert.equal(pkg.version, process.argv[2]);
}
assert.ok(existsSync(join(resources, "app.asar", "dist", "index.html")));
assert.ok(!existsSync(join(resources, "app-update.yml")));
assert.ok(!existsSync(join(resources, "streamdeck")));
assert.ok(!existsSync(join(modules, "cue-sdk")));
assert.ok(!existsSync(join(modules, "electron-updater")));
assert.ok(existsSync(join(modules, "ws", "index.js")));
const prebuilds = join(modules, "uiohook-napi", "prebuilds");
assert.deepEqual(readdirSync(prebuilds), ["linux-x64"]);
accessSync(join(prebuilds, "linux-x64", "uiohook-napi.node"));

function verify(file, expected) {
  assert.equal(createHash("sha256").update(readFileSync(file)).digest("hex"), expected, file);
}
const tools = join(resources, "native-tools");
const provenance = JSON.parse(readFileSync(join(tools, "PROVENANCE.json")));
assert.equal(provenance.target, "linux-x64");
accessSync(join(tools, "yt-dlp"), constants.X_OK);
verify(join(tools, "yt-dlp"), provenance.assets["yt-dlp"].sha256);
verify(join(app, "../../share/licenses/sounddeck-studio/THIRD_PARTY_LICENSES.txt"), provenance.assets["yt-dlp"].noticesSha256);
const noise = join(resources, "noise-models");
const manifest = JSON.parse(readFileSync(join(noise, "manifest.json")));
for (const asset of [...manifest.models, manifest.ort]) verify(join(noise, asset.file), asset.sha256);
for (const file of ["deep_filter_bg.wasm", "DeepFilterNet3_onnx.tar.gz", "LICENSE-MIT", "LICENSE-APACHE"]) {
  accessSync(join(resources, "deepfilter", file));
}
console.log(`Verified Linux package resources under ${app} (Electron ${process.versions.electron}).`);
