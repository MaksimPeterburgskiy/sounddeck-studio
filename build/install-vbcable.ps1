# Loaded by Invoke-Cable only after the complete vendor package is verified.
# Pack45 and Pack46 shipped this same setup program. Keep the historical INF
# digest for explicit removal of a reviewed older base cable (revision 971b11de).
$pack45Inf = '61c857be74831cc299d9be62f8d49d137f14063454fc54f859d5bc9b4b813daf'

function Get-InstalledVbCable([switch]$PresentOnly) {
  Import-Module -Name "$PSHOME\Modules\PnpDevice\PnpDevice.psd1" -Force -ErrorAction Stop
  # Include non-present devices in the ambiguity check. Never use a friendly
  # name or a wildcard that could also select VB-Audio's other products.
  # The Windows CIM cmdlet treats an explicit -PresentOnly:$false as a
  # filter for absent devices. Omit it to include both present and absent.
  $filter = @{}
  if ($PresentOnly) { $filter.PresentOnly = $true }
  $devices = @(PnpDevice\Get-PnpDevice @filter | Where-Object { $_.HardwareID -contains 'VBAudioVACWDM' })
  if ($devices.Count -eq 0) { return $null }
  # A removed node may still exist without its service or INF until reboot.
  if ($devices.Count -eq 1 -and $devices[0].Present -eq $false) {
    return [pscustomobject]@{ Present = $false }
  }
  if ($devices.Count -ne 1 -or $devices[0].ClassGuid -ne '{4d36e96c-e325-11ce-bfc1-08002be10318}' -or
      $devices[0].Service -ne 'VBAudioVACMME') {
    Stop-Setup 4 'The installed VB-CABLE device is ambiguous or unrecognized.'
  }
  $id = $devices[0].InstanceId
  $properties = @{}
  $keys = 'DEVPKEY_Device_DriverVersion','DEVPKEY_Device_DriverProvider','DEVPKEY_Device_DriverInfPath'
  foreach ($item in (PnpDevice\Get-PnpDeviceProperty -InstanceId $id -KeyName $keys)) {
    $properties[$item.KeyName] = $item.Data
  }
  $version = $properties.DEVPKEY_Device_DriverVersion
  $inf = $properties.DEVPKEY_Device_DriverInfPath
  if ($version -notmatch '\A[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\z' -or
      $properties.DEVPKEY_Device_DriverProvider -ne 'VB-Audio Software' -or
      $inf -notmatch '\Aoem[0-9]+\.inf\z') {
    Stop-Setup 4 'Unrecognized VB-CABLE driver provider, version or published INF.'
  }
  $windows = [Environment]::GetFolderPath('Windows')
  $hash = (Get-FileHash -LiteralPath "$windows\INF\$inf" -Algorithm SHA256).Hash
  $first = (PnpDevice\Get-PnpDeviceProperty -InstanceId $id -KeyName DEVPKEY_Device_FirstInstallDate -ErrorAction SilentlyContinue).Data
  # A re-created ROOT\MEDIA instance can reuse both its number and OEM INF.
  # Without a stable installation date we cannot claim ownership for cleanup.
  $firstUtc = if ($first -is [datetime]) { $first.ToUniversalTime() }
  $identity = if ($firstUtc) { "$id|$inf|$version|$hash|$($firstUtc.Ticks)" }
  return [pscustomobject]@{
    Version = [version]$version; Hash = $hash; Identity = $identity; Present = $devices[0].Present
    ProblemCode = $devices[0].ConfigManagerErrorCode
    InstanceId = $id; FirstInstall = $firstUtc
  }
}

function Test-CableEndpoints {
  # A healthy PnP adapter can still have a disabled playback or recording
  # endpoint. Verify both immediately before taking down a working Direct mic.
  $hostFile = "$root\SoundDeckHost.exe"
  Assert-FileHash $hostFile $files.'SoundDeckHost.exe'
  $state = & $hostFile --list | ConvertFrom-Json
  return $LASTEXITCODE -eq 0 -and $state.cableReady -eq $true
}

function Assert-CableReady($Device) {
  if ($Device.ProblemCode -or !(Test-CableEndpoints)) {
    Stop-Setup 5 'Enable the VB-CABLE device and both CABLE Input and CABLE Output in Windows before switching.'
  }
}

function Test-ReviewedCable($Device, $Manifest) {
  return ($Device.Version -eq [version]$Manifest.driverVersion -and $Device.Hash -eq $Manifest.files.'vbMmeCable64_win10.inf') -or
         ($Device.Version -eq [version]'3.3.1.7' -and $Device.Hash -eq $pack45Inf)
}

function Set-CableOwner($Device) {
  if ($Device -and $Device.Identity) {
    Write-Settings $audio @{ CableOwned = 1; CableIdentity = $Device.Identity }
  } else {
    Write-Settings $audio @{ CableOwned = $null; CableIdentity = $null }
  }
}

function Invoke-CableProgram([string]$File, [string]$Arguments) {
  $process = Start-Process -FilePath $File -ArgumentList $Arguments -WorkingDirectory ([IO.Path]::GetDirectoryName($File)) -NoNewWindow -Wait -PassThru
  return $process.ExitCode
}

function Invoke-VbCable([string]$Operation, [string]$Setup, $Manifest) {
  $installed = Get-InstalledVbCable
  $owned = $installed -and $installed.Identity -and (Read-Setting $audio 'CableOwned') -eq 1 -and
           (Read-Setting $audio 'CableIdentity') -ceq $installed.Identity
  if ($Operation -eq 'Cleanup' -and !$owned) { return 0 }
  if ($installed.Present -eq $false) { Stop-Setup 13 'Restart Windows before changing the existing VB-CABLE device.' }
  if ($Operation -in 'Remove','Cleanup') {
    if (!$installed) { Set-CableOwner $null; return 0 }
    if (!(Test-ReviewedCable $installed $Manifest)) {
      Stop-Setup 4 'This base cable has an unreviewed driver. Switch to Direct and use its original uninstaller.'
    }
    # The explicit Uninstall action can remove an external base cable.
    # Automatic cleanup additionally requires the protected ownership record.
    $code = Invoke-CableProgram $Setup '-u -h'
    # Pack46 can return 1 for a successful removal. Verify the active device is gone.
    if ($code -ne 3010) {
      if ($code -notin 0,1) { throw "VB-CABLE removal failed with exit code $code." }
      if (Get-InstalledVbCable -PresentOnly) { throw 'VB-CABLE is still present after removal.' }
    }
    Set-CableOwner $null
    return 3010
  }
  if ($Operation -ne 'Install') { throw 'Invalid VB-CABLE operation.' }
  if (!$installed) {
    Set-CableOwner $null
    # Only the verified vendor helper creates this root-enumerated device.
    $start = [datetime]::UtcNow.AddSeconds(-1)
    $code = Invoke-CableProgram $Setup '-i -h'
    if ($code -notin 0,3010) { throw "VB-CABLE installation failed with exit code $code." }
    $created = Get-InstalledVbCable
    if ($created -and $created.Version -eq [version]$Manifest.driverVersion -and
        $created.Hash -eq $Manifest.files.'vbMmeCable64_win10.inf') {
      # A reappearing, older installation remains externally managed.
      if ($created.FirstInstall -ge $start -and $created.FirstInstall -le [datetime]::UtcNow) {
        Set-CableOwner $created
      }
    } elseif (!$code) { throw 'Could not verify a newly installed VB-CABLE device.' }
    return 3010
  }
  # Existing external cables never transfer ownership or authorize an upgrade.
  if (!$owned -or $installed.Version -ge [version]$Manifest.driverVersion) {
    Assert-CableReady $installed
    if (!$owned) { Set-CableOwner $null }
    return 0
  }
  if (!(Test-ReviewedCable $installed $Manifest)) { Stop-Setup 4 'Unrecognized older VB-CABLE package.' }
  # Keep an older owned installation working. Let Windows rank the reviewed
  # INF, never force a downgrade, and verify the active device after updating.
  $inf = [IO.Path]::Combine([IO.Path]::GetDirectoryName($Setup), 'vbMmeCable64_win10.inf')
  $pnputil = [IO.Path]::Combine([Environment]::SystemDirectory, 'pnputil.exe')
  $code = Invoke-CableProgram $pnputil ('/add-driver "{0}" /install' -f $inf)
  if ($code -eq 3010) { return 3010 }
  if ($code) { throw "VB-CABLE update failed with exit code $code." }
  $updated = Get-InstalledVbCable
  if (!$updated -or $updated.Version -lt [version]$Manifest.driverVersion -or !(Test-ReviewedCable $updated $Manifest)) {
    throw 'Windows did not activate the updated VB-CABLE driver.'
  }
  if ($updated.InstanceId -eq $installed.InstanceId -and $updated.FirstInstall -eq $installed.FirstInstall) {
    Set-CableOwner $updated
  } else { Set-CableOwner $null }
  Assert-CableReady $updated
  return 0
}
