# Exercise the setup decisions with in-memory registry keys and substitute
# only the OS boundaries. Never touch live audio, installers or HKLM.
$ErrorActionPreference = 'Stop'
$build = Join-Path (Split-Path -Parent $PSScriptRoot) 'build'
. (Join-Path $build 'audio-config.ps1')
. (Join-Path $build 'direct-mic.ps1')
. (Join-Path $build 'install-vbcable.ps1')

class TestKey {
  [hashtable]$Data = @{}
  [int]$ValueCount
  [int]$SubKeyCount
  [object] GetValue([string]$Name) { return $this.Data[$Name] }
  [object] GetValue([string]$Name, [object]$Default) {
    if ($this.Data.ContainsKey($Name)) { return $this.Data[$Name] }
    return $Default
  }
  [object] GetValue([string]$Name, [object]$Default, [object]$Options) { return $this.GetValue($Name, $Default) }
  [string[]] GetValueNames() { return $this.Data.Keys }
  [string] GetValueKind([string]$Name) {
    if ($this.Data[$Name] -is [string[]]) { return 'MultiString' }
    return 'String'
  }
  [void] SetValue([string]$Name, [object]$Value) { $this.Data[$Name] = $Value; $this.ValueCount = $this.Data.Count }
  [void] SetValue([string]$Name, [object]$Value, [object]$Kind) { $this.SetValue($Name, $Value) }
  [void] DeleteValue([string]$Name) { $this.Data.Remove($Name); $this.ValueCount = $this.Data.Count }
  [void] DeleteValue([string]$Name, [bool]$Throw) { $this.DeleteValue($Name) }
  [void] Dispose() {}
}
class TestRegistry {
  [hashtable]$Keys = @{}
  [TestKey] OpenSubKey([string]$Path) { return $this.Keys[$Path] }
  [TestKey] OpenSubKey([string]$Path, [bool]$Write) { return $this.Keys[$Path] }
  [TestKey] OpenSubKey([string]$Path, [object]$Mode, [object]$Rights) { return $this.Keys[$Path] }
  [TestKey] CreateSubKey([string]$Path) {
    if (!$this.Keys.ContainsKey($Path)) { $this.Keys[$Path] = [TestKey]::new() }
    return $this.Keys[$Path]
  }
  [void] DeleteSubKey([string]$Path, [bool]$Throw) { $this.Keys.Remove($Path) }
}

$machine = [TestRegistry]::new()
$manifest = Get-Content -LiteralPath (Join-Path $build 'vbcable-provenance.json') -Raw | ConvertFrom-Json
$files = @{ 'SoundDeckMic.dll' = 'a' * 64; 'SoundDeckHost.exe' = 'b' * 64 }
$mic = '{0.0.1.00000000}.{9BC4930D-6543-4005-AB9A-94D7573D36D5}'
$other = '{0.0.1.00000000}.{A2222222-6543-4005-AB9A-94D7573D36D5}'
$sid = 'S-1-5-21-11-22-33-1000'
$second = 'S-1-5-21-11-22-33-1001'
$fx = $machine.CreateSubKey("$(Get-DevicePath $mic)\FxProperties")
$control = $machine.CreateSubKey("$(Get-DevicePath $other)\FxProperties")
$commands = [Collections.Generic.List[string]]::new()
$vendor = [IO.Path]::Combine($build, 'test only', 'VBCABLE_Setup_x64.exe')
$driverExit = 0
$base = [pscustomobject]@{
  Identity = 'base-install-1'; Version = [version]'3.5.2.0'; Hash = $manifest.files.'vbMmeCable64_win10.inf'
  Present = $true; ProblemCode = 0; InstanceId = 'ROOT\MEDIA\0001'; FirstInstall = [datetime]::UtcNow
}

function Expect([bool]$Condition, [string]$Scenario) {
  if (!$Condition) { throw "Failed: $Scenario" }
}
function Expect-Failure([scriptblock]$Run, [string]$Reason) {
  try { & $Run }
  catch { if ($_.Exception.Message -like "*$Reason*") { return }; throw }
  throw "Expected failure: $Reason"
}

# Simulate both failure signals seen during a service reload. A start can
# throw synchronously or be accepted and immediately return to Stopped.
class TestService {
  [string]$ServiceName = 'Audiosrv'
  [string]$Status = 'Running'
  [object[]]$DependentServices = @()
  [int]$Stops
  [int]$Starts
  [int]$Failures
  [bool]$ExitAfterStart
  [void] Stop() {
    ++$this.Stops
    foreach ($child in $this.DependentServices) {
      if ($child.Status -eq 'Running') { $child.Stop() }
    }
    $this.Status = 'Stopped'
  }
  [void] WaitForStatus([string]$state, [TimeSpan]$timeout) {
    if ($this.Status -ne $state) { throw 'Unexpected service wait' }
  }
  [void] Start() {
    if ($this.Status -ne 'Stopped') { throw 'Unexpected start' }
    ++$this.Starts
    if ($this.Starts -le $this.Failures) { throw 'Transient start failure' }
    $this.Status = 'Running'
    $this.ExitAfterStart = $this.Failures -gt 0 -and $this.Starts -eq ($this.Failures + 1)
  }
  [void] Refresh() {
    if ($this.ExitAfterStart) { $this.ExitAfterStart = $false; $this.Status = 'Stopped' }
  }
  [void] Dispose() {}
}
& {
  $svc = [TestService]::new()
  $vendorService = [TestService]@{ ServiceName = 'Vendor' }
  $inactive = [TestService]@{ ServiceName = 'Idle'; Status = 'Stopped' }
  $svc.DependentServices = @($vendorService, $inactive)
  function Get-Service { return $svc }
  function Start-Sleep([int]$Milliseconds) { $waits.Add($Milliseconds) }
  $waits = [Collections.Generic.List[int]]::new()
  $svc.Failures = 1
  Write-Settings $bootKey @{ BootId = 102 }
  Set-RestartNeeded Refresh
  Set-RestartNeeded Cable
  Set-RestartNeeded Package
  Restart-WindowsAudio
  Expect ($svc.Stops -eq 1 -and $svc.Starts -eq 3 -and $svc.Status -eq 'Running' -and
          ($waits | Measure-Object -Sum).Sum -gt 1000) 'back off on failed starts without repeating the stop'
  Expect ($vendorService.Starts -eq 1 -and $inactive.Starts -eq 0) 'restore only previously running dependents'
  Expect ($null -eq (Read-Setting $audio 'RefreshRestartBootId') -and
          (Read-Setting $audio 'CableRestartBootId') -eq 102 -and
          (Read-Setting $audio 'PackageRestartBootId') -eq 102) 'keep independent driver and package restart requirements'
  $svc.Failures = 100
  Expect-Failure { Restart-WindowsAudio } 'Could not start'
  Expect ($svc.Status -eq 'Stopped' -and $svc.Starts -lt 10) 'permanent service failure has a bounded retry budget'
  $svc.Failures = 0
  Restart-WindowsAudio
  Expect ($svc.Stops -eq 2 -and $svc.Status -eq 'Running' -and $vendorService.Status -eq 'Running' -and
          $inactive.Starts -eq 0) 'rollback restores audio and previously active dependents without another stop'
  Write-Settings $audio @{ CableRestartBootId = $null; PackageRestartBootId = $null }
}

# Windows PowerShell's generated PnP cmdlet distinguishes an omitted switch
# from an explicitly false one. Use ambiguous fixtures so the real discovery
# function must stop before reading any hardware or published INF.
& {
  $pnp = New-Module -Name PnpDevice -ScriptBlock {
    function Get-PnpDevice([switch]$PresentOnly) {
      foreach ($present in $true, $false) {
        if ($PSBoundParameters.ContainsKey('PresentOnly') -and $present -ne $PresentOnly.IsPresent) { continue }
        [pscustomobject]@{ Present = $present; HardwareID = if ($present) { 'VBAudioVACWDM' } else { 'unrelated' } }
      }
    }
  }
  function Import-Module { Microsoft.PowerShell.Core\Import-Module $pnp -Scope Local }
  Expect-Failure { Get-InstalledVbCable } 'ambiguous'
  Expect-Failure { Get-InstalledVbCable -PresentOnly } 'ambiguous'
}

function Assert-FileHash([string]$File) {
  if ($invalidEffect -and $File -like '*.dll') { Stop-Setup 3 'Missing or changed audio setup file' }
}
function Assert-User([string]$User) { if ($User -notmatch $accountPattern) { throw 'Not a user SID' } }
function Set-DirectIdentity($Record, [int]$InitialArmed) {
  Write-Settings $direct @{ EndpointId = $Record.EndpointId; UserSid = $Record.UserSid }
  if ($null -eq (Read-Setting "$direct\State" 'Armed')) { Write-Settings "$direct\State" @{ Armed = $InitialArmed } }
  if ($vendorChanged) { $fx.SetValue($modes, [string[]]@($defaultMode)) }
}
function Assert-Capture([string]$Id, [int]$Attempts = 1) {
  if ($slowAfterRestart -and $Id -eq $mic -and $restarts -gt $before -and $Attempts -lt 2) {
    Stop-Setup 2 'Endpoint not ready after audio restart.'
  }
  if ($Id -eq $unavailable -or ($Id -eq $failAfterAttach -and (Read-Setting $direct 'EndpointId') -eq $Id)) {
    Stop-Setup 2 'Cannot open capture.'
  }
}
$trials = [Collections.Generic.List[string]]::new()
function Test-DirectPlacement([string]$Id) {
  $current = Get-Recovery
  $slot = $placements[$current.Placement]
  $store = Open-Effects (Get-DevicePath $Id)
  Expect ((Read-Setting $direct 'Verification') -and (Read-Setting "$direct\State" 'Armed') -eq 1) 'probe while armed'
  Expect ((Test-OurEffect $store $slot.Effect) -and (!$slot.Modes -or (Test-OurModes $store $slot.Modes))) 'verify the registered placement'
  Expect (@($placements.Values | Where-Object { Test-OurEffect $store $_.Effect }).Count -eq 1) 'never stack candidates'
  $trials.Add($current.Placement)
  Assert-Capture $Id 6
  if ($cannotReopen -eq $current.Placement) { return $null }
  return !$accepted -or $accepted -eq $current.Placement
}
function Restart-WindowsAudio { $script:restarts++ }
function Get-InstalledVbCable { return $script:device }
function Test-CableEndpoints { return !$missingCablePin }
function Invoke-CableProgram([string]$File, [string]$Arguments) {
  $commands.Add("$File $Arguments")
  if ($driverExit -notin 0,1) { return $driverExit }
  if ($Arguments -eq '-i -h') { $base.FirstInstall = [datetime]::UtcNow.AddDays(-$driverAgeDays) }
  if (!$driverStuck) { $script:device = if ($Arguments -eq '-u -h') { $null } else { $base } }
  return $driverExit
}
function Invoke-Cable([string]$Operation) {
  if ((Invoke-VbCable $Operation $vendor $manifest) -eq 3010) { Set-RestartNeeded Cable }
}

Initialize-Backend
Expect ((Read-Setting $audio 'Backend') -eq 'windows-apo' -and !$commands.Count) 'fresh Direct without a cable operation'
$interrupted = [pscustomobject]@{
  Schema = 1; Phase = 'Preparing'; EndpointId = $mic; UserSid = $sid
  CreatedFx = $false; EffectStarted = $false; Hash = $files.'SoundDeckMic.dll'; Pending = ''
}
# Simulate power loss between the journal write and selection of a microphone.
Save-Recovery $interrupted
Invoke-AudioAction Attach $other $sid
Expect ((Get-Recovery).EndpointId -eq $other -and (Test-OurEffect $control) -and !$fx.ValueCount) 'retry an interrupted selection without touching the old target'
Invoke-AudioAction Recover
# The other possible interruption with no selection is after removing the
# registration and identity, just before clearing the journal.
$interrupted.Phase = 'Removing'
$interrupted.EffectStarted = $true
Save-Recovery $interrupted
$before = $restarts
$fx.SetValue($efx, $clsid)
Expect-Failure { Update-Direct } 'interrupted'
Expect ((Get-Recovery).Phase -eq 'Removing' -and (Test-OurEffect $fx)) 'do not forget an interrupted change while the effect is present'
$fx.DeleteValue($efx)
Update-Direct
Expect (!(Get-Recovery) -and $restarts -eq $before -and !$commands.Count) 'an update can finish completed removal without restarting audio'
Expect-Failure { Invoke-AudioAction Attach ($mic + '\..\Render') $sid } 'valid recording endpoint'
Expect-Failure { Invoke-AudioAction Attach $mic 'S-1-5-18' } 'user SID'
Expect-Failure { Invoke-AudioAction Unknown } 'unsupported'
$fx.SetValue($disabled, 1)
Expect-Failure { Invoke-AudioAction Attach $mic $sid } 'disabled'
$fx.SetValue($disabled, 0)
$fx.SetValue($efx, 'Vendor effect')
Expect-Failure { Invoke-AudioAction Attach $mic $sid } 'already has audio effects'
Expect ($fx.GetValue($efx) -eq 'Vendor effect' -and !(Get-Recovery)) 'never replace a vendor effect'
$fx.DeleteValue($efx)
Write-Settings $com @{ '' = 'Other publisher' }
Expect-Failure { Invoke-AudioAction Attach $mic $sid } 'unrecognized'
$machine.DeleteSubKey($com, $false)
$vendorChanged = $true
Expect-Failure { Invoke-AudioAction Attach $mic $sid } 'already has audio effects'
Expect ((Test-OurModes $fx) -and !(Get-Recovery)) 'preserve a vendor mode inserted before the first endpoint write'
$fx.DeleteValue($modes)
$vendorChanged = $false
$failAfterAttach = $mic
Expect-Failure { Invoke-AudioAction Attach $mic $sid } 'Cannot open capture'
Expect (!$fx.GetValue($efx) -and !$fx.GetValue($modes) -and !(Get-Recovery) -and !$machine.OpenSubKey($com)) 'rollback after capture failure'

$failAfterAttach = $null
Invoke-AudioAction Attach $mic $sid
Expect ((Test-OurEffect $fx) -and (Test-OurModes $fx) -and !$control.ValueCount) 'only the selected mic changes'
Expect ((Read-Setting "$direct\State" 'Armed') -eq 1) 'new attachment stays silent before the worker starts'
$before = $restarts
$files.'SoundDeckMic.dll' = 'c' * 64
Write-Settings $apo @{ FriendlyName = 'New manufacturer' }
Expect-Failure { Update-Direct } 'registration has changed'
Expect ((Read-Setting "$com\InprocServer32" '') -eq (Get-EffectPath ('a' * 64)) -and !(Get-Recovery).Pending) 'preflight rejects a changed APO before touching COM'
Write-Settings $apo @{ FriendlyName = 'SoundDeck Microphone' }
Update-Direct
Expect ($restarts -eq $before -and (Read-Setting "$com\InprocServer32" '') -eq (Get-EffectPath $files.'SoundDeckMic.dll')) 'update without interrupting a graph'
Invoke-AudioAction Repair
Expect ((Read-Setting "$direct\State" 'Armed') -eq 1) 'repair retains the silence latch'
$failAfterAttach = $other
$slowAfterRestart = $true
$before = $restarts
Expect-Failure { Invoke-AudioAction Attach $other $sid } 'Cannot open capture'
Expect ((Read-Setting $direct 'EndpointId') -eq $mic -and !$control.ValueCount -and (Read-Setting "$direct\State" 'Armed') -eq 1) 'failed switch restores previous mic and latch'
$slowAfterRestart = $false
$failAfterAttach = $null
$control.SetValue($disabled, 1)
$fx.SetValue($efx, 'New vendor effect')
Invoke-AudioAction Recover
Expect ($fx.GetValue($efx) -eq 'New vendor effect' -and (Test-OurModes $fx) -and $fx.GetValue($disabled) -eq 0) 'preserve newer effect and explicit enhancement settings'
Expect (!$machine.OpenSubKey($direct) -and !$machine.OpenSubKey($apo) -and !$machine.OpenSubKey($com)) 'recovery removes registrations'
$fx.DeleteValue($efx)
$fx.DeleteValue($modes)
Invoke-AudioAction Recover

# The Kraken 7.1 V2 uses both legacy slots. EFX can take priority without
# touching the driver's registrations, including on repair and rollback.
& {
  $local = '{B4D15CD1-6397-11E6-BDF4-0800200C9A66}'
  $globalEffect = '{06687E71-F043-403A-BF49-CB591BA6E103}'
  $gfx = $placements.GFX.Effect
  $fx.SetValue($lfx, $local)
  $fx.SetValue($gfx, $globalEffect)
  Write-Settings $preferences @{ $mic = 'GFX' }
  $trials.Clear()
  $accepted = 'EFX'
  Invoke-AudioAction Attach $mic $sid
  Invoke-AudioAction Repair
  Expect (($trials -join ',') -eq 'EFX,EFX' -and (Read-Setting $direct 'OtherEffects') -eq 'legacy' -and
          $fx.GetValue($lfx) -eq $local -and $fx.GetValue($gfx) -eq $globalEffect) 'EFX leaves both Kraken registrations in place'
  Invoke-AudioAction Recover
  $accepted = 'none'
  Expect-Failure { Invoke-AudioAction Attach $mic $sid } 'any supported position'
  Expect (!$fx.GetValue($efx) -and !$fx.GetValue($modes) -and !(Get-Recovery) -and
          $fx.GetValue($lfx) -eq $local -and $fx.GetValue($gfx) -eq $globalEffect) 'failed EFX restores the legacy-only layout'
  $fx.DeleteValue($lfx)
  $fx.DeleteValue($gfx)
}

# Never overwrite a registered effect or mode list, including composite effects.
& {
  $prefix = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},'
  $foreign = '{1639DD32-ACBE-46FE-AA33-7F3C2438C2D8}'
  $foreignModes = [string[]]@($defaultMode, '{98951333-B9CD-48B1-A0A3-FF40682D73F7}')
  foreach ($case in @(
      @{ Slot = 1; Order = 'GFX,EFX' },
      @{ Slot = 2; Order = 'EFX' },
      @{ Slot = 5; Modes = $streamModes; Order = 'EFX,MFX' },
      @{ Slot = 6; Modes = $modeModes; Order = 'EFX' },
      @{ Slot = 7; Modes = $modes; Order = 'MFX' },
      @{ Slot = 13; Modes = $streamModes; Order = 'EFX,MFX' },
      @{ Slot = 14; Modes = $modeModes; Order = 'EFX' },
      @{ Slot = 15; Modes = $modes; Order = 'MFX' })) {
    $name = $prefix + $case.Slot
    if ($case.Slot -ge 13) { $fx.SetValue($name, [string[]]@($foreign)) }
    else { $fx.SetValue($name, $foreign) }
    if ($case.Modes) { $fx.SetValue($case.Modes, $foreignModes) }
    $count = $fx.ValueCount
    $kind = $fx.GetValueKind($name)
    $accepted = $case.Order.Split(',')[-1]
    Write-Settings $preferences @{ $mic = 'GFX' }
    $trials.Clear()
    Invoke-AudioAction Attach $mic $sid
    $expected = if ($case.Slot -le 2) { 'legacy' } else { 'shared' }
    Expect (($trials -join ',') -eq $case.Order -and (Read-Setting $direct 'OtherEffects') -eq $expected) "skip incompatible placements for slot $($case.Slot)"
    Invoke-AudioAction Repair
    Invoke-AudioAction Detach
    Expect ($fx.ValueCount -eq $count -and $fx.GetValueKind($name) -eq $kind -and
            ($fx.GetValue($name) -join ',') -eq $foreign -and !$machine.OpenSubKey($direct) -and
            (!$case.Modes -or ($fx.GetValue($case.Modes) -join ',') -eq ($foreignModes -join ','))) 'repair and detach leave existing effects and modes intact'
    $fx.DeleteValue($name)
    if ($case.Modes) { $fx.DeleteValue($case.Modes) }
  }
  $fx.SetValue($efx, $foreign)
  $fx.SetValue($modes, $foreignModes)
  $accepted = 'none'
  $trials.Clear()
  Expect-Failure { Invoke-AudioAction Attach $mic $sid } 'any supported position'
  Expect (($trials -join ',') -eq 'MFX' -and !(Get-Recovery) -and $fx.GetValue($efx) -eq $foreign -and
          !$fx.GetValue($modeModes) -and !$fx.GetValue($placements.MFX.Effect)) 'rollback removes only the failed candidate'
  $before = $restarts
  foreach ($number in 1,2,6,14,15) {
    $name = $prefix + $number
    if ($number -ge 13) { $fx.SetValue($name, [string[]]@($foreign)) }
    else { $fx.SetValue($name, $foreign) }
    Expect-Failure { Invoke-AudioAction Attach $mic $sid } 'already has audio effects'
    $fx.DeleteValue($name)
  }
  Expect ($restarts -eq $before -and !(Get-Recovery)) 'no changes when all positions are occupied or incompatible'
  $fx.DeleteValue($efx)
  $fx.DeleteValue($modes)
  Clear-DirectPreferences
  $accepted = 'EFX'
  Invoke-AudioAction Attach $mic $sid
  $fx.SetValue($placements.EFX.Composite, [string[]]@($foreign))
  Invoke-AudioAction Detach
  Expect (!$fx.GetValue($efx) -and (Test-OurModes $fx) -and
          $fx.GetValue($placements.EFX.Composite)[0] -eq $foreign) 'a new composite effect keeps its mode list'
  $fx.DeleteValue($placements.EFX.Composite)
  $fx.DeleteValue($modes)
  Clear-DirectPreferences
}

# Fulla on usbaudio2.inf has no occupied effect slots, just two default
# processing-mode lists. Test the actual registry kinds and prior ownership.
$control.SetValue($disabled, 0)
$control.SetValue($streamModes, [string[]]@($defaultMode))
$control.SetValue($modeModes, [string[]]@($defaultMode))
foreach ($number in 1,2,5,6,7,13,14,15) {
  $name = "{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},$number"
  $control.SetValue($name, 'Vendor')
  Expect-Failure { Invoke-AudioAction Attach $other $sid } 'already has audio effects'
  $control.DeleteValue($name)
}
$control.SetValue($modeModes, [string[]]@($defaultMode, 'other'))
Expect-Failure { Invoke-AudioAction Attach $other $sid } 'already has audio effects'
$control.SetValue($modeModes, $defaultMode)
Expect-Failure { Invoke-AudioAction Attach $other $sid } 'already has audio effects'
$control.SetValue($modeModes, [string[]]@($defaultMode))
$trials.Clear()
$accepted = 'MFX'
Invoke-AudioAction Attach $other $sid
Expect (($trials -join ',') -eq 'EFX,GFX,MFX' -and (Get-Recovery).Placement -eq 'MFX' -and
        !(Get-Recovery).OwnsModes -and !(Read-Setting $direct 'Verification')) 'try positions in order without claiming existing modes'
Invoke-AudioAction Recover
Expect ($control.ValueCount -eq 3 -and (Test-OurModes $control $streamModes) -and
        (Test-OurModes $control $modeModes) -and $control.GetValue($disabled) -eq 0) 'preserve USB capabilities on detach'
$trials.Clear()
Invoke-AudioAction Attach $other $sid
Expect (($trials -join ',') -eq 'MFX') 'verify the cached position first'
$accepted = 'GFX'
$trials.Clear()
Invoke-AudioAction Repair
Expect (($trials -join ',') -eq 'EFX,GFX' -and (Read-Setting $preferences $other) -eq 'GFX' -and
        (Test-OurModes $control $modeModes)) 'repair rechecks preferred order and preserves borrowed USB modes'
$accepted = 'none'
$trials.Clear()
$cannotReopen = 'GFX'
Expect-Failure { Invoke-AudioAction Attach $mic $sid } 'any supported position'
Expect ($failedProbes -eq 153) 'distinguish an unopened GFX stream from EFX and MFX that opened without the effect'
$cannotReopen = $null
Expect (($trials -join ',') -eq 'EFX,GFX,MFX' -and !(Read-Setting $preferences $mic) -and
        !$fx.GetValue($modeModes) -and !$fx.GetValue($placements.MFX.Effect) -and
        (Get-Recovery).EndpointId -eq $other -and (Get-Recovery).Placement -eq 'GFX' -and
        (Test-OurEffect $control $placements.GFX.Effect) -and (Read-Setting "$direct\State" 'Armed') -eq 1 -and
        !$commands.Count) 'failure cleans temporary modes and restores the previous mic and placement without installing a driver'
Write-Settings "$direct\State" @{ Armed = 0 }
Expect-Failure { Invoke-AudioAction Repair } 'any supported position'
Expect ((Read-Setting "$direct\State" 'Armed') -eq 0 -and (Test-OurEffect $control $placements.GFX.Effect) -and
        !(Read-Setting $direct 'Verification') -and !(Read-Setting $preferences $other)) 'failed repair preserves prior latch and forgets a failed preference'
Invoke-AudioAction Recover
Expect ($control.ValueCount -eq 3) 'all original USB metadata survives the full failed search'
$trials.Clear()
Expect-Failure { Invoke-AudioAction Attach $other $sid } 'any supported position'
Expect (!(Get-Recovery) -and !$machine.OpenSubKey($direct) -and $control.ValueCount -eq 3) 'fresh failure restores the original input'
$accepted = 'EFX'
Write-Settings $preferences @{ $other = 'MFX'; $mic = 'wrong' }
$trials.Clear()
Invoke-AudioAction Attach $other $sid
Expect (($trials -join ',') -eq 'MFX,EFX' -and (Read-Setting $preferences $other) -eq 'EFX') 'stale preference falls back without duplicate retries'
$trials.Clear()
Invoke-AudioAction Attach $mic $sid
Expect (($trials -join ',') -eq 'EFX') 'invalid cache cannot choose a slot'
$accepted = $null

# A Windows 11 mic can offer only Off and Voice Clarity until EFX is
# registered. Model the user's Windows choice while the trial stays live.
& {
  $device = Get-DevicePath $other
  Write-Settings $device @{ DeviceState = 1 }
  Write-Settings "$device\Properties" @{ $effectsSelection = $voiceClarityId }
  $control.SetValue($voiceClarityPack, 'SWD\DRIVERENUM\VocaEffectPack')
  $accepted = 'GFX'
  function Start-Sleep([int]$Milliseconds) {
    Expect ((Read-Setting $direct 'AwaitingEffects') -eq $other -and
            !(Read-Setting $direct 'Verification') -and (Test-OurEffect $control)) 'offer the choice only on a staged input'
    if ($Milliseconds -eq 600) { return }
    if ($cancel) { Write-Settings "$direct\State" @{ CancelEffects = 1 } }
    else { Write-Settings "$device\Properties" @{ $effectsSelection = $deviceEffectsId } }
  }
  $cancel = $true
  $trials.Clear()
  Expect-Failure { Invoke-AudioAction Attach $other $sid } 'cancelled'
  Expect (($trials -join ',') -eq 'EFX' -and !($control.GetValue($efx)) -and
          (Read-Setting $direct 'EndpointId') -eq $mic -and (Test-OurEffect $fx) -and
          !(Read-Setting $direct 'AwaitingEffects') -and (Read-Setting "$device\Properties" $effectsSelection) -eq $voiceClarityId) 'cancelling restores the working input and leaves Voice Clarity alone'
  $cancel = $false
  $accepted = 'none'
  Expect-Failure { Invoke-AudioAction Attach $other $sid } 'any supported position'
  Expect ($failedProbes -eq 1123 -and (Get-Recovery).EndpointId -eq $mic) 'retain the two EFX attempts across rollback'
  Write-Settings "$device\Properties" @{ $effectsSelection = $voiceClarityId }
  $accepted = 'GFX'
  $trials.Clear()
  Invoke-AudioAction Attach $other $sid
  Expect (($trials -join ',') -eq 'EFX,EFX,GFX' -and (Get-Recovery).Placement -eq 'GFX' -and
          !(Read-Setting $direct 'AwaitingEffects') -and !(Read-Setting "$direct\State" 'CancelEffects')) 'after the provider change, verify again and continue the normal search'
  $accepted = 'EFX'
  Invoke-AudioAction Attach $mic $sid
  Expect ((Read-Setting "$device\Properties" $effectsSelection) -eq $deviceEffectsId -and
          $control.GetValue($voiceClarityPack) -and (Test-OurModes $control $modeModes)) 'preserve Windows settings and the USB processing mode list'
  $control.DeleteValue($voiceClarityPack)
  Write-Settings "$device\Properties" @{ $effectsSelection = $null }
}
# Upgrade an active EFX-only installation without reconfiguring live audio.
$old = Get-Recovery
$old.Schema = 1
$old.PSObject.Properties.Remove('Placement')
$old.PSObject.Properties.Remove('OwnsModes')
Save-Recovery $old
Invoke-AudioAction Repair
Expect ((Get-Recovery).Schema -eq 2 -and (Get-Recovery).OwnsModes) 'legacy attachment remains repairable'
Invoke-AudioAction Recover
Expect (!$fx.GetValue($modes) -and !$fx.GetValue($efx)) 'remove only legacy EFX registration'
Clear-DirectPreferences
Expect (!$machine.OpenSubKey($preferences)) 'forget cached placements on uninstall'
Invoke-AudioAction Attach $mic $sid

$device = [pscustomobject]@{ Present = $false }
Expect-Failure { Invoke-AudioAction InstallCable '' $sid } 'Restart Windows'
$device = $null
$driverExit = 5
Expect-Failure { Invoke-AudioAction InstallCable '' $sid } 'exit code 5'
Expect ((Get-Recovery).EndpointId -eq $mic -and (Read-Setting $audio 'Backend') -eq 'windows-apo') 'failed cable install preserves Direct'
$driverExit = 0
$commands.Clear()
Write-Settings $bootKey @{ BootId = 7 }
Invoke-AudioAction InstallCable '' $sid
Expect ($commands[0] -eq "$vendor -i -h" -and (Read-Setting $audio 'CableOwned') -eq 1 -and (Read-Setting $audio 'CableRestartBootId') -eq 7) 'record proven fresh install and restart'
Initialize-Backend
Expect (!(Get-Recovery) -and (Read-Setting $audio 'Backend') -eq 'windows-vbcable' -and $commands.Count -eq 1) 'preserve explicit choice on update'
$driverExit = 2
Expect-Failure { Invoke-AudioAction RemoveCable '' $sid } 'exit code 2'
Expect ((Read-Setting $audio 'Backend') -eq 'windows-vbcable') 'removal failure preserves explicit choice'
$driverExit = 1
$driverStuck = $true
Expect-Failure { Invoke-AudioAction RemoveCable '' $sid } 'still present'
Expect ((Read-Setting $audio 'Backend') -eq 'windows-vbcable' -and (Read-Setting $audio 'CableOwned') -eq 1) 'failed removal keeps ownership and selection'
$driverStuck = $false
Invoke-AudioAction RemoveCable '' $sid
Expect ($commands[-1] -eq "$vendor -u -h" -and !(Read-Setting $audio 'CableOwned') -and (Get-Recovery).EndpointId -eq $mic) 'a confirmed removal with exit 1 restores only the previous microphone'
Expect ((Read-Setting "$direct\State" 'Armed') -eq 1) 'returning from the cable stays silent until the worker reconnects'
$driverExit = 0

$device = $base
$commands.Clear()
Write-Settings $audio @{ Backend = $null }
Initialize-Backend
$missingCablePin = $true
Expect-Failure { Invoke-AudioAction InstallCable '' $sid } 'enable'
$missingCablePin = $false
$base.ProblemCode = 22
Expect-Failure { Invoke-AudioAction InstallCable '' $sid } 'enable'
$base.ProblemCode = 0
Expect ((Read-Setting $audio 'Backend') -eq 'windows-apo' -and (Get-Recovery).EndpointId -eq $mic) 'disabled cable endpoints or devices leave Direct in place'
Invoke-AudioAction InstallCable '' $sid
Remove-OwnedCable
Expect (!$commands.Count -and !(Read-Setting $audio 'CableOwned')) 'never take ownership of a pre-existing cable'
$invalidEffect = $true
Expect-Failure { Invoke-AudioAction UseDirect '' $sid } 'changed audio setup file'
Expect ((Read-Setting $audio 'Backend') -eq 'windows-vbcable' -and (Read-Setting $audio 'PreviousEndpointId') -eq $mic -and
        (Read-Setting $audio 'PreviousUserSid') -eq $sid) 'failed switch preserves cable selection and previous microphone'
$invalidEffect = $false
Invoke-AudioAction UseDirect '' $sid
Expect ((Get-Recovery).EndpointId -eq $mic -and !(Read-Setting $audio 'PreviousEndpointId')) 'retry after repair restores the microphone'
Invoke-AudioAction InstallCable '' $sid
Invoke-AudioAction UseDirect '' $second
Expect (!$commands.Count -and !(Get-Recovery) -and (Read-Setting $audio 'Backend') -eq 'windows-apo') 'leave the cable in place and never reattach for a different account'
Invoke-AudioAction Attach $mic $sid
Invoke-AudioAction InstallCable '' $sid
$unavailable = $mic
Invoke-AudioAction UseDirect '' $sid
Expect (!(Get-Recovery) -and (Read-Setting $audio 'Backend') -eq 'windows-apo') 'an unavailable previous microphone is not substituted'
$unavailable = $null
foreach ($failure in 'disabled','occupied','bypass') {
  $chooseMicrophone = $false
  Invoke-AudioAction Attach $mic $sid
  Invoke-AudioAction InstallCable '' $sid
  if ($failure -eq 'disabled') { $fx.SetValue($disabled, 1) }
  if ($failure -eq 'occupied') { $fx.SetValue($efx, 'other') }
  if ($failure -eq 'bypass') { $accepted = 'none' }
  Invoke-AudioAction UseDirect '' $sid
  Expect ($chooseMicrophone -and !(Get-Recovery) -and (Read-Setting $audio 'Backend') -eq 'windows-apo' -and
          !(Read-Setting $audio 'PreviousEndpointId')) "can choose a new mic after switching back with $failure"
  $fx.SetValue($disabled, 0)
  $fx.DeleteValue($efx, $false)
  $accepted = $null
}
Write-Settings $audio @{ CableOwned = 1; CableIdentity = 'replaced-install'; Backend = $null }
Initialize-Backend
Expect (!$commands.Count) 'an ownership flag alone cannot authorize removal'
Set-CableOwner $device
Write-Settings $audio @{ Backend = $null }
Initialize-Backend
Expect ($commands.Count -eq 1 -and $commands[0] -eq "$vendor -u -h") 'clean a verified managed legacy installation'
$device = [pscustomobject]@{ Identity = 'unreviewed'; Version = [version]'3.5.2.0'; Hash = 'd' * 64; Present = $true }
Expect-Failure { Invoke-AudioAction RemoveCable '' $sid } 'unreviewed'
Expect ($commands.Count -eq 1) 'matching version alone cannot authorize removal'
$device = [pscustomobject]@{
  Identity = 'old-device'; Version = [version]'3.3.1.7'; Hash = $pack45Inf; Present = $true
  InstanceId = $base.InstanceId; FirstInstall = $base.FirstInstall
}
Set-CableOwner $device
$driverExit = 259
Expect-Failure { Invoke-AudioAction InstallCable '' $sid } 'exit code 259'
$driverExit = 3010
Expect ((Invoke-VbCable Install $vendor $manifest) -eq 3010) 'pnputil requested restart'
$driverExit = 0
$driverStuck = $true
Expect-Failure { Invoke-AudioAction InstallCable '' $sid } 'did not activate'
$driverStuck = $false
Invoke-AudioAction InstallCable '' $sid
Expect ($commands[-1] -like '*pnputil.exe /add-driver "*vbMmeCable64_win10.inf" /install' -and (Read-Setting $audio 'CableIdentity') -eq $base.Identity) 'ranked in-place update of an older owned driver'
$device = $null
$driverAgeDays = 2
Invoke-AudioAction InstallCable '' $sid
Remove-OwnedCable
Expect ($commands[-1] -eq "$vendor -i -h" -and !(Read-Setting $audio 'CableOwned')) 'a reappearing device is never recorded as our install'
Write-Output 'Passed Direct registration, failure recovery, update, driver ownership and route selection checks.'
