!include "LogicLib.nsh"
!include "WordFunc.nsh"
!include "x64.nsh"

!define SOUNDDECK_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define SOUNDDECK_PROFILE_LIST_KEY "SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList"
!define SOUNDDECK_DIRECTORY_LOCK_ACCESS 0x000C0080
!define SOUNDDECK_DIRECTORY_OPEN_FLAGS 0x02200000
!define SOUNDDECK_PROTECTED_SECURITY_INFORMATION 0x80000007
; PnP records each installed device's INF DriverVer under the MEDIA class key.
!define SOUNDDECK_MEDIA_CLASS_KEY "SYSTEM\CurrentControlSet\Control\Class\{4d36e96c-e325-11ce-bfc1-08002be10318}"
!define SOUNDDECK_VBCABLE_HARDWARE_ID "VBAudioVACWDM"
; Must match driverVersion in build/vbcable-provenance.json (enforced by tests).
!define SOUNDDECK_VBCABLE_DRIVER_VERSION "3.5.2.0"

!macro DeleteSoundDeckStartupValues ROOT_KEY RUN_KEY
  DeleteRegValue ${ROOT_KEY} "${RUN_KEY}" "SoundDeck Studio"
  ; Clean up possible names used by earlier builds before the startup item
  ; name was made explicit in app.setLoginItemSettings().
  DeleteRegValue ${ROOT_KEY} "${RUN_KEY}" "com.sounddeck.studio"
  DeleteRegValue ${ROOT_KEY} "${RUN_KEY}" "sounddeck-studio"
!macroend

; customInstall runs after electron-builder has copied and registered the app.
; A missing driver is retried on every setup run, so preserve the application
; instead of invoking its path-based recursive uninstaller from elevated setup.
!macro AbortSoundDeckInstall
  ${If} $7 != -1
    System::Call 'kernel32::CloseHandle(p r7)'
    StrCpy $7 -1
  ${EndIf}
  ${If} $6 != -1
    System::Call 'kernel32::CloseHandle(p r6)'
    StrCpy $6 -1
  ${EndIf}
  ${If} $2 != 0
    System::Call 'kernel32::LocalFree(p r2)'
    StrCpy $2 0
  ${EndIf}
  ; A failed update leaves the existing driver working, so finish normally
  ; instead of failing the application install or update.
  ${If} $R8 == "upgrade"
    DetailPrint "The installed VB-CABLE driver ($R7) was left unchanged. Run setup again to retry the driver update."
    Goto soundDeckVbCableDone
  ${EndIf}
  ${EnableX64FSRedirection}
  DetailPrint "SoundDeck Studio remains installed. Run setup again to retry the missing driver."
  SetErrorLevel 2
  Abort
!macroend

; Expand the install log by default so users can watch what is happening,
; and recolor it to match the app theme (lime text on charcoal).
!macro customHeader
  ShowInstDetails show
  ShowUninstDetails show
  !ifdef MUI_INSTFILESPAGE_COLORS
    !undef MUI_INSTFILESPAGE_COLORS
  !endif
  !define MUI_INSTFILESPAGE_COLORS "C6F12E 0A0B0D"
!macroend

; Install the reviewed VB-Audio Virtual Cable driver whenever it is missing or
; older than the bundled version.
; electron-builder embeds the verified payload directly into NSIS. It is
; extracted to NSIS's restricted private directory, reverified there, and
; never copied to the user-selected application tree or portable build.
; VBCABLE_Setup_x64.exe flags: -i = install, -h = hidden (no app UI).
!macro customInstall
  SetDetailsPrint both
  DetailPrint "Checking bundled driver prerequisites..."
  ${DisableX64FSRedirection}
  ; $R8: install (driver missing), upgrade (older than bundled), or skip.
  ; $R7: oldest installed VB-CABLE driver version, or empty when unknown.
  StrCpy $R8 "install"
  StrCpy $R7 ""
  ; The driver service key exists whenever VB-Cable is installed, even when the
  ; .sys file lives only in the DriverStore rather than System32\drivers.
  ClearErrors
  ReadRegStr $0 HKLM "SYSTEM\CurrentControlSet\Services\VBAudioVACMME" "ImagePath"
  ${IfNot} ${Errors}
  ${OrIf} ${FileExists} "$SYSDIR\drivers\vbaudio_cable64_win10.sys"
  ${OrIf} ${FileExists} "$SYSDIR\drivers\vbaudio_cable64_win7.sys"
    StrCpy $R8 "skip"
    ; Compare the INF DriverVer that PnP recorded, not the .sys file version:
    ; the 3.3.1.7 driver file reports 10.0.10011.16384, which would look newer.
    StrCpy $0 0
    ${Do}
      ClearErrors
      EnumRegKey $1 HKLM "${SOUNDDECK_MEDIA_CLASS_KEY}" $0
      ${If} ${Errors}
      ${OrIf} $1 == ""
        ${Break}
      ${EndIf}
      ClearErrors
      ReadRegStr $2 HKLM "${SOUNDDECK_MEDIA_CLASS_KEY}\$1" "MatchingDeviceId"
      ${If} $2 == "${SOUNDDECK_VBCABLE_HARDWARE_ID}"
        ReadRegStr $3 HKLM "${SOUNDDECK_MEDIA_CLASS_KEY}\$1" "DriverVersion"
        ${If} $3 != ""
          ${If} $R7 == ""
            StrCpy $R7 $3
          ${Else}
            ${VersionCompare} $3 $R7 $4
            ${If} $4 == 2
              StrCpy $R7 $3
            ${EndIf}
          ${EndIf}
        ${EndIf}
      ${EndIf}
      IntOp $0 $0 + 1
    ${Loop}
    ${If} $R7 != ""
      ${VersionCompare} $R7 "${SOUNDDECK_VBCABLE_DRIVER_VERSION}" $4
      ${If} $4 == 2
        StrCpy $R8 "upgrade"
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ${If} $R8 == "skip"
    ; Same or newer (including a user-installed newer pack), or a version that
    ; could not be read: leave the user's driver alone.
    ${If} $R7 == ""
      DetailPrint "VB-Audio Virtual Cable already installed (version unknown), skipping."
    ${Else}
      DetailPrint "VB-Audio Virtual Cable $R7 already installed, skipping."
    ${EndIf}
  ${Else}
      ${If} $R8 == "upgrade"
        DetailPrint "Updating VB-Audio Virtual Cable $R7 to ${SOUNDDECK_VBCABLE_DRIVER_VERSION}."
      ${EndIf}
      StrCpy $2 0
      StrCpy $6 -1
      StrCpy $7 -1
      DetailPrint "Preparing the reviewed VB-CABLE driver package..."
      InitPluginsDir

      ; Lock and validate NSIS's private directory before changing its security.
      ; Share-read only makes this fail if another process already holds a
      ; write/delete handle. OPEN_REPARSE_POINT lets us reject redirected paths.
      System::Call 'kernel32::CreateFileW(w "$PLUGINSDIR", i ${SOUNDDECK_DIRECTORY_LOCK_ACCESS}, i 1, p 0, i 3, i ${SOUNDDECK_DIRECTORY_OPEN_FLAGS}, p 0) p.r6 ?e'
      Pop $5
      ${If} $6 == -1
        DetailPrint "Could not lock the NSIS private directory (Windows error $5)."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}
      System::Alloc 52
      Pop $8
      System::Call 'kernel32::GetFileInformationByHandle(p r6, p r8) i.r0 ?e'
      Pop $5
      ${If} $0 == 0
        System::Free $8
        DetailPrint "Could not validate the NSIS private directory (Windows error $5)."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}
      System::Call '*$8(i.r9)'
      System::Free $8
      IntOp $0 $9 & 0x10
      IntOp $1 $9 & 0x400
      ${If} $0 == 0
      ${OrIf} $1 != 0
        DetailPrint "The NSIS private path is not a real directory."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}

      ; Create the private root atomically with its final protected DACL. This
      ; rejects a path won by another process instead of adopting its explicit
      ; ACEs. SY = SYSTEM, BA = built-in Administrators, D:P = protected DACL.
      System::Call 'advapi32::ConvertStringSecurityDescriptorToSecurityDescriptorW(w "O:BAG:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", i 1, *p .r2, p 0) i.r0 ?e'
      Pop $1
      ${If} $0 == 0
        DetailPrint "Could not build protected VB-CABLE staging permissions (Windows error $1)."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}

      ; Replace the NSIS parent owner, group, and entire DACL through the held
      ; handle. The protected flag prevents user-temp inheritance.
      System::Call 'advapi32::GetSecurityDescriptorOwner(p r2, *p .R0, *i .R1) i.r0'
      ${If} $0 == 0
        DetailPrint "Could not read the protected VB-CABLE staging owner."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}
      System::Call 'advapi32::GetSecurityDescriptorGroup(p r2, *p .R2, *i .R3) i.r0'
      ${If} $0 == 0
        DetailPrint "Could not read the protected VB-CABLE staging group."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}
      System::Call 'advapi32::GetSecurityDescriptorDacl(p r2, *i .R4, *p .R5, *i .R6) i.r0'
      ${If} $0 == 0
      ${OrIf} $R4 == 0
        DetailPrint "Could not read the protected VB-CABLE staging DACL."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}
      System::Call 'advapi32::SetSecurityInfo(p r6, i 1, i ${SOUNDDECK_PROTECTED_SECURITY_INFORMATION}, p R0, p R2, p R5, p 0) i.r0'
      ${If} $0 != 0
        DetailPrint "Could not protect the NSIS private directory (Windows error $0)."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}

      ; Replace the initial lock with a no-delete-share handle that still lets
      ; the elevated installer create children. Keep it through driver exit.
      System::Call 'kernel32::CreateFileW(w "$PLUGINSDIR", i 0, i 3, p 0, i 3, i ${SOUNDDECK_DIRECTORY_OPEN_FLAGS}, p 0) p.r7 ?e'
      Pop $5
      ${If} $7 == -1
        DetailPrint "Could not retain the protected NSIS private directory (Windows error $5)."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}
      System::Call 'kernel32::CloseHandle(p r6)'
      StrCpy $6 $7
      StrCpy $7 -1

      ; electron-builder's NSIS executable is 32-bit, so SECURITY_ATTRIBUTES is
      ; 12 bytes: DWORD, pointer, BOOL.
      System::Call '*(i 12, p r2, i 0) p.r3'
      System::Call 'kernel32::CreateDirectoryW(w "$PLUGINSDIR\vbcable", p r3) i.r4 ?e'
      Pop $5
      System::Free $3
      System::Call 'kernel32::LocalFree(p r2)'
      StrCpy $2 0
      ${If} $4 == 0
        DetailPrint "Could not create a fresh protected VB-CABLE staging directory (Windows error $5). A pre-existing directory is rejected."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}

      ; Hold the newly created root without delete sharing as a second guard
      ; against rename or replacement until the setup process has exited.
      System::Call 'kernel32::CreateFileW(w "$PLUGINSDIR\vbcable", i 0, i 3, p 0, i 3, i ${SOUNDDECK_DIRECTORY_OPEN_FLAGS}, p 0) p.r7 ?e'
      Pop $5
      ${If} $7 == -1
        DetailPrint "Could not retain the protected VB-CABLE staging directory (Windows error $5)."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}
      System::Alloc 52
      Pop $8
      System::Call 'kernel32::GetFileInformationByHandle(p r7, p r8) i.r0 ?e'
      Pop $5
      ${If} $0 == 0
        System::Free $8
        DetailPrint "Could not validate the protected VB-CABLE staging directory (Windows error $5)."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}
      System::Call '*$8(i.r9)'
      System::Free $8
      IntOp $0 $9 & 0x10
      IntOp $1 $9 & 0x400
      ${If} $0 == 0
      ${OrIf} $1 != 0
        DetailPrint "The protected VB-CABLE staging path is not a real directory."
        !insertmacro AbortSoundDeckInstall
      ${EndIf}

      nsExec::ExecToStack '"$SYSDIR\icacls.exe" "$PLUGINSDIR\vbcable" /setintegritylevel "(OI)(CI)H"'
      Pop $0
      Pop $1
      ${If} $0 != 0
        DetailPrint "Could not set high-integrity VB-CABLE staging permissions: $1"
        !insertmacro AbortSoundDeckInstall
      ${EndIf}

      ; Keep vendor files alone in payload so the verifier can require an exact
      ; inventory. PROVENANCE.json is build audit metadata, not vendor content.
      SetOutPath "$PLUGINSDIR\vbcable\payload"
      File /r /x "PROVENANCE.json" "${BUILD_RESOURCES_DIR}\vbcable\*"
      SetOutPath "$PLUGINSDIR\vbcable"
      File /oname=verify-vbcable.ps1 "${BUILD_RESOURCES_DIR}\verify-vbcable.ps1"
      File /oname=vbcable-provenance.json "${BUILD_RESOURCES_DIR}\vbcable-provenance.json"

      DetailPrint "Reverifying VB-CABLE immediately before elevated execution..."
      nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\vbcable\verify-vbcable.ps1" -FilePath "$PLUGINSDIR\vbcable\payload\VBCABLE_Setup_x64.exe" -ManifestPath "$PLUGINSDIR\vbcable\vbcable-provenance.json"'
      Pop $0
      Pop $1
      ${If} $0 != 0
        DetailPrint "VB-CABLE verification failed (exit code $0): $1"
        ${If} $R8 != "upgrade"
          MessageBox MB_ICONSTOP|MB_OK "SoundDeck Studio was installed, but the bundled audio driver was not run because its integrity or publisher could not be verified. Run setup again to retry." /SD IDOK
        ${EndIf}
        !insertmacro AbortSoundDeckInstall
      ${EndIf}

      DetailPrint "Running the verified VB-CABLE setup in hidden install mode."
      ClearErrors
      ExecWait '"$PLUGINSDIR\vbcable\payload\VBCABLE_Setup_x64.exe" -i -h' $0
      ${If} ${Errors}
        StrCpy $1 1
      ${Else}
        StrCpy $1 0
      ${EndIf}
      ; The helper has exited, so replacement can no longer change what ran.
      System::Call 'kernel32::CloseHandle(p r7)'
      StrCpy $7 -1
      System::Call 'kernel32::CloseHandle(p r6)'
      StrCpy $6 -1
      ${If} $1 == 1
        DetailPrint "VB-CABLE setup could not be started."
        ${If} $R8 != "upgrade"
          MessageBox MB_ICONSTOP|MB_OK "SoundDeck Studio was installed, but the verified VB-CABLE driver setup could not be started. Run setup again to retry." /SD IDOK
        ${EndIf}
        !insertmacro AbortSoundDeckInstall
      ${ElseIf} $0 != 0
      ${AndIf} $0 != 3010
        DetailPrint "VB-CABLE setup failed with exit code $0."
        ${If} $R8 != "upgrade"
          MessageBox MB_ICONSTOP|MB_OK "SoundDeck Studio was installed, but the verified VB-CABLE driver setup failed with exit code $0. Run setup again to retry." /SD IDOK
        ${EndIf}
        !insertmacro AbortSoundDeckInstall
      ${Else}
        ; The driver loads at boot, so a restart is needed even when the helper
        ; exits 0. Report the standard soft-reboot code to silent callers.
        DetailPrint "VB-CABLE setup finished successfully and requires a restart."
        SetRebootFlag true
        SetErrorLevel 3010
      ${EndIf}
  ${EndIf}
  soundDeckVbCableDone:
  ${EnableX64FSRedirection}
  DetailPrint "Installer tasks finished."
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    !insertmacro DeleteSoundDeckStartupValues HKCU "${SOUNDDECK_RUN_KEY}"

    StrCpy $0 0
    ${Do}
      ClearErrors
      EnumRegKey $1 HKU "" $0
      ${If} ${Errors}
        ${Break}
      ${EndIf}
      ${If} $1 == ""
        ${Break}
      ${EndIf}
      !insertmacro DeleteSoundDeckStartupValues HKU "$1\${SOUNDDECK_RUN_KEY}"
      IntOp $0 $0 + 1
    ${Loop}

    StrCpy $0 0
    ${Do}
      ClearErrors
      EnumRegKey $1 HKLM "${SOUNDDECK_PROFILE_LIST_KEY}" $0
      ${If} ${Errors}
        ${Break}
      ${EndIf}
      ${If} $1 == ""
        ${Break}
      ${EndIf}

      ClearErrors
      EnumRegKey $3 HKU "$1" 0
      ${If} ${Errors}
        ReadRegStr $2 HKLM "${SOUNDDECK_PROFILE_LIST_KEY}\$1" "ProfileImagePath"
        ExpandEnvStrings $2 "$2"
        ${If} ${FileExists} "$2\NTUSER.DAT"
          StrCpy $3 "SoundDeckUninstall$0"
          ExecWait 'reg.exe unload "HKU\$3"' $4
          ExecWait 'reg.exe load "HKU\$3" "$2\NTUSER.DAT"' $4
          ${If} $4 == 0
            !insertmacro DeleteSoundDeckStartupValues HKU "$3\${SOUNDDECK_RUN_KEY}"
            ExecWait 'reg.exe unload "HKU\$3"' $4
          ${EndIf}
        ${EndIf}
      ${EndIf}
      IntOp $0 $0 + 1
    ${Loop}
  ${EndIf}
!macroend
