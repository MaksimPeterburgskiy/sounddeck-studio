// Run only in a clean signing job. No package manager, build hooks or downloaded
// executables run here. Reconstruct the two signed messages from the build outputs.
import { createHash, createPrivateKey, sign, verify } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";

const digest = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");

export function signLinuxRelease({ version, digests, size, privateKey, publicKey }) {
  const number = "(0|[1-9][0-9]*)";
  if (!new RegExp(`^${number}\\.${number}\\.${number}(-beta\\.${number})?$`).test(version)) {
    throw new Error("Expected a release or beta version");
  }
  if (!Number.isSafeInteger(size) || size <= 0 || size > 512 * 1024 ** 2) {
    throw new Error("Invalid update archive size (maximum 512 MiB)");
  }
  const file = `sounddeck-studio-${version}-linux-x64.tar.gz`;
  const installers = [
    `sounddeck-studio_${version}-1_amd64.deb`,
    `sounddeck-studio-${version}-1.x86_64.rpm`,
    `sounddeck-studio-bin-${version.replace("-beta.", "beta")}-1-x86_64.pkg.tar.zst`,
    `com.sounddeck.studio-${version}-1.flatpak`
  ];
  const assets = [...installers, file];
  if (Object.keys(digests).length !== assets.length ||
      !assets.every(name => /^sha256:[0-9a-f]{64}$/.test(digests[name]))) {
    throw new Error("Expected exactly the four installers and native update archive with SHA-256 digests");
  }
  const sha256 = name => digests[name].slice(7);
  const checksums = installers.map(name => `${sha256(name)}  ${name}\n`).join("");
  const manifest = JSON.stringify({ schema: 1, version, file, size, sha256: sha256(file) }) + "\n";
  const key = createPrivateKey(privateKey);
  if (key.asymmetricKeyType !== "ml-dsa-87") throw new Error("Expected an ML-DSA-87 signing key");
  const files = { "linux-SHA256SUMS": checksums, "linux-update.json": manifest };
  for (const [name, body] of Object.entries(files)) {
    const signature = sign(null, Buffer.from(body), key);
    if (!verify(null, Buffer.from(body), publicKey, signature)) throw new Error("Release signing key mismatch");
    files[name + ".sig"] = signature;
  }
  return files;
}

if (import.meta.main) {
  const digests = JSON.parse(process.env.LINUX_DIGESTS);
  const files = signLinuxRelease({
    version: process.env.VERSION,
    digests,
    size: Number(process.env.ARCHIVE_SIZE),
    privateKey: process.env.LINUX_UPDATE_PRIVATE_KEY,
    publicKey: readFileSync(new URL("../electron/linux-update-public.pem", import.meta.url))
  });
  mkdirSync("signed");
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync("signed/" + name, bytes);
    digests[name] = digest(bytes);
  }
  appendFileSync(process.env.GITHUB_OUTPUT, `digests=${JSON.stringify(digests)}\n`);
}
