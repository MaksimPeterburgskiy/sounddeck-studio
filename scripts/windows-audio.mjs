import { copyFile, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "./vbcable-provenance.mjs";

const root = path.resolve(import.meta.dirname, "..");
export const audioStage = path.join(root, "tmp", "windows-audio");
export const audioBinaries = ["SoundDeckHost.exe", "SoundDeckMic.dll", "SoundDeckAudioSetup.exe"];
export const audioScripts = [
  "setup.ps1", "install-audio.ps1", "audio-config.ps1", "direct-mic.ps1",
  "install-vbcable.ps1", "verify-vbcable.ps1"
];
const files = [...audioBinaries, ...audioScripts, "vbcable-provenance.json"];

// A missing release secret must not silently downgrade a signing-required job.
// Only pass the certificate to electron-builder, never downloads, builds or tests.
export function windowsSigning(env) {
  const required = env.SOUNDDECK_REQUIRE_WINDOWS_SIGNING || "false";
  if (!/^(?:true|false|1|0)$/i.test(required)) throw new Error("Invalid SOUNDDECK_REQUIRE_WINDOWS_SIGNING.");
  const link = env.WIN_CSC_LINK || env.CSC_LINK;
  const password = env.WIN_CSC_KEY_PASSWORD || env.CSC_KEY_PASSWORD;
  const thumbprint = env.SOUNDDECK_WINDOWS_CERT_SHA1;
  if (thumbprint && (!/^[a-f0-9]{40}$/i.test(thumbprint) || link)) {
    throw new Error("Set a single Windows certificate source and a valid certificate store thumbprint.");
  }
  if (!link && !thumbprint && (/^(?:1|true)$/i.test(required) || password)) {
    throw new Error("Windows signing requested without a certificate.");
  }
  const signed = Boolean(link || thumbprint);
  return {
    signed,
    env: link ? { WIN_CSC_LINK: link, WIN_CSC_KEY_PASSWORD: password || "" } : {},
    args: signed ? [
      "--config.forceCodeSigning=true",
      ...(thumbprint ? [`--config.win.signtoolOptions.certificateSha1=${thumbprint}`] : [])
    ] : []
  };
}

export function checkWindowsAudioBinary(fileName, data) {
  const offset = data.length > 64 && data.readUInt16LE(0) === 0x5a4d ? data.readUInt32LE(60) : 0;
  if (!offset || offset + 26 > data.length || data.readUInt32LE(offset) !== 0x4550 ||
      data.readUInt16LE(offset + 4) !== 0x8664 || data.readUInt16LE(offset + 24) !== 0x20b ||
      Boolean(data.readUInt16LE(offset + 22) & 0x2000) !== fileName.endsWith(".dll")) {
    throw new Error(`Expected an x64 Windows ${path.extname(fileName)} for ${fileName}.`);
  }
}

async function audioInventory(directory) {
  const hashes = {};
  for (const name of files) {
    const file = path.join(directory, name);
    if (!(await lstat(file)).isFile()) throw new Error(`Invalid Windows audio file: ${name}`);
    const bytes = await readFile(file);
    if (!bytes.length) throw new Error(`Empty Windows audio file: ${name}`);
    if (audioBinaries.includes(name)) checkWindowsAudioBinary(name, bytes);
    hashes[name] = sha256(bytes);
  }
  return hashes;
}

// Only these first-party files enter the NSIS setup directory. Sign disposable
// copies before hashing. The filtered extraResources directory signs the
// packaged host and cable probe. Single-file mappings skip that signing hook.
// NSIS embeds the separately verified, unmodified vendor inventory on its own.
export async function stageWindowsAudio({
  host,
  nativeDir = path.join(root, "tmp", "native-tools", "win32-x64"),
  directory = audioStage,
  sign
}) {
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  try {
    for (const name of files) {
      const source = name === "SoundDeckHost.exe" ? host :
        audioBinaries.includes(name) ? path.join(nativeDir, name) : path.join(root, "build", name);
      if (!(await lstat(source)).isFile()) throw new Error(`Missing regular setup file: ${source}`);
      const target = path.join(directory, name);
      await copyFile(source, target);
      if (sign && name !== "SoundDeckHost.exe" && !name.endsWith(".json") && !(await sign(target))) {
        throw new Error(`Failed to sign Windows audio component: ${name}`);
      }
    }
    const inventory = await audioInventory(directory);
    await writeFile(path.join(directory, "audio-files.json"), `${JSON.stringify(inventory, null, 2)}\n`, { flag: "wx" });
    return inventory;
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function verifyWindowsAudioStage(directory = audioStage) {
  const inventory = await audioInventory(directory);
  const manifest = await readFile(path.join(directory, "audio-files.json"), "utf8");
  if ((await readdir(directory)).length !== files.length + 1 || manifest !== `${JSON.stringify(inventory, null, 2)}\n`) {
    throw new Error("Unexpected or changed Windows audio setup files.");
  }
  return inventory;
}
