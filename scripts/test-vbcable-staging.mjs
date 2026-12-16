// Run on the elevated Windows packaging runner after dist:win. Exercise the
// real 32-bit NSIS directory locks and permissions without installing a driver.
import { execFileSync, spawnSync } from "node:child_process";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const requireBuilder = createRequire(import.meta.resolve("electron-builder"));
const { getMakeNsisPath } = requireBuilder("app-builder-lib/out/toolsets/windows");
const compiler = await getMakeNsisPath();
const directory = await mkdtemp(path.join(os.tmpdir(), "sounddeck staging "));
try {
  // Keep the real verifier and payload. Only the final driver operation is
  // replaced, so skipping -Install or dropping the restart code fails the test.
  const resources = path.resolve(import.meta.dirname, "../build");
  for (const entry of ["vbcable", "verify-vbcable.ps1", "vbcable-provenance.json"]) {
    await cp(path.join(resources, entry), path.join(directory, entry), { recursive: true });
  }
  await writeFile(path.join(directory, "install-vbcable.ps1"), "function Install-VbCable { return 3010 }\n");
  await writeFile(path.join(directory, "stage.nsi"), String.raw`
Unicode true
RequestExecutionLevel user
Name "SoundDeck staging test"
OutFile "stage.exe"
!include "installer.nsh"
Section
  !insertmacro customInstall
SectionEnd
`);
  const args = ["/V2", `/DBUILD_RESOURCES_DIR=${directory}`, `/X!addincludedir "${resources}"`, "stage.nsi"];
  execFileSync(compiler.path, args, {
    cwd: directory,
    env: { ...process.env, ...compiler.env },
    stdio: "inherit"
  });
  const { error, status } = spawnSync(path.join(directory, "stage.exe"), ["/S"], { timeout: 60_000 });
  if (error) throw error;
  if (status !== 3010) throw new Error(`Expected the test driver's restart code 3010 from NSIS, got ${status}.`);
  console.log("Verified VB-CABLE staging, driver invocation and restart handling through NSIS.");
} finally {
  await rm(directory, { recursive: true, force: true });
}
