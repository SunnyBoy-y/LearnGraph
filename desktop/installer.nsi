Unicode true
!if /FileExists "${PAYLOAD_DIR}\learngraph.portable"
  !error "Portable payloads must not be used for an installer. Build an unmarked package."
!endif
!if /FileExists "${PAYLOAD_DIR}\LearnGraphData\*.*"
  !error "The payload contains portable user data. Build a clean package."
!endif
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
!ifndef PRODUCT_NAME
  !define PRODUCT_NAME "LearnGraph"
!endif
!ifndef INSTALL_KEY
  !define INSTALL_KEY "LearnGraphDesktop"
!endif
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${INSTALL_KEY}"

Name "${PRODUCT_NAME}"
OutFile "${OUTPUT_EXE}"
RequestExecutionLevel user
XPStyle on
!define MUI_ICON "${__FILEDIR__}\windows\runner\resources\app_icon.ico"
!define MUI_UNICON "${__FILEDIR__}\windows\runner\resources\app_icon.ico"
SetCompressor zlib
InstallDir "$LOCALAPPDATA\Programs\${INSTALL_KEY}"
BrandingText "${PRODUCT_NAME} Windows x64"
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\program\learngraph.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "This package requires 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
  ; Keep recursive cleanup limited to our dedicated per-user program directory.
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${INSTALL_KEY}"
  FindWindow $0 "FLUTTER_RUNNER_WIN32_WINDOW" "LearnGraph"
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "请先退出 LearnGraph，再运行安装或更新。$\r$\nClose LearnGraph before installing or updating." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
FunctionEnd

Section "LearnGraph"
  SetShellVarContext current
  ; Recover an interrupted swap before cleaning abandoned staging files.
  IfFileExists "$INSTDIR\program\learngraph.exe" have_current
  IfFileExists "$INSTDIR\previous\learngraph.exe" 0 have_current
  ClearErrors
  Rename "$INSTDIR\previous" "$INSTDIR\program"
  IfErrors swap_failed
have_current:
  RMDir /r "$INSTDIR\staged"
  RMDir /r "$INSTDIR\previous"
  SetOverwrite on
  SetOutPath "$INSTDIR\staged"
  ClearErrors
  File /r "${PAYLOAD_DIR}\*.*"
  IfErrors swap_failed
  SetOutPath "$INSTDIR"

  IfFileExists "$INSTDIR\program\learngraph.exe" 0 first_install
  ClearErrors
  Rename "$INSTDIR\program" "$INSTDIR\previous"
  IfErrors swap_failed
first_install:
  ClearErrors
  Rename "$INSTDIR\staged" "$INSTDIR\program"
  IfErrors rollback
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "LearnGraph"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\program\learngraph.exe"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}.lnk" "$INSTDIR\program\learngraph.exe"
  RMDir /r "$INSTDIR\previous"
  Goto done
rollback:
  IfFileExists "$INSTDIR\previous\learngraph.exe" 0 swap_failed
  Rename "$INSTDIR\previous" "$INSTDIR\program"
swap_failed:
  SetOutPath "$INSTDIR"
  RMDir /r "$INSTDIR\staged"
  MessageBox MB_OK|MB_ICONSTOP "无法替换程序文件。请退出 LearnGraph 后重试。用户数据未改动。$\r$\nSetup could not replace the program files. Your data was not changed." /SD IDOK
  SetErrorLevel 2
  Abort
done:
SectionEnd

Function un.onInit
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${INSTALL_KEY}"
  FindWindow $0 "FLUTTER_RUNNER_WIN32_WINDOW" "LearnGraph"
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "请先退出 LearnGraph，再卸载。$\r$\nClose LearnGraph before uninstalling." /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  SetOutPath "$TEMP"
  ClearErrors
  RMDir /r "$INSTDIR\program"
  IfErrors removal_failed
  RMDir /r "$INSTDIR\staged"
  RMDir /r "$INSTDIR\previous"
  Delete "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  ; Never remove %LOCALAPPDATA%\LearnGraphDesktop.
  Goto done
removal_failed:
  MessageBox MB_OK|MB_ICONSTOP "无法删除程序文件，请退出 LearnGraph 后重试。用户数据未改动。$\r$\nUninstall could not remove program files. Your data was not changed." /SD IDOK
  SetErrorLevel 2
  Abort
done:
SectionEnd
