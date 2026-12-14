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

!macro STOP_RUNNING_APP UN
Function ${UN}StopRunningApp
  ; Gracefully close any LearnGraph instance running from $INSTDIR\program, then force-stop stragglers.
  System::Call 'Kernel32::SetEnvironmentVariable(t "LG_INSTALL_PROGRAM", t "$INSTDIR\program")'
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$dir = [IO.Path]::GetFullPath($$env:LG_INSTALL_PROGRAM).TrimEnd([char]92) + [char]92; $$match = { Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$dir, [StringComparison]::OrdinalIgnoreCase) } }; $$procs = @(& $$match); if ($$procs.Count -gt 0) { $$procs | ForEach-Object { $$p = Get-Process -Id $$_.ProcessId -ErrorAction SilentlyContinue; if ($$p) { $$null = $$p.CloseMainWindow() } }; for ($$i = 0; $$i -lt 35 -and @(& $$match).Count -gt 0; $$i++) { Start-Sleep -Milliseconds 150 }; $$left = @(& $$match); if ($$left.Count -gt 0) { $$left | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }; for ($$i = 0; $$i -lt 25 -and @(& $$match).Count -gt 0; $$i++) { Start-Sleep -Milliseconds 150 } } }"'
  Pop $0
FunctionEnd
!macroend

!insertmacro STOP_RUNNING_APP ""
!insertmacro STOP_RUNNING_APP "un."

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "This package requires 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
  ; Evergreen registers in the 32-bit EdgeUpdate view. A missing registration
  ; is advisory only: offline or managed installs may supply a runtime directly.
  SetRegView 32
  !define WEBVIEW_CLIENT "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
  ReadRegStr $0 HKLM "${WEBVIEW_CLIENT}" "pv"
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKCU "${WEBVIEW_CLIENT}" "pv"
    ${If} $0 == ""
    ${OrIf} $0 == "0.0.0.0"
      MessageBox MB_YESNO|MB_ICONINFORMATION "未检测到 Microsoft Edge WebView2 运行时。LearnGraph 需要该组件才能打开工作区。是否打开微软下载页面？安装仍会继续。" /SD IDNO IDNO +2
      ExecShell "open" "https://developer.microsoft.com/microsoft-edge/webview2/"
    ${EndIf}
  ${EndIf}
  ; Keep recursive cleanup limited to our dedicated per-user program directory.
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${INSTALL_KEY}"
FunctionEnd

Section "LearnGraph"
  SetShellVarContext current
  Call StopRunningApp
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
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  Call un.StopRunningApp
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
