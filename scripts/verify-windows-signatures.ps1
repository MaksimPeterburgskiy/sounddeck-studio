# The first file is the packaged application. Every first-party component
# shipped by this build must be signed by that same publisher certificate.
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1" -Force
$targets = $env:SOUNDDECK_SIGNED_FILES | ConvertFrom-Json
if (!$targets) { throw 'Missing Windows signature verification inputs.' }
if (!$env:SOUNDDECK_UPDATE_PUBLISHER) { throw 'Missing updater publisher.' }
$thumbprint = $env:SOUNDDECK_WINDOWS_CERT_SHA1
foreach ($file in $targets) {
  $signature = Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $file
  if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or !$signature.SignerCertificate) {
    throw "Expected a trusted Authenticode signature with a timestamp on $file. Status $($signature.Status)."
  }
  if (!$thumbprint) { $thumbprint = $signature.SignerCertificate.Thumbprint }
  if ($signature.SignerCertificate.Thumbprint -ne $thumbprint) {
    throw "Mismatched SoundDeck publisher certificate on $file."
  }
  $publisher = $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
  if ($publisher -cne $env:SOUNDDECK_UPDATE_PUBLISHER) { throw "Mismatched updater publisher on $file." }
}
