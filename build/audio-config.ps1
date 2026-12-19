# Shared by the NSIS installer and the explicit Settings actions. Run only in
# 64-bit Windows PowerShell. All paths below are fixed or validated digests.
$machine = [Microsoft.Win32.Registry]::LocalMachine
$audio = 'SOFTWARE\SoundDeckStudio\Audio'
$direct = 'SOFTWARE\SoundDeckStudio\DirectMic'
$bootKey = 'SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters'
$root = [IO.Path]::Combine([Environment]::GetFolderPath('ProgramFiles'), 'SoundDeck Studio Audio')
$accountPattern = '\AS-1-(5-21|12-1)(-[0-9]{1,10}){4}\z'
$endpointPattern = '\A\{0\.0\.1\.00000000\}\.(\{[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\})\z'
$hashPattern = '\A[a-f0-9]{64}\z'
$packageFiles = @('audio-config.ps1', 'direct-mic.ps1', 'SoundDeckAudioSetup.exe',
                  'install-vbcable.ps1', 'verify-vbcable.ps1', 'vbcable-provenance.json')

function Stop-Setup([int]$Code, [string]$Message) {
  $exception = [InvalidOperationException]::new($Message)
  $exception.Data['ExitCode'] = $Code
  throw $exception
}

function Read-Setting([string]$Path, [string]$Name) {
  $key = $machine.OpenSubKey($Path)
  if (!$key) { return $null }
  try { return $key.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }
  finally { $key.Dispose() }
}

function Write-Settings([string]$Path, [hashtable]$Values) {
  $key = $machine.CreateSubKey($Path)
  try {
    foreach ($name in $Values.Keys) {
      if ($null -eq $Values[$name]) { $key.DeleteValue($name, $false) }
      else { $key.SetValue($name, $Values[$name]) }
    }
  } finally { $key.Dispose() }
}

function Remove-EmptyKey([string]$Path) {
  $key = $machine.OpenSubKey($Path)
  if (!$key) { return }
  try { $empty = $key.ValueCount -eq 0 -and $key.SubKeyCount -eq 0 }
  finally { $key.Dispose() }
  if ($empty) { $machine.DeleteSubKey($Path, $false) }
}

function Set-RestartNeeded([ValidateSet('Cable','Package','Refresh')][string]$Reason) {
  $boot = Read-Setting $bootKey 'BootId'
  # A successful AudioSrv reload can satisfy a pending graph refresh. It
  # cannot complete a driver install or retire an in-use DLL at boot.
  if ($boot -is [int]) { Write-Settings $audio @{ ("${Reason}RestartBootId") = $boot } }
  $script:restartNeeded = $true
}

function Get-EffectPath([string]$Hash) {
  if ($Hash -notmatch $hashPattern) { Stop-Setup 3 'Invalid SoundDeck microphone recovery digest.' }
  return [IO.Path]::Combine($root, "SoundDeckMic-$Hash.dll")
}

function Assert-FileHash([string]$File, [string]$Expected) {
  if ($Expected -notmatch $hashPattern -or ![IO.File]::Exists($File) -or
      ([IO.File]::GetAttributes($File) -band [IO.FileAttributes]::ReparsePoint) -or
      (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Expected) {
    Stop-Setup 3 "Missing or changed audio setup file: $File. Run the SoundDeck installer again."
  }
}

function Assert-User([string]$Sid) {
  if ($Sid -notmatch $accountPattern -or ([Security.Principal.SecurityIdentifier]::new($Sid)).Value -cne $Sid) {
    Stop-Setup 3 'Expected a Windows account SID.'
  }
  & "$package\SoundDeckAudioSetup.exe" --user $Sid
  if ($LASTEXITCODE -ne 0) { Stop-Setup 3 'The requesting Windows account could not be verified.' }
}

function Invoke-Cable([ValidateSet('Install','Remove','Cleanup')][string]$Operation) {
  # Keep the driver helper out of the control flow until all package hashes,
  # its Authenticode identity and the trusted timestamp have been checked.
  $manifest = "$package\vbcable-provenance.json"
  $setup = "$package\payload\VBCABLE_Setup_x64.exe"
  & "$package\verify-vbcable.ps1" -FilePath $setup -ManifestPath $manifest | Out-Null
  $reviewed = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json
  . "$package\install-vbcable.ps1"
  $status = Invoke-VbCable $Operation $setup $reviewed
  if ($status -eq 3010) { Set-RestartNeeded Cable }
  elseif ($status -ne 0) { throw "Unexpected VB-CABLE setup result $status." }
}

function Remove-OwnedCable {
  if ((Read-Setting $audio 'CableOwned') -ne 1) { return }
  try { Invoke-Cable Cleanup }
  catch { Write-Warning "Leaving VB-CABLE installed. $($_.Exception.Message)" }
}

function Initialize-Backend {
  if ((Read-Setting $audio 'Backend') -notin 'windows-apo','windows-vbcable') {
    # The pre-Direct installer never recorded ownership. A matching driver
    # version or an old app uninstall key cannot establish a right to remove.
    Remove-OwnedCable
    Write-Settings $audio @{ Backend = 'windows-apo' }
  }
}

function Clear-PreviousMic {
  Write-Settings $audio @{ PreviousEndpointId = $null; PreviousUserSid = $null }
}

function Select-Direct([string]$Sid, [switch]$CableRemoved) {
  $previous = Read-Setting $audio 'PreviousEndpointId'
  $owner = Read-Setting $audio 'PreviousUserSid'
  # A removed cable cannot be the fallback if restoration fails. For a
  # reversible switch keep the working route and approval until we succeed.
  if ($CableRemoved) { Write-Settings $audio @{ Backend = 'windows-apo' } }
  if ($previous -and $owner -ceq $Sid -and !(Read-Setting $audio 'Recovery')) {
    try { Connect-Direct $previous $Sid -AfterRestart:$CableRemoved }
    catch {
      # An explicit switch must still let the user pick a different mic when
      # the old input can no longer use Direct. Keep setup errors actionable.
      if ($_.Exception.Data['ExitCode'] -notin 2,6,7,8 -or (Read-Setting $audio 'Recovery')) { throw }
      $script:chooseMicrophone = $true
      Write-Warning 'Choose a microphone again. The previously selected input could not use Direct.'
    }
  }
  Write-Settings $audio @{ Backend = 'windows-apo' }
  Clear-PreviousMic
}

function Invoke-AudioAction([string]$Action, [string]$EndpointId, [string]$UserSid) {
  if ($Action -in 'Attach','InstallCable','RemoveCable','UseDirect') { Assert-User $UserSid }
  if ($Action -ne 'Attach' -and $EndpointId) { throw 'Only Attach accepts a microphone ID.' }
  switch ($Action) {
    'Attach' {
      if ((Read-Setting $audio 'Backend') -eq 'windows-vbcable') {
        Stop-Setup 3 'Switch to Direct before selecting a microphone.'
      }
      Connect-Direct $EndpointId $UserSid -Interactive
      Clear-PreviousMic
    }
    'Repair' {
      $record = Get-Recovery
      if (!$record) { Stop-Setup 3 'Select a microphone before repairing Direct.' }
      Assert-User $record.UserSid
      Connect-Direct $record.EndpointId $record.UserSid -Interactive
    }
    { $_ -in 'Recover','Detach' } {
      Disconnect-Direct
      Clear-PreviousMic
    }
    'InstallCable' {
      $record = Get-Recovery
      Invoke-Cable Install
      if ($record) {
        Write-Settings $audio @{ PreviousEndpointId = $record.EndpointId; PreviousUserSid = $record.UserSid }
        Disconnect-Direct
      }
      Write-Settings $audio @{ Backend = 'windows-vbcable' }
    }
    'RemoveCable' {
      Invoke-Cable Remove
      Select-Direct $UserSid -CableRemoved
    }
    'UseDirect' { Select-Direct $UserSid }
    default { throw 'Unsupported audio setup action.' }
  }
}
