// Run on the elevated Windows packaging runner after dist:win. Exercise the
// real NSIS directory locks, file sets and restart handling. The test entry
// point isolates the filesystem installer from HKLM and live audio devices.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { audioStage, verifyWindowsAudioStage } from "./windows-audio.mjs";

const requireBuilder = createRequire(import.meta.resolve("electron-builder"));
const { getMakeNsisPath } = requireBuilder("app-builder-lib/out/toolsets/windows");
const compiler = await getMakeNsisPath();
const directory = await mkdtemp(path.join(os.tmpdir(), "sounddeck staging "));
try {
  const resources = path.resolve(import.meta.dirname, "../build");
  await verifyWindowsAudioStage();
  const stage = path.join(directory, "audio");
  await cp(audioStage, stage, { recursive: true });
  await copyFile(path.join(stage, "install-audio.ps1"), path.join(stage, "test-install.ps1"));
  await writeFile(path.join(stage, "install-audio.ps1"), String.raw`
param([ValidateSet('Install','Uninstall')][string]$Action)
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
if (![Environment]::Is64BitProcess) { throw 'Audio setup must use native PowerShell.' }
foreach ($directory in $PSScriptRoot,(Split-Path -Parent $PSScriptRoot)) {
  $acl = Get-Acl -LiteralPath $directory
  if (!$acl.AreAccessRulesProtected) { throw 'Inherited permissions on a private staging directory.' }
  foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
    if ($rule.IdentityReference.Value -notin 'S-1-5-18','S-1-5-32-544') { throw 'Unexpected staging access.' }
  }
}
if ($Action -eq 'Install') {
  $files = Get-Content -LiteralPath "$PSScriptRoot\audio-files.json" -Raw | ConvertFrom-Json
  foreach ($item in $files.PSObject.Properties) {
    $name = if ($item.Name -eq 'install-audio.ps1') { 'test-install.ps1' } else { $item.Name }
    if ((Get-FileHash -LiteralPath "$PSScriptRoot\$name" -Algorithm SHA256).Hash -ne $item.Value) {
      throw "Changed audio setup file: $($item.Name)"
    }
  }
} elseif (!(Test-Path -LiteralPath "$PSScriptRoot\direct-mic.ps1") -or (Test-Path -LiteralPath "$PSScriptRoot\SoundDeckMic.dll")) {
  throw 'Expected the independent recovery scripts.'
}
& "$PSScriptRoot\verify-vbcable.ps1" -FilePath "$PSScriptRoot\payload\VBCABLE_Setup_x64.exe" -ManifestPath "$PSScriptRoot\vbcable-provenance.json"
if ($Action -eq 'Install') {
  # Exercise the original file installer with the OS boundaries replaced in
  # the disposable NSIS copies. Never pass an alternate root to production.
  $testState = @{}
  $testRoot = Join-Path $PSScriptRoot 'Test Program Files'
  Add-Content -LiteralPath "$PSScriptRoot\audio-config.ps1" -Encoding ASCII -Value @'

$root = Join-Path $PSScriptRoot 'Test Program Files'
$machine = $null
function Read-Setting($Path, $Name) { return $testState[$Name] }
function Write-Settings($Path, $Values) { foreach ($name in $Values.Keys) { $testState[$name] = $Values[$name] } }
function Remove-EmptyKey {}
function Invoke-Cable { throw 'Unexpected driver operation in the staging test.' }
'@
  Set-Content -LiteralPath "$PSScriptRoot\direct-mic.ps1" -Encoding ASCII -Value @'
if ($root -ne $testRoot -or $machine) { throw 'Refusing to run outside the isolated fixture.' }
function Update-Direct {}
function Disconnect-Direct {}
function Clear-DirectPreferences {}
'@
  foreach ($name in 'audio-config.ps1','direct-mic.ps1') {
    $files.$name = (Get-FileHash -LiteralPath "$PSScriptRoot\$name").Hash.ToLowerInvariant()
  }
  $files | ConvertTo-Json | Set-Content -LiteralPath "$PSScriptRoot\audio-files.json" -Encoding ASCII
  function Test-Step($Step) {
    & "$PSScriptRoot\test-install.ps1" -Action $Step
    if ($LASTEXITCODE -ne 0) { throw "Isolated $Step failed with code $LASTEXITCODE." }
    if ($Step -eq 'Install' -and ($testState.Backend -ne 'windows-apo' -or
        (Get-FileHash -LiteralPath "$testRoot\SoundDeckHost.exe").Hash -ne $files.'SoundDeckHost.exe')) {
      throw 'Expected Direct and a repaired verified host on every installation.'
    }
  }
  Test-Step Install
  Set-Content -LiteralPath "$testRoot\SoundDeckHost.exe" -Value 'damaged'
  Test-Step Install
  Remove-Item -LiteralPath "$testRoot\$($testState.Package)\audio-files.json"
  Test-Step Uninstall
  if ($testState.InstallSchema -ne 1 -or $testState.Backend) { throw 'Damaged package must remain repairable after uninstall.' }
  Test-Step Install
  Test-Step Uninstall
  if ((Test-Path -LiteralPath $testRoot) -or $testState.InstallSchema) { throw 'An isolated uninstall left files behind.' }
}
exit 3010
`);
  for (const action of ["Install", "Uninstall"]) {
    await writeFile(path.join(directory, "stage.nsi"), `
Unicode true
RequestExecutionLevel user
Name "SoundDeck staging test"
OutFile "stage.exe"
!include "installer.nsh"
Section
  !insertmacro SoundDeckAudio ${action}
SectionEnd
`);
    const args = [
      "/V2", "/WX", `/DBUILD_RESOURCES_DIR=${resources}`, `/DSOUNDDECK_AUDIO_DIR=${stage}`,
      `/X!addincludedir "${resources}"`, ...(action === "Uninstall" ? ["/DBUILD_UNINSTALLER"] : []), "stage.nsi"
    ];
    execFileSync(compiler.path, args, {
      cwd: directory,
      env: { ...process.env, ...compiler.env },
      stdio: "inherit"
    });
    const { error, status } = spawnSync(path.join(directory, "stage.exe"), ["/S"], { timeout: 90_000 });
    if (error) throw error;
    if (status !== 3010) throw new Error(`Expected restart code 3010 from NSIS ${action}, got ${status}.`);
  }
  console.log("Verified protected NSIS audio setup, repeat install, file repair, recovery and restart handling.");
} finally {
  await rm(directory, { recursive: true, force: true });
}
