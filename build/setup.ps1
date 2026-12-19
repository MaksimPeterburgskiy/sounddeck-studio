#requires -RunAsAdministrator
# Settings entry point. Never accept an executable, script path, DLL or
# arbitrary arguments from the application. No setup runs on app startup.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidateSet('Attach','Detach','Repair','Recover','InstallCable','RemoveCable','UseDirect')]
  [string]$Action,
  [string]$EndpointId,
  [string]$UserSid,
  [switch]$ReportTrials
)
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
$restartNeeded = $false
$audioStopped = $false
$chooseMicrophone = $false
$lock = $null
try {
  $root = [IO.Path]::Combine([Environment]::GetFolderPath('ProgramFiles'), 'SoundDeck Studio Audio')
  if (![Environment]::Is64BitProcess -or $PSScriptRoot -ne $root -or
      ([IO.File]::GetAttributes($root) -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Use the installed audio helper with 64-bit Windows PowerShell.'
  }
  [Environment]::CurrentDirectory = $root
  Set-Location -LiteralPath $root
  $lock = [IO.File]::Open("$root\setup.lock", 'OpenOrCreate', 'ReadWrite', 'None')
  $id = [Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\SOFTWARE\SoundDeckStudio\Audio', 'Package', $null)
  if ($id -notmatch '\A[a-f0-9]{64}\z') { throw 'Run the SoundDeck installer to restore the audio package.' }
  $package = "$root\$id"
  $inventory = "$package\audio-files.json"
  if (([IO.File]::GetAttributes($package) -band [IO.FileAttributes]::ReparsePoint) -or
      (Get-FileHash -LiteralPath $inventory -Algorithm SHA256).Hash -ne $id) {
    throw 'The SoundDeck audio inventory is invalid. Run the installer again.'
  }
  $files = Get-Content -LiteralPath $inventory -Raw | ConvertFrom-Json
  if ((Get-FileHash -LiteralPath "$package\audio-config.ps1" -Algorithm SHA256).Hash -ne $files.'audio-config.ps1') {
    throw 'Audio setup has changed. Run the installer again.'
  }
  . "$package\audio-config.ps1"
  foreach ($name in $packageFiles) {
    # Restoration remains usable even when an optional component is missing.
    if ($Action -in 'Detach','Recover' -and $name -notin 'audio-config.ps1','direct-mic.ps1') { continue }
    Assert-FileHash "$package\$name" $files.$name
  }
  . "$package\direct-mic.ps1"
  Invoke-AudioAction $Action $EndpointId $UserSid
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  $code = $_.Exception.Data['ExitCode']
  # Only the matching host requests the extended result. Preserve the
  # existing exit codes for manual invocation, cancellation and recovery.
  if ($ReportTrials -and $Action -in 'Attach','Repair' -and $code -in 2,6,12 -and $failedProbes) {
    exit (0x53000000 -bor ($failedProbes -shl 8) -bor $code)
  }
  if ($code) { exit $code }
  exit 1
} finally {
  if ($lock) { $lock.Dispose() }
}
if ($audioStopped) { exit 11 }
if ($restartNeeded) { exit 3010 }
# The explicit mode change succeeded but the previous mic could not return.
if ($chooseMicrophone) { exit 10 }
exit 0
