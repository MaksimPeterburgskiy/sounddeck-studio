import { access, readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sha256File, verifyNativeToolHashes, verifyPackagedProvenance } from "./native-tools.mjs";
import { verifyStreamDeckResource } from "./verify-streamdeck-resource.mjs";
import { verifyYtDlpRuntime } from "./verify-ytdlp-runtime.mjs";
import { audioBinaries, audioScripts, audioStage, verifyWindowsAudioStage } from "./windows-audio.mjs";
import { reportEndpoint } from "../electron/directReports.cjs";

const execFileAsync = promisify(execFile);
const argv = process.argv.slice(2);
const positionals = [];
let channel = "latest";
let signed = false;
for (let index = 0; index < argv.length; index += 1) {
  if (argv[index] === "--channel") {
    channel = argv[index + 1];
    index += 1;
  } else if (argv[index] === "--signed") {
    signed = true;
  } else {
    positionals.push(argv[index]);
  }
}
if (!/^[a-z][a-z0-9-]*$/.test(channel || "")) {
  throw new Error("--channel requires a lowercase channel name such as latest or beta.");
}
const updaterFeedName = `${channel}.yml`;
const appOutDir = positionals[0] || path.join("release", "win-unpacked");
const releaseDir = path.dirname(appOutDir);
const { readAsarJson } = createRequire(import.meta.resolve("electron-builder"))("app-builder-lib/out/asar/asar");
const packaged = await readAsarJson(path.join(appOutDir, "resources", "app.asar"), "package.json");
if ((packaged.directReportUrl ?? "") !== reportEndpoint(process.env.SOUNDDECK_DIRECT_REPORT_URL)) {
  throw new Error("The packaged Direct report destination differs from the release configuration.");
}
await verifyStreamDeckResource(path.join(appOutDir, "resources"));
const toolsDir = path.join(appOutDir, "resources", "native-tools");
const assets = await verifyPackagedProvenance(toolsDir, "win32-x64");
const audio = await verifyWindowsAudioStage();
const host = path.join(toolsDir, "SoundDeckHost.exe");
if (await sha256File(host) !== audio["SoundDeckHost.exe"]) {
  throw new Error("The Windows discovery host differs from the protected worker.");
}
if (await sha256File(path.join(toolsDir, "WebRTC-NOTICES.txt")) !== await sha256File("tmp/native-tools/win32-x64/WebRTC-NOTICES.txt")) {
  throw new Error("Missing or changed WebRTC notices.");
}
const { stdout } = await execFileAsync(host, ["--list"], { timeout: 30_000, windowsHide: true });
const listing = JSON.parse(stdout);
if (!["windows-apo", "windows-vbcable"].includes(listing.backend) ||
    !Array.isArray(listing.microphones) || !Array.isArray(listing.references) || typeof listing.armed !== "boolean") {
  throw new Error("Packaged SoundDeckHost returned an invalid device listing.");
}
const cableProbe = path.join(toolsDir, "audio-cable-capture-demand.exe");
await access(cableProbe);
const cableProbeResult = await execFileAsync(cableProbe, ["--once"], { timeout: 30_000, windowsHide: true });
if (!/^(?:true|false|null)\s*$/.test(String(cableProbeResult.stdout || "").trim())) {
  throw new Error("Packaged Windows cable capture probe returned an invalid result.");
}

await verifyNativeToolHashes(toolsDir, assets);
for (const [name, asset] of Object.entries(assets)) {
  const filePath = path.join(toolsDir, asset.fileName);
  await access(filePath);
  const args = name === "ffmpeg" ? ["-version"] : ["--version"];
  await execFileAsync(filePath, args, { timeout: 30_000, windowsHide: true });
}

const packageJson = JSON.parse(await readFile("package.json", "utf8"));
await verifyYtDlpRuntime(
  path.join(appOutDir, `${packageJson.build.productName}.exe`),
  path.join(toolsDir, assets["yt-dlp"].fileName)
);
const installerName = `SoundDeck-Studio-Setup-${packageJson.version}.exe`;
const portableName = `SoundDeck-Studio-${packageJson.version}.exe`;
for (const fileName of [
  installerName,
  `${installerName}.blockmap`,
  portableName,
  updaterFeedName
]) {
  await access(path.join(releaseDir, fileName));
}
const updaterFeed = await readFile(path.join(releaseDir, updaterFeedName), "utf8");
if (
  !updaterFeed.includes(`url: ${installerName}`) ||
  !updaterFeed.includes(`path: ${installerName}`)
) {
  throw new Error(`Windows updater metadata must reference ${installerName}.`);
}
const unsafeArtifact = (await readdir(releaseDir)).find(
  (fileName) => /\.exe(?:\.blockmap)?$/.test(fileName) && fileName.includes(" ")
);
if (unsafeArtifact) {
  throw new Error(`Windows artifact contains spaces: ${unsafeArtifact}`);
}

if (signed) {
  // Use the same parser as electron-updater. An empty or unrelated publisher
  // would leave users unable to verify updates from this signing identity.
  const { load } = createRequire(import.meta.resolve("electron-updater"))("js-yaml");
  const updater = load(await readFile(path.join(appOutDir, "resources", "app-update.yml"), "utf8"));
  const publishers = updater?.publisherName;
  if (!Array.isArray(publishers) || publishers.length !== 1 || typeof publishers[0] !== "string" || !publishers[0].trim()) {
    throw new Error("A signed Windows package must pin its updater publisher.");
  }
  const targets = [
    path.join(appOutDir, `${packageJson.build.productName}.exe`),
    path.join(releaseDir, installerName),
    path.join(releaseDir, portableName),
    host, cableProbe,
    ...[...audioBinaries, ...audioScripts].map((name) => path.join(audioStage, name))
  ];
  const env = {
    ...process.env,
    SOUNDDECK_SIGNED_FILES: JSON.stringify(targets.map((file) => path.resolve(file))),
    SOUNDDECK_UPDATE_PUBLISHER: publishers[0]
  };
  // Do not import modules from a parent PowerShell 7 session.
  for (const key of Object.keys(env)) if (key.toLowerCase() === "psmodulepath") delete env[key];
  await execFileAsync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", "scripts/verify-windows-signatures.ps1"
  ], { env, timeout: 180_000, windowsHide: true });
  console.log("Verified timestamped Windows Authenticode signatures and updater publisher.");
}

console.log(`Verified project-managed native tools in ${appOutDir}.`);
console.log(`Verified Windows release artifacts in ${releaseDir}.`);
