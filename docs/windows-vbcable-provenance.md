# Updating the bundled VB-CABLE driver

The Windows audio helper can run VB-CABLE setup with administrator privileges. Review every driver update before changing the [pinned manifest](../build/vbcable-provenance.json).

The manifest records `VBCABLE_Driver_Pack46.zip` (November 2026, driver 3.5.2.0). VB-Audio's release materials for this package gave the version without a checksum. Verify any new checksum independently of the download endpoint.

## Review procedure

1. Start from the [official VB-CABLE product page](https://vb-audio.com/Cable/). Follow its current download link instead of guessing a package URL. Record the package label, release date, version, final HTTPS URL, and review date.
2. Download the candidate into a fresh quarantine directory on a Windows review machine. Do not execute either setup program. Compare the archive SHA-256 through at least one independent source or network path and scan the candidate using the project's normal malware-review service.
3. Extract the candidate only after recording its archive digest. Reject unexpected paths, directories, or file inventory changes until they are explained.
4. Record the SHA-256 of `VBCABLE_Setup_x64.exe`. Verify all Authenticode signatures and the timestamp.

   ```powershell
   Get-FileHash .\VBCABLE_Setup_x64.exe -Algorithm SHA256
   Get-AuthenticodeSignature -LiteralPath .\VBCABLE_Setup_x64.exe | Format-List *
   signtool verify /pa /all /v /tw .\VBCABLE_Setup_x64.exe
   ```

   The signature must be valid and timestamped. The approved legal identity is currently `BUREL VINCENT Entrepreneur individuel`, business identifier `423 734 177`. [VB-Audio's legal page](https://vb-audio.com/Services/PrivacyPolicy.htm) identifies Vincent Burel and the matching business registration. `VB-AUDIO Software` in the file's version metadata is not a signing identity. A signer, business identifier, issuer, timestamp, or algorithm change requires manual review. Microsoft documents the structured [`Get-AuthenticodeSignature`](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/get-authenticodesignature) result and why a [trusted timestamp preserves verification after certificate expiry](https://learn.microsoft.com/en-us/windows/win32/seccrypto/time-stamping-authenticode-signatures).
5. Verify the Windows 10/11 x64 driver catalog and its membership before approving the new package.

   ```powershell
   signtool verify /kp /all /v /tw .\vbaudio_cable64_win10.cat
   signtool verify /kp /c .\vbaudio_cable64_win10.cat .\vbMmeCable64_win10.inf
   signtool verify /kp /c .\vbaudio_cable64_win10.cat .\vbaudio_cable64_win10.sys
   ```

6. Update `build/vbcable-provenance.json`. Record the SHA-256 of every extracted file. Packaging and runtime checks require that exact inventory and reject extra files, directories, and reparse points. Update the approved manifest digest in `build/verify-vbcable.ps1`. Keep the signer name and business identifier pinned in the verifier rather than loading them from the adjacent manifest.
7. On Windows, run `node scripts/fetch-vbcable.mjs`, `node scripts/verify-vbcable.mjs`, the test suite, and an unpublished NSIS build. After the build, run `node scripts/test-vbcable-staging.mjs` from an elevated shell and `.\scripts\test-vbcable-runtime-verifier.ps1 -PayloadDirectory .\build\vbcable`. These checks exercise the real NSIS staging permissions, verification and simulated driver operations without installing a driver.
8. Test actual driver installation only in a disposable Windows VM. Start from clean and older-driver snapshots. Check interactive setup, a custom path, silent updates on restart and quit, repeat installs, newer drivers, failures, and reboots. Test switching modes, explicit removal, and automatic cleanup separately. Confirm the active device version and pass audio from CABLE Input to CABLE Output after restarting Windows.

Do not commit the driver archive or extracted binaries. `build/vbcable/` remains ignored and is rebuilt from a fresh download every time. The fetch script deletes any existing directory without reading it. Confirm that the project's VB-Audio redistribution permission still covers the new release before publishing it.

## How Windows setup handles the driver

**Stable 0.1.26** checks VB-CABLE during setup and automatic updates. It installs missing drivers, upgrades older ones in place, and keeps current or newer versions. A driver failure leaves SoundDeck installed. Run setup again to retry.

**0.1.27-beta.7** bundles the driver for optional installation from **Settings → Microphone mode**. NSIS locks both staging directories while `install-audio.ps1` copies verified files into the protected audio package. Before a driver operation, `Invoke-Cable` in `audio-config.ps1` runs `verify-vbcable.ps1` and then loads `install-vbcable.ps1`.

The helper checks the [active Plug and Play driver version](https://learn.microsoft.com/en-us/windows-hardware/drivers/install/devpkey-device-driverversion) for `VBAudioVACWDM`. The control panel and driver file may have different version numbers.

| Device state | What happens when you select VB-CABLE in the beta |
| --- | --- |
| Missing | The vendor helper creates the base cable with `-i -h`. Restart Windows even if setup succeeds. |
| Installed by another app or a pre-Direct installer | SoundDeck checks the endpoints and leaves the driver in place. Matching versions alone never establish ownership. |
| Current or newer | SoundDeck checks the endpoints and keeps the driver. |
| Older, with a matching SoundDeck ownership record | For a recognized driver, [PnPUtil](https://learn.microsoft.com/en-us/windows-hardware/drivers/devtest/pnputil-command-syntax) installs the reviewed `vbMmeCable64_win10.inf` in place. Windows ranks the driver. SoundDeck checks the active driver after success and never forces a downgrade. |

[Exit code 3010](https://learn.microsoft.com/en-us/windows-hardware/drivers/devtest/pnputil-return-values) means Windows needs a restart. After restarting, check **Device Manager → Sound, video and game controllers → VB-Audio Virtual Cable → Properties → Driver**. An in-place update leaves the existing control panel installed.

Automatic cleanup requires a matching ownership record. **Uninstall VB-CABLE** can also remove a recognized external base cable for all Windows users. Both operations require a reviewed driver version and INF hash.

## Installer integrity

The checks above cover the driver files through execution. A modified installer could replace the verifier itself. Windows signing depends on the build configuration. An unsigned installer leaves this risk unresolved.
