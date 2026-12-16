// Run on the elevated Windows packaging runner after dist:win. Exercise the
// real 32-bit NSIS directory locks and permissions without installing a driver.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const requireBuilder = createRequire(import.meta.resolve("electron-builder"));
const { getMakeNsisPath } = requireBuilder("app-builder-lib/out/toolsets/windows");
const compiler = await getMakeNsisPath();
const directory = await mkdtemp(path.join(os.tmpdir(), "sounddeck staging "));
try {
  await writeFile(path.join(directory, "stage.nsi"), String.raw`
Unicode true
RequestExecutionLevel user
Name "SoundDeck staging test"
OutFile "stage.exe"
!include "installer.nsh"
Section
  !insertmacro PrepareVbCable ""
SectionEnd
`);
  const resources = path.resolve(import.meta.dirname, "../build");
  const args = ["/V2", `/DBUILD_RESOURCES_DIR=${resources}`, `/X!addincludedir "${resources}"`, "stage.nsi"];
  execFileSync(compiler.path, args, {
    cwd: directory,
    env: { ...process.env, ...compiler.env },
    stdio: "inherit"
  });
  execFileSync(path.join(directory, "stage.exe"), ["/S"], { timeout: 60_000 });
  console.log("Verified the protected VB-CABLE payload through NSIS.");
} finally {
  await rm(directory, { recursive: true, force: true });
}
