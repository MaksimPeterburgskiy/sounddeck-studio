!include "LogicLib.nsh"

!ifndef SOUNDDECK_AUDIO_DIR
  !define SOUNDDECK_AUDIO_DIR "${BUILD_RESOURCES_DIR}\..\tmp\windows-audio"
!endif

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

!macro CloseSoundDeckStaging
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
; Preserve it and retry audio setup the next time the installer runs.
!macro AbortSoundDeckInstall
  !insertmacro CloseSoundDeckStaging
  DetailPrint "SoundDeck Studio remains installed. Run setup again to retry audio setup."
  SetErrorLevel 2
  ; Do not prevent electron-builder from honoring --force-run after a silent
  ; app update. Skip all remaining setup operations even on that path.
  !ifndef BUILD_UNINSTALLER
    ${If} ${Silent}
      Goto sounddeck_audio_done
    ${EndIf}
  !endif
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
; the elevated audio operation has completed.
!macro SoundDeckAudio ACTION
  SetDetailsPrint both
  StrCpy $2 0
  StrCpy $6 -1
  StrCpy $7 -1
  DetailPrint "Preparing protected SoundDeck audio components..."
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
    DetailPrint "Could not build protected audio staging permissions (Windows error $1)."
    !insertmacro AbortSoundDeckInstall
  ${EndIf}

  ; Replace the NSIS parent owner, group, and entire DACL through the held
  ; handle. The protected flag prevents user-temp inheritance.
  System::Call 'advapi32::GetSecurityDescriptorOwner(p r2, *p .R0, *i .R1) i.r0'
  ${If} $0 == 0
    DetailPrint "Could not read the protected audio staging owner."
    !insertmacro AbortSoundDeckInstall
  ${EndIf}
  System::Call 'advapi32::GetSecurityDescriptorGroup(p r2, *p .R2, *i .R3) i.r0'
  ${If} $0 == 0
    DetailPrint "Could not read the protected audio staging group."
    !insertmacro AbortSoundDeckInstall
  ${EndIf}
  System::Call 'advapi32::GetSecurityDescriptorDacl(p r2, *i .R4, *p .R5, *i .R6) i.r0'
  ${If} $0 == 0
  ${OrIf} $R4 == 0
    DetailPrint "Could not read the protected audio staging DACL."
    !insertmacro AbortSoundDeckInstall
  ${EndIf}
  System::Call 'advapi32::SetSecurityInfo(p r6, i 1, i ${SOUNDDECK_PROTECTED_SECURITY_INFORMATION}, p R0, p R2, p R5, p 0) i.r0'
  ${If} $0 != 0
    DetailPrint "Could not protect the NSIS private directory (Windows error $0)."
    !insertmacro AbortSoundDeckInstall
  ${EndIf}

  ; Replace the initial lock with a no-delete-share handle that still lets
  ; the elevated installer create children. Keep it through setup exit.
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
  System::Call 'kernel32::CreateDirectoryW(w "$PLUGINSDIR\sounddeck-audio", p r3) i.r4 ?e'
  Pop $5
  System::Free $3
  System::Call 'kernel32::LocalFree(p r2)'
  StrCpy $2 0
  ${If} $4 == 0
    DetailPrint "Could not create a fresh protected audio staging directory (Windows error $5). A pre-existing directory is rejected."
    !insertmacro AbortSoundDeckInstall
  ${EndIf}

  ; Hold the newly created root without delete sharing as a second guard
  ; against rename or replacement until the setup process has exited.
  System::Call 'kernel32::CreateFileW(w "$PLUGINSDIR\sounddeck-audio", i 0, i 3, p 0, i 3, i ${SOUNDDECK_DIRECTORY_OPEN_FLAGS}, p 0) p.r7 ?e'
  Pop $5
  ${If} $7 == -1
    DetailPrint "Could not retain the protected audio staging directory (Windows error $5)."
    !insertmacro AbortSoundDeckInstall
  ${EndIf}
  System::Alloc 52
  Pop $8
  System::Call 'kernel32::GetFileInformationByHandle(p r7, p r8) i.r0 ?e'
  Pop $5
  ${If} $0 == 0
    System::Free $8
    DetailPrint "Could not validate the protected audio staging directory (Windows error $5)."
    !insertmacro AbortSoundDeckInstall
  ${EndIf}
  System::Call '*$8(i.r9)'
  System::Free $8
  IntOp $0 $9 & 0x10
  IntOp $1 $9 & 0x400
  ${If} $0 == 0
  ${OrIf} $1 != 0
    DetailPrint "The protected audio staging path is not a real directory."
    !insertmacro AbortSoundDeckInstall
  ${EndIf}

  nsExec::ExecToStack '"$WINDIR\Sysnative\icacls.exe" "$PLUGINSDIR\sounddeck-audio" /setintegritylevel "(OI)(CI)H"'
  Pop $0
  Pop $1
  ${If} $0 != 0
    DetailPrint "Could not set high-integrity audio staging permissions: $1"
    !insertmacro AbortSoundDeckInstall
  ${EndIf}

  ; Keep vendor files alone in payload so the verifier can require an exact
  ; inventory. PROVENANCE.json is build audit metadata, not vendor content.
  SetOutPath "$PLUGINSDIR\sounddeck-audio\payload"
  File /r /x "PROVENANCE.json" "${BUILD_RESOURCES_DIR}\vbcable\*"
  SetOutPath "$PLUGINSDIR\sounddeck-audio"
  !if "${ACTION}" == "Install"
    File "${SOUNDDECK_AUDIO_DIR}\*"
  !else
    ; Keep an independent recovery copy even if Program Files was damaged.
    File /x "setup.ps1" "${SOUNDDECK_AUDIO_DIR}\*.ps1"
    File "${SOUNDDECK_AUDIO_DIR}\vbcable-provenance.json"
  !endif

  ; The 32-bit NSIS process always launches native, profile-free PowerShell.
  nsExec::ExecToLog '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "$PLUGINSDIR\sounddeck-audio\install-audio.ps1" -Action ${ACTION}'
  Pop $0
  ; Only setup can write this private list. Each entry is a unique, renamed
  ; image so a reinstall before reboot cannot lose the active microphone DLL.
  ${If} ${FileExists} "$PLUGINSDIR\sounddeck-audio\retired.txt"
    FileOpen $8 "$PLUGINSDIR\sounddeck-audio\retired.txt" r
    ${Do}
      ClearErrors
      FileRead $8 $9
      ${If} ${Errors}
        ${Break}
      ${EndIf}
      StrCpy $9 $9 -2
      Delete /REBOOTOK "$PROGRAMFILES64\SoundDeck Studio Audio\$9"
    ${Loop}
    FileClose $8
    !if "${ACTION}" == "Uninstall"
      RMDir /REBOOTOK "$PROGRAMFILES64\SoundDeck Studio Audio"
    !endif
  ${EndIf}
  ${If} $0 != 0
  ${AndIf} $0 != 3010
    DetailPrint "SoundDeck audio setup failed (exit code $0)."
    MessageBox MB_ICONSTOP|MB_OK "SoundDeck audio setup could not finish. Check the installation details and run setup again to retry." /SD IDOK
    !insertmacro AbortSoundDeckInstall
  ${EndIf}
  !insertmacro CloseSoundDeckStaging
  ${If} $0 == 3010
    DetailPrint "Restart Windows to finish audio setup."
    SetRebootFlag true
    SetErrorLevel 3010
  ${EndIf}
  !ifndef BUILD_UNINSTALLER
    sounddeck_audio_done:
  !endif
  DetailPrint "Audio setup finished."
!macroend

!macro customInstall
  DetailPrint "Choose your microphone in Devices. To use VB-CABLE, go to Settings > Microphone mode."
  DetailPrint "Optional VB-CABLE is donationware from www.vb-cable.com. Contributions are welcome."
  !insertmacro SoundDeckAudio Install
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
    !insertmacro SoundDeckAudio Uninstall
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
          ExecWait '"$WINDIR\Sysnative\reg.exe" unload "HKU\$3"' $4
          ExecWait '"$WINDIR\Sysnative\reg.exe" load "HKU\$3" "$2\NTUSER.DAT"' $4
          ${If} $4 == 0
            !insertmacro DeleteSoundDeckStartupValues HKU "$3\${SOUNDDECK_RUN_KEY}"
            ExecWait '"$WINDIR\Sysnative\reg.exe" unload "HKU\$3"' $4
          ${EndIf}
        ${EndIf}
      ${EndIf}
      IntOp $0 $0 + 1
    ${Loop}
  ${EndIf}
!macroend
