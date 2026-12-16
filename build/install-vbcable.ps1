# Loaded by verify-vbcable.ps1 only after it has verified the complete package.
function Get-InstalledVbCableVersion {
  # The .sys file version can differ from DriverVer. Match the base cable's
  # hardware ID, independent of endpoint names, locale and other VB-Audio products.
  $devices = @(PnpDevice\Get-PnpDevice -PresentOnly | Where-Object { $_.HardwareID -contains "VBAudioVACWDM" })
  if ($devices.Count -eq 0) { return $null }
  if ($devices.Count -ne 1) { throw "Found multiple VB-CABLE devices. Cannot safely select a driver to update." }

  $version = (PnpDevice\Get-PnpDeviceProperty -InstanceId $devices[0].InstanceId -KeyName DEVPKEY_Device_DriverVersion).Data
  if ($version -notmatch '^\d+\.\d+\.\d+\.\d+$') {
    throw "Could not determine the installed VB-CABLE driver version."
  }
  return [version] $version
}

function Install-VbCable {
  param([string] $SetupPath, [version] $DriverVersion)

  Import-Module -Name "$PSHOME\Modules\PnpDevice\PnpDevice.psd1" -Force -ErrorAction Stop
  $installed = Get-InstalledVbCableVersion
  if ($null -eq $installed) {
    # Only the vendor helper creates the root-enumerated device. Its hidden
    # install mode does not upgrade an existing cable.
    Write-Host "Installing VB-CABLE $DriverVersion..."
    $setup = Start-Process -FilePath $SetupPath -ArgumentList "-i -h" -Wait -PassThru
    if ($setup.ExitCode -notin 0, 3010) {
      throw "VB-CABLE setup failed with exit code $($setup.ExitCode)."
    }
    # VB-Audio requires a restart after initial installation even on exit 0.
    return 3010
  }
  if ($installed -ge $DriverVersion) {
    Write-Host "Keeping installed VB-CABLE $installed."
    return 0
  }

  # Let Windows rank the single reviewed INF against the installed driver.
  # Never remove the working cable or force a downgrade or reboot.
  Write-Host "Updating VB-CABLE from $installed to $DriverVersion..."
  $inf = Join-Path (Split-Path -Parent $SetupPath) "vbMmeCable64_win10.inf"
  $pnputil = Join-Path ([Environment]::SystemDirectory) "pnputil.exe"
  $update = Start-Process -FilePath $pnputil -ArgumentList ('/add-driver "{0}" /install' -f $inf) -NoNewWindow -Wait -PassThru
  if ($update.ExitCode -eq 3010) { return 3010 }
  if ($update.ExitCode -ne 0) {
    throw "VB-CABLE driver update failed (PnPUtil exit code $($update.ExitCode))."
  }

  # Adding a package to the Driver Store alone is not a successful upgrade.
  $active = Get-InstalledVbCableVersion
  if ($null -eq $active -or $active -lt $DriverVersion) {
    throw "Windows did not activate the updated VB-CABLE driver."
  }
  Write-Host "VB-CABLE $active is active."
  return 0
}
