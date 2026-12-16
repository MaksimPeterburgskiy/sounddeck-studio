param(
  [Parameter(Mandatory = $true)]
  [string] $PayloadDirectory
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$sourceManifest = Join-Path $repoRoot "build\vbcable-provenance.json"
$sourceVerifier = Join-Path $repoRoot "build\verify-vbcable.ps1"
$testRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("sounddeck-vbcable-verifier-" + [Guid]::NewGuid().ToString("N"))
$testPayload = Join-Path $testRoot "payload"
$testManifest = Join-Path $testRoot "vbcable-provenance.json"
$testVerifier = Join-Path $testRoot "verify-vbcable.ps1"
$hostileModule = Join-Path $testRoot "user-modules\Microsoft.PowerShell.Security"
$originalModulePath = $env:PSModulePath

function Test-Verification {
  param(
    [Parameter(Mandatory = $true)]
    [string] $Scenario,

    [string] $CandidateFile = "VBCABLE_Setup_x64.exe",
    [switch] $ShouldInstall
  )

  try {
    & $testVerifier -Install `
      -FilePath (Join-Path $testPayload $CandidateFile) `
      -ManifestPath $testManifest | Out-Null
  } catch {
    $attempted = $_.Exception.Message -eq "Driver setup attempted"
    if ($attempted -ne $ShouldInstall.IsPresent) {
      throw "Unexpected result for $Scenario. $($_.Exception.Message)"
    }
    return
  }
  throw "The verifier neither rejected $Scenario nor called the test driver script."
}

try {
  New-Item -ItemType Directory -Path $testPayload | Out-Null
  New-Item -ItemType Directory -Path $hostileModule | Out-Null
  Get-ChildItem -LiteralPath $PayloadDirectory -Force |
    Where-Object { $_.Name -cne "PROVENANCE.json" } |
    Copy-Item -Destination $testPayload -Recurse
  Copy-Item -LiteralPath $sourceManifest -Destination $testManifest
  Copy-Item -LiteralPath $sourceVerifier -Destination $testVerifier
  # Loading the driver script must be unreachable with hostile input, even
  # when verification is called with the installer's real -Install switch.
  Set-Content -LiteralPath (Join-Path $testRoot "install-vbcable.ps1") -Value 'throw "Driver setup attempted"'

  @'
function Get-AuthenticodeSignature {
  throw "A user-writable PowerShell module was loaded."
}
Export-ModuleMember -Function Get-AuthenticodeSignature
'@ | Set-Content -LiteralPath (Join-Path $hostileModule "Microsoft.PowerShell.Security.psm1") -Encoding UTF8

  $env:PSModulePath = Split-Path -Parent $hostileModule
  & $testVerifier `
    -FilePath (Join-Path $testPayload "VBCABLE_Setup_x64.exe") `
    -ManifestPath $testManifest | Out-Null

  Test-Verification -Scenario "the approved package" -ShouldInstall
  Test-Verification -Scenario "an alternate execution target" -CandidateFile "readme.txt"

  $tamperedManifest = Get-Content -LiteralPath $testManifest -Raw | ConvertFrom-Json
  $tamperedManifest.setup.authenticodeSimpleName = "Unapproved Publisher"
  $tamperedManifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $testManifest -Encoding UTF8
  Test-Verification -Scenario "a tampered provenance manifest"

  Copy-Item -LiteralPath $sourceManifest -Destination $testManifest -Force
  Set-Content -LiteralPath (Join-Path $testPayload "unexpected.dll") -Value "unreviewed companion"
  Test-Verification -Scenario "an unlisted package companion"

  Remove-Item -LiteralPath (Join-Path $testPayload "unexpected.dll") -Force
  Add-Content -LiteralPath (Join-Path $testPayload "readme.txt") -Value "tampered"
  Test-Verification -Scenario "a tampered package companion"
} finally {
  $env:PSModulePath = $originalModulePath
  Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output "VB-CABLE runtime verifier rejected target, module, manifest, inventory, and payload tampering."

# Exercise setup policy without touching the runner's devices. Provide only
# simulated PnP results and record every request to start a native program.
function Test-DriverSetup {
  param(
    [version] $Before,
    [version] $After,
    [int] $ExitCode,
    [string] $ExpectedCommand,
    [string] $ExpectedResult = "0"
  )

  . (Join-Path $repoRoot "build\install-vbcable.ps1")
  $commands = [Collections.Generic.List[string]]::new()
  function Get-InstalledVbCableVersion {
    if ($commands.Count -eq 0) { return $Before }
    return $After
  }
  function Start-Process {
    param($FilePath, $ArgumentList, [switch] $NoNewWindow, [switch] $Wait, [switch] $PassThru)
    $commands.Add("$FilePath $ArgumentList")
    return [pscustomobject] @{ ExitCode = $ExitCode }
  }

  try {
    $result = Install-VbCable -SetupPath "C:\Test only\VBCABLE_Setup_x64.exe" -DriverVersion "3.5.2.0"
  } catch {
    $result = $_.Exception.Message
  }
  if (($commands -join ",") -ne $ExpectedCommand -or [string] $result -notlike $ExpectedResult) {
    throw "Unexpected VB-CABLE setup for installed version '$Before'. Ran '$commands' with result '$result'."
  }
}

$fresh = 'C:\Test only\VBCABLE_Setup_x64.exe -i -h'
$upgrade = [Environment]::SystemDirectory + '\pnputil.exe /add-driver "C:\Test only\vbMmeCable64_win10.inf" /install'
Test-DriverSetup -ExpectedCommand $fresh -ExpectedResult 3010
Test-DriverSetup -ExitCode 5 -ExpectedCommand $fresh -ExpectedResult "*failed*5*"
Test-DriverSetup -Before "3.5.2.0"
Test-DriverSetup -Before "3.10.0.0"
Test-DriverSetup -Before "3.3.1.7" -After "3.5.2.0" -ExpectedCommand $upgrade
Test-DriverSetup -Before "3.3.1.7" -ExitCode 3010 -ExpectedCommand $upgrade -ExpectedResult 3010
Test-DriverSetup -Before "3.3.1.7" -ExitCode 259 -ExpectedCommand $upgrade -ExpectedResult "*259*"
Test-DriverSetup -Before "3.3.1.7" -After "3.3.1.7" -ExpectedCommand $upgrade -ExpectedResult "*did not activate*"
Write-Output "VB-CABLE setup handled missing, current, newer, outdated, pending-reboot and failed drivers."
