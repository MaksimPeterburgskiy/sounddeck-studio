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
. (Join-Path $repoRoot 'build\audio-config.ps1')
$package = $testRoot

function Expect-Rejection([scriptblock]$Check, [string]$Pattern) {
  try { & $Check }
  catch { if ($_.Exception.Message -like $Pattern) { return }; throw }
  throw "Expected rejection matching $Pattern"
}

function Test-Verification {
  param(
    [Parameter(Mandatory = $true)]
    [string] $Scenario,

    [string] $Operation = 'Install',
    [switch] $ShouldInstall
  )

  try {
    Invoke-Cable $Operation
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
  # during setup, removal or unattended cleanup.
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
  Test-Verification -Scenario "explicit removal" -Operation Remove -ShouldInstall
  Test-Verification -Scenario "automatic cleanup" -Operation Cleanup -ShouldInstall
  Expect-Rejection {
    & $testVerifier -FilePath (Join-Path $testPayload "readme.txt") -ManifestPath $testManifest
  } '*does not match*'

  # Use the unchanged, already verified vendor signature as a read-only
  # fixture for the release verifier. Never create a signing identity here.
  $signatureVerifier = Join-Path $repoRoot "scripts\verify-windows-signatures.ps1"
  $savedFiles = $env:SOUNDDECK_SIGNED_FILES
  $savedThumbprint = $env:SOUNDDECK_WINDOWS_CERT_SHA1
  $savedPublisher = $env:SOUNDDECK_UPDATE_PUBLISHER
  try {
    $env:SOUNDDECK_SIGNED_FILES = ConvertTo-Json -InputObject @((Join-Path $testPayload "VBCABLE_Setup_x64.exe"))
    $env:SOUNDDECK_WINDOWS_CERT_SHA1 = $null
    $env:SOUNDDECK_UPDATE_PUBLISHER = (Get-Content -LiteralPath $testManifest -Raw | ConvertFrom-Json).setup.authenticodeSimpleName
    & $signatureVerifier
    $env:SOUNDDECK_UPDATE_PUBLISHER = 'Unexpected publisher'
    Expect-Rejection { & $signatureVerifier } 'Mismatched updater*'
    $env:SOUNDDECK_WINDOWS_CERT_SHA1 = '0' * 40
    Expect-Rejection { & $signatureVerifier } 'Mismatched SoundDeck*'
    $env:SOUNDDECK_SIGNED_FILES = ConvertTo-Json -InputObject @($testVerifier)
    Expect-Rejection { & $signatureVerifier } 'Expected a trusted*'
  } finally {
    $env:SOUNDDECK_SIGNED_FILES = $savedFiles
    $env:SOUNDDECK_WINDOWS_CERT_SHA1 = $savedThumbprint
    $env:SOUNDDECK_UPDATE_PUBLISHER = $savedPublisher
  }

  $tamperedManifest = Get-Content -LiteralPath $testManifest -Raw | ConvertFrom-Json
  $tamperedManifest.setup.authenticodeSimpleName = "Unapproved Publisher"
  $tamperedManifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $testManifest -Encoding UTF8
  Test-Verification -Scenario "a tampered provenance manifest"

  Copy-Item -LiteralPath $sourceManifest -Destination $testManifest -Force
  Set-Content -LiteralPath (Join-Path $testPayload "unexpected.dll") -Value "unreviewed companion"
  Test-Verification -Scenario "an unlisted package companion" -Operation Remove

  Remove-Item -LiteralPath (Join-Path $testPayload "unexpected.dll") -Force
  Add-Content -LiteralPath (Join-Path $testPayload "readme.txt") -Value "tampered"
  Test-Verification -Scenario "a tampered package companion" -Operation Cleanup
} finally {
  $env:PSModulePath = $originalModulePath
  Remove-Item -LiteralPath $testRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output "VB-CABLE runtime verifier rejected target, module, manifest, inventory, and payload tampering."
