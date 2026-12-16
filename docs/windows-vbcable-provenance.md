# Updating the bundled VB-CABLE driver

SoundDeck Studio's per-machine Windows installer can run the bundled VB-CABLE setup with administrator privileges. Treat every driver-pack update as a supply-chain change.

The reviewed input is recorded in `build/vbcable-provenance.json`. The current package is `VBCABLE_Driver_Pack46.zip`, released in November 2026, with driver version 3.5.2.0. VB-Audio's public release materials identify the package and version but do not publish a checksum, so a new checksum must not be accepted from the download endpoint alone.

## Review procedure

1. Start from the [official VB-CABLE product page](https://vb-audio.com/Cable/). Follow its current download link instead of guessing a package URL. Record the package label, release date, version, final HTTPS URL, and review date.
2. Download the candidate into a fresh quarantine directory on a Windows review machine. Do not execute either setup program. Compare the archive SHA-256 through at least one independent source or network path and scan the candidate using the project's normal malware-review service.
3. Extract the candidate only after recording its archive digest. Reject unexpected paths, directories, or file inventory changes until they are explained.
4. Record the SHA-256 of `VBCABLE_Setup_x64.exe`. Verify all Authenticode signatures and the timestamp:

   ```powershell
   Get-FileHash .\VBCABLE_Setup_x64.exe -Algorithm SHA256
   Get-AuthenticodeSignature -LiteralPath .\VBCABLE_Setup_x64.exe | Format-List *
   signtool verify /pa /all /v /tw .\VBCABLE_Setup_x64.exe
   ```

   The signature must be valid and timestamped. The approved legal identity is currently `BUREL VINCENT Entrepreneur individuel`, business identifier `423 734 177`; [VB-Audio's legal page](https://vb-audio.com/Services/PrivacyPolicy.htm) identifies Vincent Burel and the matching business registration. `VB-AUDIO Software` in the file's version metadata is not a signing identity. A signer, business identifier, issuer, timestamp, or algorithm change requires manual review. Microsoft documents the structured [`Get-AuthenticodeSignature`](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/get-authenticodesignature) result and why a [trusted timestamp preserves verification after certificate expiry](https://learn.microsoft.com/en-us/windows/win32/seccrypto/time-stamping-authenticode-signatures).
5. Verify the Windows 10/11 x64 driver catalog and its membership before approving the new package:

   ```powershell
   signtool verify /kp /all /v /tw .\vbaudio_cable64_win10.cat
   signtool verify /kp /c .\vbaudio_cable64_win10.cat .\vbMmeCable64_win10.inf
   signtool verify /kp /c .\vbaudio_cable64_win10.cat .\vbaudio_cable64_win10.sys
   ```

6. Update `build/vbcable-provenance.json`. Record the SHA-256 of every extracted file; package-time and installer-time re-verification require that exact inventory and reject extra files, directories, and reparse points before the setup helper runs. Update the approved manifest digest in `build/verify-vbcable.ps1`. Keep the signer name and business identifier pinned in the verifier rather than loading them from the adjacent manifest.
7. On Windows, run `node scripts/fetch-vbcable.mjs`, `node scripts/verify-vbcable.mjs`, the test suite, and an unpublished NSIS build. After the build, run `node scripts/test-vbcable-staging.mjs` from an elevated shell and `.\scripts\test-vbcable-runtime-verifier.ps1 -PayloadDirectory .\build\vbcable`. These checks exercise the real NSIS staging permissions, verification and simulated driver operations without installing a driver.
8. Test actual driver installation only in a disposable Windows VM. Start from clean and older-driver snapshots. Check interactive setup, a custom path, silent updates on restart and quit, a repeat install, a newer installed driver, failures and reboot. Confirm the active device version and pass audio from CABLE Input to CABLE Output after restarting Windows.

Do not commit the driver archive or extracted binaries. `build/vbcable/` remains ignored and is rebuilt from a fresh download every time; a pre-existing directory is deleted without being read. Confirm that the project's VB-Audio redistribution permission still covers the new release before publishing it.

## How Windows setup chooses a driver

The per-machine installer uses the same protected NSIS directory for fresh installs and automatic updates. It holds both directory locks through driver setup. Only the installer passes `-Install` to the verifier. After verification, `install-vbcable.ps1` compares the reviewed version with [the active Plug and Play driver version](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/devpkey-device-driverversion) for hardware ID `VBAudioVACWDM`. The control panel and the driver file can have their own version numbers.

- If the base cable is absent, the vendor helper creates it with `-i -h`. Setup requests a restart even if the helper exits successfully.
- For an older cable, [PnPUtil](https://learn.microsoft.com/en-us/windows-hardware/drivers/devtest/pnputil-command-syntax) installs the single reviewed `vbMmeCable64_win10.inf` in place. Windows ranks the driver. Setup never removes the device or forces a downgrade. It checks the active version again on success and passes through [exit code 3010](https://learn.microsoft.com/en-us/windows-hardware/drivers/devtest/pnputil-return-values) when Windows requires a restart, for example if a recording app has the cable open.
- Current and newer drivers stay in place. If detection, verification or installation fails, SoundDeck remains installed and a later setup run can retry.

Interactive setup offers a restart when needed. Silent updates return the same code without restarting Windows. To confirm an upgrade after restarting, check **Device Manager → Sound, video and game controllers → VB-Audio Virtual Cable → Properties → Driver**. The in-place update leaves the existing VB-Audio control panel installed.

## Residual risk

This chain protects the build inputs, not the delivered installer. Published SoundDeck Studio installers are currently unsigned, so a setup executable tampered with after release bypasses every check described here. The installer-time protections only defend the window between extraction and driver execution on the target machine. Signing the installer is the remaining gap.
