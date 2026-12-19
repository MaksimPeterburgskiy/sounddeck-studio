#requires -RunAsAdministrator
# NSIS calls this copy in its locked, private staging directory. It never
# executes code from the user-selected app directory, including on removal.
[CmdletBinding()]
param([Parameter(Mandatory)][ValidateSet('Install','Uninstall')][string]$Action)

$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
if (![Environment]::Is64BitProcess) { throw 'Native x64 Windows PowerShell is required.' }
[Environment]::CurrentDirectory = $PSScriptRoot
Set-Location -LiteralPath $PSScriptRoot
. "$PSScriptRoot\audio-config.ps1"
. "$PSScriptRoot\direct-mic.ps1"
$package = $PSScriptRoot
$restartNeeded = $false
$audioStopped = $false
$lock = $null
$stage = $null

function Assert-ProtectedRoot {
  $info = [IO.DirectoryInfo]::new($root)
  if (!$info.Exists -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The SoundDeck audio installation directory is not a regular directory.'
  }
  $acl = $info.GetAccessControl()
  $admins = @('S-1-5-18','S-1-5-32-544')
  if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $admins) {
    throw 'The SoundDeck audio directory must be owned and protected by administrators.'
  }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $admins -and
        ([int]$rule.FileSystemRights -band 0x500d0156)) {
      throw 'A non-administrator can change the SoundDeck audio directory.'
    }
  }
}

function Open-InstallRoot {
  $known = (Read-Setting $audio 'InstallSchema') -eq 1
  if ([IO.Directory]::Exists($root)) {
    Assert-ProtectedRoot
    if (!$known -and [IO.Directory]::GetFileSystemEntries($root).Count) {
      throw 'Refusing to adopt an unrelated audio installation directory.'
    }
  } else {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    # Protected from creation. Users and the audio engine may only read/execute.
    $acl.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)(A;OICI;0x1200a9;;;LS)')
    [void][IO.Directory]::CreateDirectory($root, $acl)
    Assert-ProtectedRoot
  }
  # Never traverse junctions or replace a hard-linked file in place.
  foreach ($child in (Get-ChildItem -LiteralPath $root -Force)) {
    if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected link in audio directory.' }
  }
  return [IO.File]::Open("$root\setup.lock", 'OpenOrCreate', 'ReadWrite', 'None')
}

function Copy-VerifiedFile([string]$From, [string]$To, [string]$Hash) {
  Assert-FileHash $From $Hash
  # Write a NEW file with destination inheritance. Do not carry the NSIS
  # staging directory's administrators-only ACL over to the audio engine.
  [IO.File]::WriteAllBytes($To, [IO.File]::ReadAllBytes($From))
  Assert-FileHash $To $Hash
}

function Publish-File([string]$Source, [string]$Target, [string]$Hash) {
  if ([IO.File]::Exists($Target)) {
    if ((Get-FileHash -LiteralPath $Target -Algorithm SHA256).Hash -eq $Hash) { return }
    [IO.File]::Replace($Source, $Target, "$Source.previous")
  } else { [IO.File]::Move($Source, $Target) }
  Assert-FileHash $Target $Hash
}

function Install-Package([string]$Id) {
  [void][IO.Directory]::CreateDirectory("$stage\package\payload")
  foreach ($name in $packageFiles) {
    Copy-VerifiedFile "$PSScriptRoot\$name" "$stage\package\$name" $files.$name
  }
  foreach ($name in 'setup.ps1','SoundDeckHost.exe','SoundDeckMic.dll') {
    Copy-VerifiedFile "$PSScriptRoot\$name" "$stage\$name" $files.$name
  }
  Copy-VerifiedFile "$PSScriptRoot\audio-files.json" "$stage\package\audio-files.json" $Id
  # Install only the reviewed inventory. The vendor signature is checked
  # separately, immediately before an explicit device operation.
  $vendor = Get-Content -LiteralPath "$stage\package\vbcable-provenance.json" -Raw | ConvertFrom-Json
  foreach ($item in $vendor.files.PSObject.Properties) {
    $name = $item.Name
    if ($name -notmatch '\A[a-z0-9_-]+\.[a-z0-9]+\z') { throw 'Invalid cable payload name.' }
    Copy-VerifiedFile "$PSScriptRoot\payload\$name" "$stage\package\payload\$name" $item.Value
  }

  $target = "$root\$Id"
  if ([IO.Directory]::Exists($target)) {
    # Reinstalling the same release also repairs damaged optional resources.
    [IO.Directory]::Move($target, "$stage\previous")
  }
  try { [IO.Directory]::Move("$stage\package", $target) }
  catch {
    if ([IO.Directory]::Exists("$stage\previous")) { [IO.Directory]::Move("$stage\previous", $target) }
    throw
  }
  $hash = $files.'SoundDeckMic.dll'
  Publish-File "$stage\SoundDeckMic.dll" (Get-EffectPath $hash) $hash
  Publish-File "$stage\SoundDeckHost.exe" "$root\SoundDeckHost.exe" $files.'SoundDeckHost.exe'
  Publish-File "$stage\setup.ps1" "$root\setup.ps1" $files.'setup.ps1'
  Write-Settings $audio @{ Package = $Id }
}

function Remove-Package([string]$Path) {
  # Delete only the sealed directory for our own release. A damaged or
  # unrelated directory is never a reason to recursively delete a parent.
  $id = [IO.Path]::GetFileName($Path)
  $inventory = "$Path\audio-files.json"
  if ($id -notmatch $hashPattern -or ![IO.File]::Exists($inventory) -or
      (Get-FileHash -LiteralPath $inventory -Algorithm SHA256).Hash -ne $id) { return }
  foreach ($child in (Get-ChildItem -LiteralPath $Path -Force)) {
    if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected audio package link.' }
    if ($child.PSIsContainer -and $child.Name -ne 'payload') { throw 'Unexpected audio package directory.' }
  }
  if ([IO.Directory]::Exists("$Path\payload")) {
    foreach ($item in (Get-ChildItem -LiteralPath "$Path\payload" -Force)) {
      if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected directory or link in the cable package.'
      }
    }
  }
  [IO.Directory]::Delete($Path, $true)
}

function Remove-OldPackages([string]$Keep) {
  foreach ($entry in (Get-ChildItem -LiteralPath $root -Force)) {
    if (!$entry.PSIsContainer -and $entry.Name -match '\ASoundDeckMic-([a-f0-9]{64})\.dll\z') {
      $hash = $Matches[1]
      if ($Keep -and $hash -eq $files.'SoundDeckMic.dll') { continue }
      if ((Get-FileHash -LiteralPath $entry.FullName -Algorithm SHA256).Hash -ne $hash) { continue }
      try { [IO.File]::Delete($entry.FullName) }
      catch [IO.IOException], [UnauthorizedAccessException] {
        # Never schedule a live content-addressed path for deletion. Another
        # install or rollback could need that very same DLL before reboot.
        $name = ".retired-$([Guid]::NewGuid().ToString('N')).dll"
        try { [IO.File]::Move($entry.FullName, "$root\$name") }
        catch {
          if (!$Keep) { throw 'An audio file is still in use. Restart Windows and retry the uninstall.' }
          # If a handle also prevents renaming, the next setup can retry.
          $name = $null
        }
        if ($name) {
          [IO.File]::AppendAllText("$PSScriptRoot\retired.txt", "$name`r`n", [Text.Encoding]::ASCII)
        }
        Write-Warning 'A previous microphone effect is in use. Restart Windows to finish audio setup.'
        Set-RestartNeeded Package
      }
    }
  }
  foreach ($entry in (Get-ChildItem -LiteralPath $root -Directory -Force)) {
    if ($entry.Name -ne $Keep -and $entry.Name -match $hashPattern) { Remove-Package $entry.FullName }
  }
}

function Resolve-LegacyRestart {
  $pending = Read-Setting $audio 'RestartBootId'
  if ($null -eq $pending) { return }
  if ($pending -eq (Read-Setting $bootKey 'BootId')) {
    # The old flag mixed three causes. Preserve evidence of pending file
    # cleanup and driver work independently of the current Direct graph.
    if ([IO.Directory]::GetFiles($root, '.retired-*.dll').Count) {
      Write-Settings $audio @{ PackageRestartBootId = $pending }
    }
    $record = Get-Recovery
    $state = & "$root\SoundDeckHost.exe" --list | ConvertFrom-Json
    if ($LASTEXITCODE -or !$state) { return }
    if ($state.backend -eq 'windows-vbcable' -or ($state.cableInstalled -and !$state.cableReady)) {
      Write-Settings $audio @{ CableRestartBootId = $pending }
    } elseif (!$record -or $record.Phase -ne 'Active' -or $state.audioUnavailable -or
              (Read-Setting $preferences $record.EndpointId) -ne $record.Placement -or
              $state.microphones.id -notcontains $record.EndpointId) {
      # Unverified at upgrade. A later successful service reload can resolve it.
      Write-Settings $audio @{ RefreshRestartBootId = $pending }
    }
  }
  Write-Settings $audio @{ RestartBootId = $null }
}

try {
  if ($Action -eq 'Uninstall' -and !(Read-Setting $audio 'InstallSchema') -and !(Read-Setting $audio 'Recovery')) {
    exit 0
  }
  $lock = Open-InstallRoot
  if ($Action -eq 'Install') {
    $inventory = "$PSScriptRoot\audio-files.json"
    $id = (Get-FileHash -LiteralPath $inventory -Algorithm SHA256).Hash.ToLowerInvariant()
    $files = Get-Content -LiteralPath $inventory -Raw | ConvertFrom-Json
    Write-Settings $audio @{ InstallSchema = 1 }
    $stage = "$root\.install-$([Guid]::NewGuid().ToString('N'))"
    Install-Package $id
    Initialize-Backend
    Update-Direct
    Remove-OldPackages $id
    Resolve-LegacyRestart
  } else {
    Disconnect-Direct
    Clear-DirectPreferences
    Remove-OwnedCable
    Remove-OldPackages ''
    foreach ($name in 'SoundDeckHost.exe','setup.ps1') { [IO.File]::Delete("$root\$name") }
    # An invalid inventory, a damaged DLL or a retired image may have to
    # stay behind. Keep only the ownership marker while the protected root
    # is nonempty so reinstall can repair it without adopting unknown roots.
    $remaining = @(Get-ChildItem -LiteralPath $root -Force | Where-Object { $_.Name -ne 'setup.lock' })
    $schema = if ($remaining.Count) { 1 }
    Write-Settings $audio @{
      Backend = $null; Package = $null; InstallSchema = $schema; RestartBootId = $null
      CableRestartBootId = $null; PackageRestartBootId = $null; RefreshRestartBootId = $null
      CableOwned = $null; CableIdentity = $null; PreviousEndpointId = $null; PreviousUserSid = $null
    }
    Remove-EmptyKey $audio
    Remove-EmptyKey 'SOFTWARE\SoundDeckStudio'
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
} finally {
  if ($stage -and [IO.Directory]::Exists($stage)) { [IO.Directory]::Delete($stage, $true) }
  if ($lock) { $lock.Dispose() }
}
if ($Action -eq 'Uninstall') {
  [IO.File]::Delete("$root\setup.lock")
  if (![IO.Directory]::GetFileSystemEntries($root).Count) { [IO.Directory]::Delete($root) }
}
if ($restartNeeded -or $audioStopped) { exit 3010 }
exit 0
