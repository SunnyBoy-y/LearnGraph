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
!include "WinVer.nsh"
!include "FileFunc.nsh"
!ifndef PRODUCT_ARCH
  !define PRODUCT_ARCH "x64"
!endif
!ifndef PRODUCT_NAME
  !define PRODUCT_NAME "LearnGraph"
!endif
!ifndef INSTALL_KEY
  !define INSTALL_KEY "LearnGraphDesktop"
!endif
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${INSTALL_KEY}"

VIProductVersion "${PRODUCT_VERSION}.0"
VIAddVersionKey /LANG=1033 "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey /LANG=1033 "FileDescription" "LearnGraph Windows ${PRODUCT_ARCH} Installer"
VIAddVersionKey /LANG=1033 "FileVersion" "${PRODUCT_VERSION}.0"
VIAddVersionKey /LANG=1033 "ProductVersion" "${PRODUCT_VERSION}"
VIAddVersionKey /LANG=1033 "LegalCopyright" "LearnGraph contributors"
Name "${PRODUCT_NAME}"
OutFile "${OUTPUT_EXE}"
RequestExecutionLevel user
ManifestLongPathAware true
XPStyle on
!define MUI_ICON "${__FILEDIR__}\windows\runner\resources\app_icon.ico"
!define MUI_UNICON "${__FILEDIR__}\windows\runner\resources\app_icon.ico"
SetCompressor /SOLID lzma
SetCompressorDictSize 32
InstallDir "$LOCALAPPDATA\Programs\${INSTALL_KEY}"
InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"
Var CurrentInstall
Var RemoveData
Var DataCheckbox
Var UpdateMode
Var PreviousVersion
BrandingText "${PRODUCT_NAME} Windows ${PRODUCT_ARCH}"
!define MUI_ABORTWARNING
!define MUI_PAGE_CUSTOMFUNCTION_PRE UpdateSkipPage
!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_CUSTOMFUNCTION_PRE UpdateSkipPage
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE CheckFolder
!define MUI_DIRECTORYPAGE_TEXT_TOP "$(ChooseLocation)"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\program\learngraph.exe"
!define MUI_FINISHPAGE_RUN_TEXT "$(Launch)"
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(Shortcut)"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION CreateDesktopShortcut
!define MUI_PAGE_CUSTOMFUNCTION_PRE UpdateFinish
!insertmacro MUI_PAGE_FINISH
UninstPage custom un.Confirm un.ConfirmLeave
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

LangString ChooseLocation ${LANG_SIMPCHINESE} "选择空文件夹或当前安装目录。更换位置会移动程序。用户数据保存在 $LOCALAPPDATA\${INSTALL_KEY}。"
LangString ChooseLocation ${LANG_ENGLISH} "Select an empty folder or the current installation. Changing folders moves the app. Data stays in $LOCALAPPDATA\${INSTALL_KEY}."
LangString BadLocation ${LANG_SIMPCHINESE} "请选择可写的空文件夹或原安装目录，避开用户数据目录和链接目录。请先退出 LearnGraph。"
LangString BadLocation ${LANG_ENGLISH} "Close LearnGraph and choose a writable, empty folder or the existing installation. Avoid linked folders and the data directory."
LangString Shortcut ${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString Shortcut ${LANG_ENGLISH} "Create a desktop shortcut"
LangString Launch ${LANG_SIMPCHINESE} "立即启动 ${PRODUCT_NAME}"
LangString Launch ${LANG_ENGLISH} "Launch ${PRODUCT_NAME} now"
LangString ShortcutFailed ${LANG_SIMPCHINESE} "已安装程序，但无法创建桌面快捷方式。请检查同名文件或桌面权限。"
LangString ShortcutFailed ${LANG_ENGLISH} "Installed, but could not create a desktop shortcut. Check for a name conflict or desktop permissions."
!define PROFILE_DIR "$LOCALAPPDATA\${INSTALL_KEY}"
!include "uninstall-confirm.nsh"
LangString ProgramPath ${LANG_SIMPCHINESE} "将移除以下位置的程序及开始菜单快捷方式："
LangString ProgramPath ${LANG_ENGLISH} "Remove the Start menu shortcut and the application at:"
LangString Unpacking ${LANG_SIMPCHINESE} "正在安装程序文件…"
LangString Unpacking ${LANG_ENGLISH} "Installing application files…"
LangString Cleaning ${LANG_SIMPCHINESE} "正在清理程序文件…"
LangString Cleaning ${LANG_ENGLISH} "Removing application files…"
LangString ReplaceOld ${LANG_SIMPCHINESE} "检测到已安装版本 $PreviousVersion。将替换旧版程序并保留对话、附件、设置和本地工作区数据。$\r$\n$\r$\n如果 LearnGraph 正在运行，安装程序会先关闭它。是否继续？"
LangString ReplaceOld ${LANG_ENGLISH} "Installed version $PreviousVersion was found. Setup will replace it and keep your conversations, attachments, settings and workspaces.$\r$\n$\r$\nIf LearnGraph is running, Setup will close it first. Continue?"

Function UpdateSkipPage
  ${If} $UpdateMode == "1"
    Abort
  ${EndIf}
FunctionEnd
Function UpdateFinish
  ${If} $UpdateMode == "1"
    SetAutoClose true
    Abort
  ${EndIf}
FunctionEnd

!macro RunHelper ACTION FAILURE
  InitPluginsDir
  File /oname=$PLUGINSDIR\installer-paths.ps1 "${__FILEDIR__}\installer-paths.ps1"
  System::Call 'Kernel32::SetEnvironmentVariable(t "LG_INSTALL_KEY", t "${INSTALL_KEY}")'
  System::Call 'Kernel32::SetEnvironmentVariable(t "LG_INSTALL_TARGET", t "$INSTDIR")'
  System::Call 'Kernel32::SetEnvironmentVariable(t "LG_INSTALL_CURRENT", t "$CurrentInstall")'
  System::Call 'Kernel32::SetEnvironmentVariable(t "LG_INSTALL_LINK", t "$DESKTOP\${PRODUCT_NAME}.lnk")'
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\installer-paths.ps1" ${ACTION}'
  Pop $0
  StrCmp $0 0 +2
  Goto ${FAILURE}
!macroend

!macro LockSetup
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\${INSTALL_KEY}-Setup") p .r0 ?e'
  Pop $1
  ${If} $1 = 183
    MessageBox MB_OK|MB_ICONSTOP "${PRODUCT_NAME} Setup is already running." /SD IDOK
    Abort
  ${EndIf}
  ReadRegStr $CurrentInstall HKCU "${UNINSTALL_KEY}" "InstallLocation"
!macroend

Function CreateDesktopShortcut
  !insertmacro RunHelper Shortcut shortcut_failed
  Return
shortcut_failed:
  MessageBox MB_OK|MB_ICONEXCLAMATION "$(ShortcutFailed)"
FunctionEnd

Function CheckFolder
  ${If} $INSTDIR != $CurrentInstall
  ${AndIf} ${FileExists} "$INSTDIR\*.*"
    FindFirst $0 $1 "$INSTDIR\*.*"
    ${DoWhile} $1 != ""
      ${If} $1 != "."
      ${AndIf} $1 != ".."
        FindClose $0
        MessageBox MB_OK|MB_ICONSTOP "$(BadLocation)"
        Abort
      ${EndIf}
      FindNext $0 $1
    ${Loop}
    FindClose $0
  ${EndIf}
FunctionEnd

Function .onInit
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "LearnGraph requires Windows 10 or later." /SD IDOK
    Abort
  ${EndIf}
!if "${PRODUCT_ARCH}" == "x64"
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "This package requires 64-bit Windows." /SD IDOK
    Abort
  ${EndIf}
!endif
  !insertmacro LockSetup
  StrCpy $UpdateMode ""
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/UPDATE" $1
  ${IfNot} ${Errors}
    StrCpy $UpdateMode "1"
    SetAutoClose true
  ${EndIf}
  ${If} $CurrentInstall != ""
    ReadRegStr $PreviousVersion HKCU "${UNINSTALL_KEY}" "DisplayVersion"
    ${If} $UpdateMode != "1"
      MessageBox MB_OKCANCEL|MB_ICONINFORMATION "$(ReplaceOld)" /SD IDOK IDOK +2
      Abort
    ${EndIf}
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
      MessageBox MB_OKCANCEL|MB_ICONINFORMATION "首次安装需要 Microsoft Edge WebView2 组件。安装程序将自动下载、验证微软签名并安装，无需打开浏览器。$\r$\nMicrosoft Edge WebView2 will be downloaded, verified and installed automatically." /SD IDOK IDOK runtime_retry
      SetErrorLevel 2
      Abort
runtime_retry:
      IfSilent runtime_fetch
      Banner::show /NOUNLOAD "正在准备 Microsoft Edge WebView2，请稍候…"
runtime_fetch:
      !insertmacro RunHelper Runtime runtime_failed
      IfSilent +2
      Banner::destroy
      Goto runtime_ready
runtime_failed:
      IfSilent +2
      Banner::destroy
      MessageBox MB_RETRYCANCEL|MB_ICONSTOP "无法安装 Microsoft Edge WebView2 运行时。请检查网络后重试。$\r$\nCould not install the Microsoft Edge WebView2 runtime. Check your connection and retry." /SD IDCANCEL IDRETRY runtime_retry
      SetErrorLevel 2
      Abort
runtime_ready:
    ${EndIf}
  ${EndIf}
FunctionEnd

Section "LearnGraph"
  SetShellVarContext current
  !insertmacro RunHelper Install invalid_folder
  DetailPrint "$(Unpacking)"
  SetDetailsPrint none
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
  ClearErrors
  SetOutPath "$INSTDIR\staged"
  IfErrors swap_failed
  File /r "${PAYLOAD_DIR}\*.*"
  IfErrors swap_failed
  SetOutPath "$INSTDIR"
  SetDetailsPrint both

  IfFileExists "$INSTDIR\program\learngraph.exe" 0 first_install
  ClearErrors
  Rename "$INSTDIR\program" "$INSTDIR\previous"
  IfErrors swap_failed
first_install:
  ClearErrors
  Rename "$INSTDIR\staged" "$INSTDIR\program"
  IfErrors rollback
  ClearErrors
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  FileOpen $0 "$INSTDIR\.${INSTALL_KEY}" w
  FileClose $0
  IfErrors undo_program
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
  DetailPrint "$(Cleaning)"
  SetDetailsPrint none
  RMDir /r "$INSTDIR\previous"
  ${If} $CurrentInstall != ""
  ${AndIf} $CurrentInstall != $INSTDIR
    !insertmacro RunHelper RemoveShortcut shortcut_done
shortcut_done:
    RMDir /r "$CurrentInstall\program"
    RMDir /r "$CurrentInstall\previous"
    RMDir /r "$CurrentInstall\staged"
    Delete "$CurrentInstall\Uninstall.exe"
    Delete "$CurrentInstall\.${INSTALL_KEY}"
    RMDir "$CurrentInstall"
  ${EndIf}
  Goto done
invalid_folder:
  MessageBox MB_OK|MB_ICONSTOP "$(BadLocation)" /SD IDOK
  SetErrorLevel 2
  Abort
undo_program:
  Rename "$INSTDIR\program" "$INSTDIR\staged"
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
  SetDetailsPrint both
SectionEnd

Function un.onInit
  !insertmacro LockSetup
  StrCpy $RemoveData ${BST_UNCHECKED}
FunctionEnd

Section "Uninstall"
  SetShellVarContext current
  SetOutPath "$TEMP"
  DetailPrint "$(Cleaning)"
  !insertmacro RunHelper Uninstall removal_failed
  ${If} $RemoveData == ${BST_CHECKED}
    !insertmacro RunHelper Purge purge_failed
  ${EndIf}
  Delete "$SMPROGRAMS\${PRODUCT_NAME}.lnk"
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  Delete "$INSTDIR\.${INSTALL_KEY}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Goto done
purge_failed:
  MessageBox MB_OK|MB_ICONSTOP "$(PurgeFailed)" /SD IDOK
  SetErrorLevel 3
  Abort
removal_failed:
  MessageBox MB_OK|MB_ICONSTOP "无法删除程序文件，请退出 LearnGraph 后重试。用户数据未改动。$\r$\nUninstall could not remove program files. Your data was not changed." /SD IDOK
  SetErrorLevel 2
  Abort
done:
SectionEnd
