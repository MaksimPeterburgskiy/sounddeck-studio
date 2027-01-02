import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { signLinuxRelease } from "./sign-linux-release.mjs";

const { publicKey, privateKey } = generateKeyPairSync("ml-dsa-87", {
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" }
});
const sha256 = data => createHash("sha256").update(data).digest("hex");

function build(version) {
  const installers = [
    `sounddeck-studio_${version}-1_amd64.deb`,
    `sounddeck-studio-${version}-1.x86_64.rpm`,
    `sounddeck-studio-bin-${version.replace("-beta.", "beta")}-1-x86_64.pkg.tar.zst`,
    `com.sounddeck.studio-${version}-1.flatpak`
  ];
  const archive = `sounddeck-studio-${version}-linux-x64.tar.gz`;
  // Distinct payloads make transposed digests observable.
  const digests = Object.fromEntries([...installers, archive].map(name => [name, "sha256:" + sha256(name)]));
  return { installers, archive, input: { version, digests, size: archive.length, privateKey, publicKey } };
}

it.each(["1.2.3", "1.2.4-beta.10"])("authenticates both the installer list and updater input for %s", version => {
  const { installers, archive, input } = build(version);
  const files = signLinuxRelease(input);
  const manifest = files["linux-update.json"];
  expect(JSON.parse(manifest)).toEqual({ schema: 1, version, file: archive, size: archive.length, sha256: sha256(archive) });
  expect(files["linux-SHA256SUMS"]).toBe(installers.map(name => `${sha256(name)}  ${name}\n`).join(""));
  for (const file of ["linux-update.json", "linux-SHA256SUMS"]) {
    const signature = files[file + ".sig"];
    expect(verify(null, Buffer.from(files[file]), publicKey, signature)).toBe(true);
    expect(verify(null, Buffer.from(files[file] + " "), publicKey, signature)).toBe(false);
  }
});

it("fails closed when the environment key does not match the pinned public key", () => {
  const { input } = build("1.2.3");
  const pinned = readFileSync(new URL("../electron/linux-update-public.pem", import.meta.url));
  expect(() => signLinuxRelease({ ...input, publicKey: pinned })).toThrow("key mismatch");
});

it("rejects incomplete, inconsistent or malformed build outputs before signing", () => {
  const { archive, input } = build("1.2.3");
  expect(() => signLinuxRelease({ ...input, size: 0 })).toThrow("size");
  expect(() => signLinuxRelease({ ...input, size: 512 * 1024 ** 2 + 1 })).toThrow("size");
  expect(() => signLinuxRelease({ ...input, version: "1.2.4" })).toThrow("digests");
  input.digests[archive] = "sha256:123";
  expect(() => signLinuxRelease(input)).toThrow("digests");
  delete input.digests[archive];
  expect(() => signLinuxRelease(input)).toThrow("digests");
});
