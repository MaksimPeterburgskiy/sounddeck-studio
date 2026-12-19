import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertPreparedPayload,
  canonicalizeManifestText,
  loadManifest,
  prepareVbCable,
  sha256,
  validateManifest,
  verifyPayload
} from "../scripts/vbcable-provenance.mjs";
import {
  audioBinaries,
  audioScripts,
  stageWindowsAudio,
  verifyWindowsAudioStage,
  windowsSigning
} from "../scripts/windows-audio.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const manifestPath = path.join(repoRoot, "build", "vbcable-provenance.json");
const temporaryDirectories = [];

async function makeTemporaryDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sounddeck-vbcable-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

// Mirrors a real fetch response so the streaming size guard is exercised.
function fakeResponse(bytes) {
  return { ok: true, status: 200, statusText: "OK", body: new Response(bytes).body };
}

function fakeManifest(archiveBytes, setupBytes) {
  return {
    schemaVersion: 1,
    package: "VBCABLE_Driver_Pack46",
    driverVersion: "3.5.2.0",
    released: "2026-11",
    reviewedAt: "2026-12-05",
    sourcePage: "https://vb-audio.com/Cable/",
    url: "https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip",
    archiveSha256: sha256(archiveBytes),
    maximumArchiveBytes: 1024,
    setup: {
      file: "VBCABLE_Setup_x64.exe",
      sha256: sha256(setupBytes),
      authenticodeSimpleName: "BUREL VINCENT Entrepreneur individuel",
      authenticodeBusinessId: "423 734 177"
    },
    files: {
      "VBCABLE_Setup_x64.exe": sha256(setupBytes),
      "driver.cat": sha256(Buffer.from("catalog"))
    }
  };
}

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("VB-CABLE provenance", () => {
  it("pins the reviewed official origin, archive, helper, signer, and inventory", async () => {
    const manifest = await loadManifest(manifestPath);

    expect(manifest).toMatchObject({
      package: "VBCABLE_Driver_Pack46",
      driverVersion: "3.5.2.0",
      reviewedAt: "2026-12-05",
      url: "https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip",
      archiveSha256: "bc44e8974191a5a2427d6c979e2dab08dbb09925f3f435dfa2f0ba3e45b6eb90",
      setup: {
        file: "VBCABLE_Setup_x64.exe",
        sha256: "734c35dfa6d98f48782a451633ceb471166ec70d60482fd89a1123d0ee3c4f41",
        authenticodeSimpleName: "BUREL VINCENT Entrepreneur individuel",
        authenticodeBusinessId: "423 734 177"
      }
    });
    expect(manifest.files).toHaveProperty("vbaudio_cable64_win10.cat");
    expect(manifest.files).toHaveProperty("vbMmeCable64_win10.inf");
    expect(manifest.files).toHaveProperty("vbaudio_cable64_win10.sys");
  });

  it("rejects unapproved origins and malformed digest pins", async () => {
    const manifest = await loadManifest(manifestPath);

    expect(() => validateManifest({ ...manifest, url: "https://example.com/driver.zip" })).toThrow(
      "pinned download.vb-audio.com"
    );
    expect(() => validateManifest({ ...manifest, archiveSha256: "latest" })).toThrow(
      "Invalid VB-CABLE archive SHA-256"
    );
  });

  it("accepts a UTF-8 BOM while preserving the canonical manifest hash", async () => {
    const directory = await makeTemporaryDirectory();
    const manifest = fakeManifest(Buffer.from("archive"), Buffer.from("reviewed helper"));
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestWithBomPath = path.join(directory, "vbcable-provenance.json");

    await writeFile(manifestWithBomPath, `\uFEFF${manifestText}`);

    await expect(loadManifest(manifestWithBomPath)).resolves.toEqual(manifest);
    expect(sha256(Buffer.from(canonicalizeManifestText(`\uFEFF${manifestText}`), "utf8"))).toBe(
      sha256(Buffer.from(manifestText, "utf8"))
    );
  });

  it("checks the complete extracted inventory, helper digest, and signature", async () => {
    const directory = await makeTemporaryDirectory();
    const archiveBytes = Buffer.from("archive");
    const setupBytes = Buffer.from("reviewed helper");
    const manifest = fakeManifest(archiveBytes, setupBytes);
    await writeFile(path.join(directory, manifest.setup.file), setupBytes);
    await writeFile(path.join(directory, "driver.cat"), "catalog");
    const verifySignature = vi.fn(async () => {});

    await expect(verifyPayload(directory, manifest, { verifySignature })).resolves.toMatchObject({
      setupSha256: manifest.setup.sha256
    });
    expect(verifySignature).toHaveBeenCalledOnce();

    await writeFile(path.join(directory, "unexpected.dll"), "unexpected");
    await expect(verifyPayload(directory, manifest, { verifySignature })).rejects.toThrow("file inventory mismatch");
  });

  it("deletes stale ignored input and exposes only a freshly verified payload", async () => {
    const root = await makeTemporaryDirectory();
    const targetDir = path.join(root, "vbcable");
    const stageParent = path.join(root, "staging");
    const archiveBytes = Buffer.from("reviewed archive");
    const setupBytes = Buffer.from("reviewed helper");
    const manifest = fakeManifest(archiveBytes, setupBytes);
    await mkdir(targetDir);
    await writeFile(path.join(targetDir, manifest.setup.file), "stale malicious helper");

    const fetchImpl = vi.fn(async () => fakeResponse(archiveBytes));
    const expandArchive = vi.fn(async (_archivePath, destinationPath) => {
      await writeFile(path.join(destinationPath, manifest.setup.file), setupBytes);
      await writeFile(path.join(destinationPath, "driver.cat"), "catalog");
    });
    const verifySignature = vi.fn(async () => {});

    await prepareVbCable({
      manifest,
      targetDir,
      stageParent,
      fetchImpl,
      expandArchive,
      verifySignature
    });

    expect(await readFile(path.join(targetDir, manifest.setup.file), "utf8")).toBe("reviewed helper");
    expect(JSON.parse(await readFile(path.join(targetDir, "PROVENANCE.json"), "utf8"))).toMatchObject({
      archiveSha256: manifest.archiveSha256,
      setupSha256: manifest.setup.sha256
    });
    expect(verifySignature).toHaveBeenCalledOnce();

    await writeFile(path.join(targetDir, "driver.cat"), "tampered catalog");
    await expect(assertPreparedPayload(targetDir, manifest, { verifySignature })).rejects.toThrow(
      "file SHA-256 mismatch for driver.cat"
    );
  });

  it("fails closed and leaves no stale payload on an archive digest mismatch", async () => {
    const root = await makeTemporaryDirectory();
    const targetDir = path.join(root, "vbcable");
    const stageParent = path.join(root, "staging");
    const manifest = fakeManifest(Buffer.from("expected archive"), Buffer.from("reviewed helper"));
    await mkdir(targetDir);
    await writeFile(path.join(targetDir, manifest.setup.file), "stale malicious helper");

    await expect(
      prepareVbCable({
        manifest,
        targetDir,
        stageParent,
        fetchImpl: async () => fakeResponse(Buffer.from("different archive")),
        expandArchive: vi.fn(),
        verifySignature: vi.fn()
      })
    ).rejects.toThrow("archive SHA-256 mismatch");

    await expect(readFile(path.join(targetDir, manifest.setup.file))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("Windows installer trust boundary", () => {
  it("keeps VB-CABLE out of installed app resources for per-machine installs", async () => {
    const packageJson = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
    const extraResources = packageJson.build.win.extraResources;

    expect(packageJson.build.nsis).toMatchObject({
      oneClick: false,
      perMachine: true
    });
    expect(extraResources.some((resource) => resource.from === "build/vbcable")).toBe(false);
  });

  it("keeps the installer and uninstaller recovery helpers out of user-selected paths", async () => {
    const installer = await readFile(path.join(repoRoot, "build", "installer.nsh"), "utf8");
    const command = installer.split("\n").find((line) => line.includes("powershell.exe"));
    expect(command).toContain('-File "$PLUGINSDIR\\sounddeck-audio\\install-audio.ps1"');
    expect(command).not.toContain("$INSTDIR");
    expect(installer).not.toMatch(/Exec.*VBCABLE_Setup/i);
    const config = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8")).build.win;
    // electron-builder only runs its signing transformer for directory copies.
    const tools = config.extraResources.find((item) => item.to === "native-tools");
    expect(tools.from).toBe("tmp/native-tools/win32-x64");
    expect(tools.filter.toSorted()).toEqual(["SoundDeckHost.exe", "WebRTC-NOTICES.txt", "audio-cable-capture-demand.exe"]);
  });

  it("rejects an incomplete signing configuration before running the build", () => {
    expect(windowsSigning({}).signed).toBe(false);
    expect(() => windowsSigning({ SOUNDDECK_REQUIRE_WINDOWS_SIGNING: "true" })).toThrow("without a certificate");
    expect(() => windowsSigning({ WIN_CSC_KEY_PASSWORD: "test-only" })).toThrow("without a certificate");
    expect(() => windowsSigning({ SOUNDDECK_WINDOWS_CERT_SHA1: "invalid" })).toThrow("thumbprint");
    const signing = windowsSigning({ WIN_CSC_LINK: "fixture.pfx", WIN_CSC_KEY_PASSWORD: "test-only" });
    expect(signing.args).toContain("--config.forceCodeSigning=true");
    expect(signing.args.join(" ")).not.toContain("test-only");
  });

  it("hashes signed staging copies, preserves the packaged host, and detects changes before release", async () => {
    const { host, nativeDir, directory } = await makeAudioInput();
    const signed = [];
    const sign = async (file) => {
      signed.push(path.basename(file));
      // Simulate a signing tool that changes bytes. No real certificate.
      await appendFile(file, "test signature");
      return true;
    };
    const inventory = await stageWindowsAudio({ host, nativeDir, directory, sign });
    expect(signed.sort()).toEqual([...audioScripts, "SoundDeckAudioSetup.exe", "SoundDeckMic.dll"].sort());
    expect(inventory["SoundDeckHost.exe"]).toBe(sha256(await readFile(host)));
    expect(inventory["SoundDeckMic.dll"]).not.toBe(sha256(await readFile(path.join(nativeDir, "SoundDeckMic.dll"))));
    await expect(verifyWindowsAudioStage(directory)).resolves.toEqual(inventory);
    await appendFile(path.join(directory, "setup.ps1"), "unexpected");
    await expect(verifyWindowsAudioStage(directory)).rejects.toThrow("changed");
  });

  it("never stages a wrong-architecture effect, stale components, or a failed signature", async () => {
    const input = await makeAudioInput();
    await stageWindowsAudio(input);
    await expect(stageWindowsAudio({ ...input, sign: async () => false })).rejects.toThrow("Failed to sign");
    await expect(readFile(path.join(input.directory, "setup.ps1"))).rejects.toMatchObject({ code: "ENOENT" });
    const dll = path.join(input.nativeDir, "SoundDeckMic.dll");
    const binary = await readFile(dll);
    binary.writeUInt16LE(0x14c, 132); // i386
    await writeFile(dll, binary);
    await expect(stageWindowsAudio(input)).rejects.toThrow("x64");
    await expect(readFile(path.join(input.directory, "audio-files.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // build/verify-vbcable.ps1 pins the manifest digest and signer identity by
  // hand so an edited manifest cannot redirect the elevated installer. Nothing
  // else keeps the two files in sync when the driver pack is updated.
  it("keeps the runtime verifier pinned to the reviewed manifest", async () => {
    const manifest = await loadManifest(manifestPath);
    const runtimeVerifier = await readFile(path.join(repoRoot, "build", "verify-vbcable.ps1"), "utf8");
    const manifestText = await readFile(manifestPath, "utf8");

    expect(runtimeVerifier).toContain(sha256(Buffer.from(canonicalizeManifestText(manifestText), "utf8")));
    expect(runtimeVerifier).toContain(manifest.setup.authenticodeSimpleName);
    expect(runtimeVerifier).toContain(manifest.setup.authenticodeBusinessId);
  });
});

// Minimal PE headers only. The Windows release check also runs the real --list command.
async function makeAudioInput() {
  const nativeDir = await makeTemporaryDirectory();
  for (const name of audioBinaries) {
    const binary = Buffer.alloc(512);
    binary.write("MZ");
    binary.writeUInt32LE(128, 60);
    binary.write("PE", 128);
    binary.writeUInt16LE(0x8664, 132);
    binary.writeUInt16LE(name.endsWith(".dll") ? 0x2002 : 0x0002, 150);
    binary.writeUInt16LE(0x20b, 152);
    await writeFile(path.join(nativeDir, name), binary);
  }
  return { nativeDir, host: path.join(nativeDir, "SoundDeckHost.exe"), directory: path.join(nativeDir, "staged") };
}
