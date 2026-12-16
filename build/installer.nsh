!include "LogicLib.nsh"

!define SOUNDDECK_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define SOUNDDECK_PROFILE_LIST_KEY "SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList"
; SetSecurityInfo needs READ_CONTROL as well as WRITE_DAC and WRITE_OWNER
; to propagate the protected DACL to existing children of the directory.
; FILE_READ_ATTRIBUTES lets us check the locked directory for reparse points.
!define SOUNDDECK_DIRECTORY_LOCK_ACCESS 0x000E0080
!define SOUNDDECK_DIRECTORY_OPEN_FLAGS 0x02200000
!define SOUNDDECK_PROTECTED_SECURITY_INFORMATION 0x80000007

!macro DeleteSoundDeckStartupValues ROOT_KEY RUN_KEY
  DeleteRegValue ${ROOT_KEY} "${RUN_KEY}" "SoundDeck Studio"
  ; Clean up possible names used by earlier builds before the startup item
  ; name was made explicit in app.setLoginItemSettings().
  DeleteRegValue ${ROOT_KEY} "${RUN_KEY}" "com.sounddeck.studio"
  DeleteRegValue ${ROOT_KEY} "${RUN_KEY}" "sounddeck-studio"
!macroend

!macro CloseVbCableStaging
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
!macroend

; customInstall runs after electron-builder has copied and registered the app.
; Preserve it and retry driver setup the next time the installer runs.
!macro AbortSoundDeckInstall
  !insertmacro CloseVbCableStaging
  DetailPrint "SoundDeck Studio remains installed. Run setup again to retry the audio driver."
  SetErrorLevel 2
  ; Do not prevent electron-builder from honoring --force-run after a silent
  ; app update. Skip all remaining driver operations even on that path.
  ${If} ${Silent}
    Goto sounddeck_driver_done
  ${EndIf}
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

; Keep the verified payload in NSIS-private storage, out of the user-selected
; application directory and the portable build. Hold both directory locks until
; the last elevated driver operation has completed.
!macro PrepareVbCable InstallOption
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

  nsExec::ExecToStack '"$WINDIR\Sysnative\icacls.exe" "$PLUGINSDIR\vbcable" /setintegritylevel "(OI)(CI)H"'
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
  File /oname=install-vbcable.ps1 "${BUILD_RESOURCES_DIR}\install-vbcable.ps1"

  ; NSIS is 32-bit. Use native Windows PowerShell for PnpDevice and PnPUtil.
  DetailPrint "Verifying VB-CABLE and checking the installed driver..."
  nsExec::ExecToLog '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\vbcable\verify-vbcable.ps1" -FilePath "$PLUGINSDIR\vbcable\payload\VBCABLE_Setup_x64.exe" -ManifestPath "$PLUGINSDIR\vbcable\vbcable-provenance.json" ${InstallOption}'
  Pop $0
  ${If} $0 != 0
  ${AndIf} $0 != 3010
    DetailPrint "VB-CABLE verification or setup failed (exit code $0)."
    MessageBox MB_ICONSTOP|MB_OK "SoundDeck Studio was installed, but VB-CABLE setup could not finish. Check the installation details and run setup again to retry." /SD IDOK
    !insertmacro AbortSoundDeckInstall
  ${EndIf}
  !insertmacro CloseVbCableStaging
  ${If} $0 == 3010
    DetailPrint "Restart Windows to finish VB-CABLE setup."
    SetRebootFlag true
    SetErrorLevel 3010
  ${EndIf}
  sounddeck_driver_done:
!macroend

; Both interactive installs and silent app updates use this same path.
!macro customInstall
  SetDetailsPrint both
  !insertmacro PrepareVbCable "-Install"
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
