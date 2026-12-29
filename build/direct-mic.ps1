# SoundDeck owns at most one effect slot on one recording endpoint.
# The protected write-ahead record is independent of the user-writable latch.
$clsid = '{3B940949-1D9A-42D6-BE82-4D68CE32E671}'
$com = "SOFTWARE\Classes\CLSID\$clsid"
$apo = "SOFTWARE\Classes\AudioEngine\AudioProcessingObjects\$clsid"
$capture = 'SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Capture'
$lfx = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},1'
$efx = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},7'
$modes = '{d3993a3f-99c2-4402-b5ec-a92a0367664b},7'
$streamModes = '{d3993a3f-99c2-4402-b5ec-a92a0367664b},5'
$modeModes = '{d3993a3f-99c2-4402-b5ec-a92a0367664b},6'
# Per-stream effects can attach to the meter instead of a call. Prefer one
# shared endpoint effect, then legacy global, then default-mode processing.
$placements = [ordered]@{
  EFX = @{ Effect = $efx; Modes = $modes; Composite = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},15' }
  GFX = @{ Effect = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},2'; Modes = $null }
  MFX = @{ Effect = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},6'; Modes = $modeModes; Composite = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},14' }
}
$preferences = "$audio\MicPlacements"
$defaultMode = '{C18E2F7E-933D-4965-B7D1-1EEF228D2AF3}'
$disabled = '{1da5d803-d492-4edd-8c23-e0c0ffee7f0e},5'
$effectsSelection = '{c876062a-a276-4ed6-b15b-3962e69007f8},2'
$voiceClarityId = '{348C62B2-0B77-466D-A7DB-E2AB84498212}'
$voiceClarityPack = '{9e6136e0-57ab-4949-b57a-3627be142855},100'
$deviceEffectsId = '{00D5B26C-4D0F-4A83-BB69-C2F12DC5FB10}'

function Get-Recovery {
  $saved = Read-Setting $audio 'Recovery'
  if ($null -eq $saved) { return $null }
  $record = $saved | ConvertFrom-Json
  # Earlier builds could only claim an empty EFX slot and its mode list.
  if ($record.Schema -eq 1) {
    $record | Add-Member -NotePropertyMembers @{ Placement = 'EFX'; OwnsModes = $true }
    $record.Schema = 2
  }
  if ($record.Schema -ne 2 -or $record.Placement -isnot [string] -or !$placements.Contains($record.Placement) -or
      $record.OwnsModes -isnot [bool] -or $record.EndpointId -notmatch $endpointPattern -or
      $record.UserSid -notmatch $accountPattern -or $record.Hash -notmatch $hashPattern -or
      ($record.Pending -and $record.Pending -notmatch $hashPattern) -or
      $record.CreatedFx -isnot [bool] -or $record.Phase -notin 'Preparing','Active','Removing') {
    Stop-Setup 3 'The Direct microphone recovery record is invalid. No device was changed.'
  }
  return $record
}

function Save-Recovery($Record) {
  Write-Settings $audio @{ Recovery = ($Record | ConvertTo-Json -Compress) }
}

function Clear-DirectPreferences {
  $key = $machine.OpenSubKey($preferences, $true)
  if (!$key) { return }
  try {
    foreach ($id in $key.GetValueNames()) {
      if ($id -match $endpointPattern) { $key.DeleteValue($id, $false) }
    }
  } finally { $key.Dispose() }
  Remove-EmptyKey $preferences
}

function Resolve-DirectChange {
  $record = Get-Recovery
  if (!$record -or $record.Phase -eq 'Active' -or (Read-Setting $direct 'EndpointId')) { return $record }
  # No selected endpoint means Settings cannot offer Restore. Setup can lose
  # power just before writing the identity or just after removing it. Only
  # finish the journal if there is no remaining effect, server or latch.
  $device = Get-DevicePath $record.EndpointId
  $owner = Read-Setting $direct 'UserSid'
  if (($owner -and $owner -ne $record.UserSid) -or
      ($record.Phase -eq 'Preparing' -and ($record.CreatedFx -or $record.EffectStarted -ne $false)) -or
      $null -ne (Read-Setting "$direct\State" 'Armed') -or
      (Read-Setting "$com\InprocServer32" '') -or
      (Read-Setting "$device\FxProperties" $placements[$record.Placement].Effect) -eq $clsid) { return $record }
  if ($record.Phase -eq 'Removing') { Set-RestartNeeded Refresh }
  Write-Settings $direct @{ UserSid = $null; Verification = $null; Placement = $null; OtherEffects = $null; AwaitingEffects = $null }
  Remove-EmptyKey $direct
  Write-Settings $audio @{ Recovery = $null }
  return $null
}

function Get-DevicePath([string]$Id) {
  if ($Id -notmatch $endpointPattern) { Stop-Setup 2 'Choose a valid recording endpoint.' }
  return "$capture\$($Matches[1])"
}

function Open-Effects([string]$Device) {
  # Opening a Windows-owned key with the default KEY_WRITE can fail even
  # when the precise SetValue permission is available.
  $rights = [Security.AccessControl.RegistryRights]::ReadKey -bor [Security.AccessControl.RegistryRights]::SetValue
  return $machine.OpenSubKey("$Device\FxProperties", [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, $rights)
}

function Test-OurModes($Key, [string]$Name = $modes) {
  return $Name -and $Key.GetValueNames() -contains $Name -and $Key.GetValueKind($Name) -eq 'MultiString' -and
         ($Key.GetValue($Name) -join ',') -eq $defaultMode
}

function Test-OurEffect($Key, [string]$Name = $efx) {
  return $Key.GetValueNames() -contains $Name -and $Key.GetValueKind($Name) -eq 'String' -and $Key.GetValue($Name) -eq $clsid
}

function Stop-EffectConflict {
  Stop-Setup 8 'This input already has audio effects. SoundDeck will leave them in place.'
}

function Assert-EffectIds($Key, [string]$Name, [string]$Kind) {
  if ($Key.GetValueKind($Name) -ne $Kind) { Stop-EffectConflict }
  $values = $Key.GetValue($Name)
  if (!$values) { Stop-EffectConflict }
  foreach ($value in $values) {
    $guid = $value -as [guid]
    if (!$guid -or $guid -eq [guid]::Empty -or $guid -eq [guid]$clsid) { Stop-EffectConflict }
  }
}

function Get-CompatiblePlacements($Key, $Existing) {
  if (!$Key) { return $placements.Keys }
  if ($Key.GetValue($disabled, 0)) { Stop-Setup 7 'Windows audio enhancements are disabled.' }
  $slot = if ($Existing) { $placements[$Existing.Placement] }
  $occupied = @{}
  $modeLists = @{}
  foreach ($name in $Key.GetValueNames()) {
    if ($slot -and (($name -eq $slot.Effect -and (Test-OurEffect $Key $name)) -or
                    ($name -eq $slot.Modes -and $Existing.OwnsModes -and (Test-OurModes $Key $name)))) { continue }
    if ($name -match '^\{d04e05a6-594b-4fb6-a80d-01af5eed7d1d\},(1|2|5|6|7|13|14|15)$') {
      $id = [int]$Matches[1]
      # Composite lists (13..15) occupy the same positions as 5..7.
      if ($id -ge 13) {
        Assert-EffectIds $Key $name 'MultiString'
        $id -= 8
      } else { Assert-EffectIds $Key $name 'String' }
      if ($occupied[$id]) { Stop-EffectConflict }
      $occupied[$id] = $true
    } elseif ($name -match '^\{d3993a3f-99c2-4402-b5ec-a92a0367664b\},(.*)$') {
      if ($Matches[1] -notin '5','6','7') { Stop-EffectConflict }
      $modeLists[[int]$Matches[1]] = $name
    }
  }
  foreach ($id in $modeLists.Keys) {
    # A vendor's mode list stays with its effect. A bare USB default SFX
    # or MFX capability can be left in place, as on the Fulla.
    if ($occupied[$id]) {
      Assert-EffectIds $Key $modeLists[$id] 'MultiString'
      continue
    }
    if ($id -eq 7 -or !(Test-OurModes $Key $modeLists[$id])) { Stop-EffectConflict }
  }
  if (!$occupied.Count) { return $placements.Keys }
  if ($occupied[1] -or $occupied[2]) {
    # Leave an already mixed graph alone. On a legacy-only input, prefer
    # sharing GFX if free, then try EFX. Windows can bypass LFX/GFX until
    # EFX is removed. Never move or replace either legacy registration.
    if ($occupied[5] -or $occupied[6] -or $occupied[7]) { Stop-EffectConflict }
    if (!$occupied[2]) { 'GFX' }
    return 'EFX'
  }
  if ($occupied[7] -and $occupied[6]) { Stop-EffectConflict }
  if (!$occupied[7]) { 'EFX' }
  if (!$occupied[6]) { 'MFX' }
}

function Assert-Capture([string]$Id, [int]$Attempts = 1) {
  for ($i = 0; $i -lt $Attempts; ++$i) {
    if ($i) { Start-Sleep -Milliseconds 500 }
    & "$package\SoundDeckAudioSetup.exe" --probe $Id
    if ($LASTEXITCODE -eq 0) { return }
  }
  Stop-Setup 2 'The selected microphone could not open a shared capture stream.'
}

function Test-DirectPlacement([string]$Id) {
  for ($i = 0; $i -lt 6; ++$i) {
    if ($i) { Start-Sleep -Milliseconds 500 }
    & "$package\SoundDeckAudioSetup.exe" --verify $Id
    if ($LASTEXITCODE -eq 0) { return $true }
    if ($LASTEXITCODE -eq 6) { return $false }
    if ($LASTEXITCODE -eq 9) { Stop-Setup 9 'Close other apps using this microphone, then try again.' }
    # Only retry a stream that's still coming back after the service restart.
    if ($LASTEXITCODE -ne 2) { Stop-Setup 3 'Could not start microphone verification.' }
  }
  return $null
}

# Keep this in memory until a successful start, including across rollback
# when a failed first start has left all the original dependents stopped.
$pendingAudioServices = [ordered]@{}
function Save-RunningDependents($Service) {
  # ServiceController.Stop also stops dependent services. Snapshot the live
  # tree before touching it, including vendor services, in parent-first order.
  foreach ($child in $Service.DependentServices) {
    if ($child.Status -ne 'Running' -or $pendingAudioServices.Contains($child.ServiceName)) { continue }
    $pendingAudioServices[$child.ServiceName] = $child
    Save-RunningDependents $child
  }
}

function Start-AudioService($Service) {
  # Windows can report Stopped before the previous host has finished exiting.
  # Back off on a failed start. Never issue a second stop to recover a start.
  $delays = 400,800,1600,3200
  $attempt = 0
  $timer = [Diagnostics.Stopwatch]::StartNew()
  while ($timer.Elapsed.TotalSeconds -lt 20) {
    $Service.Refresh()
    if ($Service.Status -eq 'Running') {
      # Start can be accepted and then fail just after reaching Running.
      Start-Sleep -Milliseconds 300
      $Service.Refresh()
      if ($Service.Status -eq 'Running') { return }
    }
    if ($Service.Status -eq 'Stopped') {
      if ($attempt -ge $delays.Count) { break }
      Start-Sleep -Milliseconds $delays[$attempt]
      $Service.Refresh()
      if ($Service.Status -ne 'Stopped') { continue }
      ++$attempt
      try { $Service.Start() }
      catch { Write-Warning "Start attempt $attempt for $($Service.ServiceName) failed. $($_.Exception.Message)" }
    } elseif ($Service.Status -notin 'StartPending','StopPending') { break }
    Start-Sleep -Milliseconds 150
  }
  Stop-Setup 11 "Could not start $($Service.ServiceName). Check Windows Audio in Services."
}

function Restart-WindowsAudio {
  $service = Get-Service -Name Audiosrv -ErrorAction Stop
  try {
    Save-RunningDependents $service
    try {
      if ($service.Status -eq 'Running') {
        $service.Stop()
        $service.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20))
      } elseif ($service.Status -notin 'Stopped','StopPending') {
        Stop-Setup 11 'Windows Audio is busy. Wait for it to start before trying again.'
      }
    } finally {
      # Even a failed Stop can have stopped some of the original services.
      Start-AudioService $service
      foreach ($child in @($pendingAudioServices.Values)) {
        try {
          Start-AudioService $child
          $pendingAudioServices.Remove($child.ServiceName)
          $child.Dispose()
        }
        catch { Write-Warning $_.Exception.Message }
      }
    }
    $script:audioStopped = $false
    if ($null -ne (Read-Setting $audio 'RefreshRestartBootId')) {
      Write-Settings $audio @{ RefreshRestartBootId = $null }
    }
  } finally { $service.Dispose() }
}

function Get-Registration([string]$Hash) {
  # In reverse creation order so cleanup can remove empty keys bottom-up.
  [pscustomobject]@{ Path = "$com\InprocServer32"; Values = @{ '' = (Get-EffectPath $Hash); ThreadingModel = 'Both' } }
  [pscustomobject]@{ Path = $com; Values = @{ '' = 'SoundDeck Microphone' } }
  [pscustomobject]@{ Path = $apo; Values = @{
    FriendlyName = 'SoundDeck Microphone'; Copyright = 'SoundDeck Studio'
    MajorVersion = 1; MinorVersion = 0; Flags = 15
    MinInputConnections = 1; MaxInputConnections = 1
    MinOutputConnections = 1; MaxOutputConnections = 1; MaxInstances = -1
    NumAPOInterfaces = 1; APOInterface0 = '{FD7F2B29-24D0-4B5C-B177-592C39F9CA10}'
  } }
}

function Assert-Registration($Record) {
  foreach ($path in $com,$apo,$direct) {
    $key = $machine.OpenSubKey($path)
    if (!$key) { continue }
    $key.Dispose()
    if (!$Record) { Stop-Setup 3 'An unrecognized microphone registration already exists.' }
  }
  if (!$Record) { return }
  $server = Read-Setting "$com\InprocServer32" ''
  if ($null -ne $server -and $server -ne (Get-EffectPath $Record.Hash) -and
      (!$Record.Pending -or $server -ne (Get-EffectPath $Record.Pending))) {
    Stop-Setup 3 'The microphone COM server changed outside SoundDeck. No registration was replaced.'
  }
  # Check all rows before changing any of them, including on a mic switch.
  foreach ($row in (Get-Registration $Record.Hash)) {
    $key = $machine.OpenSubKey($row.Path)
    if ($key) {
      try {
        foreach ($name in $key.GetValueNames()) {
          if (!$row.Values.ContainsKey($name) -or
              (!($row.Path -eq "$com\InprocServer32" -and !$name) -and ![object]::Equals($key.GetValue($name), $row.Values[$name]))) {
            Stop-Setup 3 'An existing audio registration has changed. No foreign value was overwritten.'
          }
        }
      } finally { $key.Dispose() }
    }
  }
}

function Register-Effect($Record, [string]$Hash, [switch]$Update) {
  Assert-Registration $Record
  Assert-FileHash (Get-EffectPath $Hash) $Hash
  $server = Read-Setting "$com\InprocServer32" ''
  if ($Update -and !$server) { Stop-Setup 3 'Repair Direct in Settings before updating a missing registration.' }
  # Journal both valid paths so an interrupted switch can still be undone.
  if ($Record.Pending -and $server -eq (Get-EffectPath $Record.Pending)) { $Record.Hash = $Record.Pending }
  if ($Hash -ne $Record.Hash) {
    $Record.Pending = $Hash
    Save-Recovery $Record
  }
  if ($Update) {
    Write-Settings "$com\InprocServer32" @{ '' = (Get-EffectPath $Hash) }
  } else {
    foreach ($row in (Get-Registration $Hash)) { Write-Settings $row.Path $row.Values }
  }
  $Record.Hash = $Hash
  $Record.Pending = ''
  Save-Recovery $Record
}

function Update-Direct {
  $record = Resolve-DirectChange
  if (!$record) { return }
  if ($record.Phase -ne 'Active') {
    Stop-Setup 3 'A previous change was interrupted. Restore the original microphone in Settings.'
  }
  $hash = $files.'SoundDeckMic.dll'
  # An existing graph may still be using the old image. Leave the attachment,
  # worker permission and crash latch intact. Never restart audio in an update.
  if ($record.Hash -ne $hash -or $record.Pending) { Register-Effect $record $hash -Update }
  # Upgrades can describe a legacy attachment, but cannot mark it verified.
  Write-Settings $direct @{ Placement = $record.Placement }
}

function Set-DirectIdentity($Record, [int]$InitialArmed) {
  Write-Settings $direct @{ EndpointId = $Record.EndpointId; UserSid = $Record.UserSid }
  $security = [Security.AccessControl.RegistrySecurity]::new()
  # Only the latch can be changed by the selected account. QueryValue and
  # SetValue (0x3) exclude CreateSubKey, changing permissions and deletion.
  $security.SetSecurityDescriptorSddlForm("O:BAG:BAD:P(A;;KA;;;SY)(A;;KA;;;BA)(A;;KR;;;LS)(A;;0x3;;;$($Record.UserSid))")
  $mode = [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree
  $key = $machine.OpenSubKey("$direct\State", $mode, [Security.AccessControl.RegistryRights]::FullControl)
  if (!$key) {
    $key = $machine.CreateSubKey("$direct\State", $mode, [Microsoft.Win32.RegistryOptions]::None, $security)
  } else {
    # A normal CreateSubKey handle lacks WRITE_DAC. Request it explicitly
    # when refreshing an existing latch and never rewrite its Armed value.
    try { $key.SetAccessControl($security) }
    catch { $key.Dispose(); throw }
  }
  try {
    if ($key.GetValueNames() -notcontains 'Armed') { $key.SetValue('Armed', $InitialArmed) }
  } finally { $key.Dispose() }
}

function Add-EndpointEffect($Record) {
  $slot = $placements[$Record.Placement]
  $device = Get-DevicePath $Record.EndpointId
  $key = Open-Effects $device
  if (!$key) {
    & "$package\SoundDeckAudioSetup.exe" --create-effects
    if ($LASTEXITCODE -ne 0) { Stop-Setup 2 'Could not create an effects store on the selected recording endpoint.' }
    $Record.CreatedFx = $true
    Save-Recovery $Record
    $key = Open-Effects $device
  }
  if (!$key) { Stop-Setup 2 'The recording endpoint has no writable effects store.' }
  try {
    # The driver may have changed the graph since preflight, including
    # between probes or while restoring a prior mic.
    $available = @(Get-CompatiblePlacements $key $null)
    if ($Record.Placement -notin $available) { Stop-EffectConflict }
    # Journal ownership before writing. A matching, pre-existing MFX list
    # is borrowed and must survive a retry, rollback, repair or uninstall.
    $Record.OwnsModes = $slot.Modes -and $key.GetValueNames() -notcontains $slot.Modes
    $Record.EffectStarted = $true
    Save-Recovery $Record
    $names = $key.GetValueNames()
    if ($slot.Effect -in $names -or $slot.Composite -in $names -or ($Record.OwnsModes -and $slot.Modes -in $names)) {
      $Record.EffectStarted = $false
      Save-Recovery $Record
      Stop-EffectConflict
    }
    if ($Record.OwnsModes) {
      $key.SetValue($slot.Modes, [string[]]@($defaultMode), [Microsoft.Win32.RegistryValueKind]::MultiString)
    }
    $key.SetValue($slot.Effect, $clsid)
    if (!(Test-OurEffect $key $slot.Effect) -or ($slot.Modes -and !(Test-OurModes $key $slot.Modes))) {
      throw 'The endpoint registration could not be verified.'
    }
    $otherEffects = if ($Record.Placement -eq 'EFX' -and ($lfx -in $names -or $placements.GFX.Effect -in $names)) {
      'legacy'
    } elseif ($available.Count -lt $placements.Count) { 'shared' }
    Write-Settings $direct @{ OtherEffects = $otherEffects }
  } finally { $key.Dispose() }
}

function Remove-EndpointEffect($Record, [switch]$KeepStore) {
  $device = Get-DevicePath $Record.EndpointId
  if ($Record.EffectStarted -eq $false) {
    if ($Record.CreatedFx -and !$KeepStore) { Remove-EmptyKey "$device\FxProperties" }
    return
  }
  $key = Open-Effects $device
  if (!$key) { return } # A removed device need not be recreated for cleanup.
  try {
    $slot = $placements[$Record.Placement]
    $ours = Test-OurEffect $key $slot.Effect
    if ($ours) { $key.DeleteValue($slot.Effect) }
    # A driver that took the slot may be using the same default mode.
    if ($Record.OwnsModes -and $key.GetValueNames() -notcontains $slot.Effect -and
        $key.GetValueNames() -notcontains $slot.Composite -and
        (Test-OurModes $key $slot.Modes)) {
      $key.DeleteValue($slot.Modes)
    }
  } finally { $key.Dispose() }
  if ($Record.CreatedFx -and !$KeepStore) { Remove-EmptyKey "$device\FxProperties" }
}

function Disconnect-Direct([switch]$DeferRestart) {
  $record = Get-Recovery
  if (!$record) { return }
  $record.Phase = 'Removing'
  Save-Recovery $record
  Remove-EndpointEffect $record
  $server = Read-Setting "$com\InprocServer32" ''
  if ($record.Pending -and $server -eq (Get-EffectPath $record.Pending)) { $record.Hash = $record.Pending }
  foreach ($row in (Get-Registration $record.Hash)) {
    if ($server -and $server -ne (Get-EffectPath $record.Hash) -and $row.Path -ne $apo) { continue }
    $key = $machine.OpenSubKey($row.Path, $true)
    if (!$key) { continue }
    try {
      foreach ($name in $row.Values.Keys) {
        if ([object]::Equals($key.GetValue($name), $row.Values[$name])) { $key.DeleteValue($name, $false) }
      }
    } finally { $key.Dispose() }
    Remove-EmptyKey $row.Path
  }
  # State has no trusted metadata and does not grant the user CreateSubKey.
  $machine.DeleteSubKey("$direct\State", $false)
  Write-Settings $direct @{ EndpointId = $null; UserSid = $null; Verification = $null; Placement = $null; OtherEffects = $null; AwaitingEffects = $null }
  Remove-EmptyKey $direct
  if (!$DeferRestart) {
    try { Restart-WindowsAudio }
    catch {
      Write-Warning $_.Exception.Message
      # If the service stopped, its next start will read the restored graph.
      # Report the outage live rather than persisting a reboot requirement.
      if ((Get-Service -Name Audiosrv -ErrorAction SilentlyContinue).Status -eq 'Stopped') {
        $script:audioStopped = $true
      } else { Set-RestartNeeded Refresh }
    }
  }
  Write-Settings $audio @{ Recovery = $null }
}

# The elevated process has no shared stdout. Keep at most four failed probes
# in memory, in order, including a possible second EFX after Windows Settings.
# Each digit is a mode (1..3), plus 3 when the capture stream couldn't open.
function Test-WithAudioRestart([string]$Id, [string]$Position) {
  Write-Settings $direct @{ Verification = [Guid]::NewGuid().ToString('B') }
  try {
    Restart-WindowsAudio
    $verified = Test-DirectPlacement $Id
    if (!$verified) {
      $digit = @{ EFX = 1; GFX = 2; MFX = 3 }[$Position]
      if ($null -eq $verified) { $digit += 3 }
      $script:failedProbes = 10 * $script:failedProbes + $digit
    }
    return $verified
  } finally {
    Write-Settings $direct @{ Verification = $null }
  }
}

# Windows may only offer Device Default Effects while an endpoint effect is
# registered. Keep EFX in place for the user to choose it in Windows Settings.
# Never write Windows' provider selection, change its ACL or disable effects.
function Wait-DeviceEffects([string]$Id) {
  $device = Get-DevicePath $Id
  $timer = [Diagnostics.Stopwatch]::StartNew()
  Write-Settings "$direct\State" @{ CancelEffects = $null }
  Write-Settings $direct @{ AwaitingEffects = $Id }
  try {
    while ($timer.Elapsed.TotalSeconds -lt 90) {
      if ((Read-Setting "$direct\State" 'CancelEffects') -eq 1) {
        Stop-Setup 1223 'Microphone setup was cancelled.'
      }
      if ((Read-Setting $device 'DeviceState') -ne 1) {
        Stop-Setup 2 'The microphone is no longer available.'
      }
      $choice = Read-Setting "$device\Properties" $effectsSelection
      if ((!$choice -or $choice -eq $deviceEffectsId) -and
          !(Read-Setting "$device\Properties" $disabled) -and !(Read-Setting "$device\FxProperties" $disabled)) {
        # Let Windows finish rebuilding the graph. A fresh probe still has to
        # verify this mic for both ordinary and communications clients.
        Start-Sleep -Milliseconds 600
        return
      }
      Start-Sleep -Milliseconds 300
    }
    Stop-Setup 12 'Timed out waiting for Device Default Effects.'
  } finally {
    Write-Settings $direct @{ AwaitingEffects = $null }
    Write-Settings "$direct\State" @{ CancelEffects = $null }
  }
}

# One elevation covers the complete search. A saved choice gets the first
# try on reselection. Explicit Repair starts at the most compatible position.
function Find-DirectPlacement($Record, [bool]$Repair, [bool]$Interactive, [string[]]$Order) {
  $script:failedProbes = 0
  $id = $Record.EndpointId
  $device = Get-DevicePath $id
  $preferred = Read-Setting $preferences $id
  if (!$Repair -and $preferred -is [string] -and $preferred -in $order) {
    $order = @($preferred) + @($order -ne $preferred)
  }
  $opened = $false
  foreach ($position in $order) {
    $Record.Placement = $position
    $Record.EffectStarted = $false
    $Record.OwnsModes = $false
    Save-Recovery $Record
    Add-EndpointEffect $Record
    $verified = Test-WithAudioRestart $id $position
    # A pack can be installed on an otherwise working input. Only intervene
    # after a real bypass with Voice Clarity explicitly selected on this mic.
    if ($Interactive -and $position -eq 'EFX' -and $verified -eq $false -and
        (Read-Setting "$device\Properties" $effectsSelection) -eq $voiceClarityId -and
        (Read-Setting "$device\FxProperties" $voiceClarityPack)) {
      Wait-DeviceEffects $id
      $verified = Test-WithAudioRestart $id $position
    }
    if ($null -ne $verified) { $opened = $true }
    if ($verified) {
      Write-Settings $preferences @{ $id = $position }
      return
    }
    Remove-EndpointEffect $Record -KeepStore
  }
  if (!$opened) { Stop-Setup 2 'The microphone did not reopen after Windows audio restarted.' }
  # Rollback can reinstate the previous registration but cannot establish
  # that it still works. Only the live probe can earn a new preference.
  if ($preferred) { Write-Settings $preferences @{ $id = $null } }
  Stop-Setup 6 'Windows did not apply the microphone effect in any supported position.'
}

# AudioSrv can open the new graph before setup returns. Start silent. Only
# rollback reinstates a previous registration without choosing another mode.
function Connect-Direct([string]$Id, [string]$Sid, [switch]$AfterRestart, [string]$RestorePlacement, [int]$InitialArmed = 1, [switch]$Interactive) {
  $device = Get-DevicePath $Id
  $previous = Resolve-DirectChange
  $repair = $previous -and $previous.EndpointId -eq $Id -and $previous.UserSid -eq $Sid
  if ($previous -and $previous.Phase -ne 'Active') { Stop-Setup 3 'Restore the original microphone before attaching again.' }
  Assert-Registration $previous
  Assert-FileHash "$root\SoundDeckHost.exe" $files.'SoundDeckHost.exe'
  Assert-FileHash (Get-EffectPath $files.'SoundDeckMic.dll') $files.'SoundDeckMic.dll'
  if ($AfterRestart) { Assert-Capture $Id 6 }
  else { Assert-Capture $Id }
  if (Read-Setting "$device\Properties" $disabled) { Stop-Setup 7 'Windows audio enhancements are disabled.' }
  $key = Open-Effects $device
  try { $available = @(Get-CompatiblePlacements $key $(if ($repair) { $previous })) }
  finally { if ($key) { $key.Dispose() } }
  if ($RestorePlacement -and $RestorePlacement -notin $available) { Stop-EffectConflict }

  if ($previous) {
    $armed = Read-Setting "$direct\State" 'Armed'
    if (!$repair) { Disconnect-Direct -DeferRestart }
  }
  $record = [pscustomobject]@{
    Schema = 2; Phase = 'Preparing'; EndpointId = $Id; UserSid = $Sid
    Placement = 'EFX'; OwnsModes = $false; CreatedFx = $false; EffectStarted = $false
    Hash = $files.'SoundDeckMic.dll'; Pending = ''
  }
  try {
    if ($repair) {
      # Keep the ACL, the original store's ownership and a valid rollback
      # record until the old slot has actually been removed.
      Register-Effect $previous $record.Hash
      Set-DirectIdentity $previous 1
      Write-Settings "$direct\State" @{ Armed = 1 }
      Remove-EndpointEffect $previous -KeepStore
      $record.CreatedFx = $previous.CreatedFx
      Save-Recovery $record
    } else {
      Save-Recovery $record
      Set-DirectIdentity $record $InitialArmed
      Register-Effect $record $record.Hash
    }
    if ($RestorePlacement) {
      $record.Placement = $RestorePlacement
      Add-EndpointEffect $record
      Restart-WindowsAudio
    } else {
      Find-DirectPlacement $record $repair $Interactive $available
    }
    $record.Phase = 'Active'
    Save-Recovery $record
    Write-Settings $direct @{ Placement = $record.Placement }
  } catch {
    $failure = $_
    Disconnect-Direct
    if ($previous) {
      Connect-Direct $previous.EndpointId $previous.UserSid -InitialArmed ([int]($armed -ne 0)) -AfterRestart -RestorePlacement $previous.Placement
    }
    throw $failure
  }
}
