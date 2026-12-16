Unicode true
!include "MUI2.nsh"
!define PRODUCT_NAME "LearnGraph Portable"
!define PROFILE_DIR "$INSTDIR\LearnGraphData"
Name "${PRODUCT_NAME}"
OutFile "${BUILD_DIR}\write-uninstaller.exe"
RequestExecutionLevel user
SilentInstall silent
!define MUI_UNICON "${__FILEDIR__}\windows\runner\resources\app_icon.ico"
Var RemoveData
Var DataCheckbox
UninstPage custom un.Confirm un.ConfirmLeave
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"
LangString ProgramPath ${LANG_SIMPCHINESE} "将移除以下目录中的 LearnGraph 便携版程序文件："
LangString ProgramPath ${LANG_ENGLISH} "Remove LearnGraph portable program files from:"
LangString Failed ${LANG_SIMPCHINESE} "卸载未完成。请退出便携版，检查目录标记、链接及文件权限后重试。"
LangString Failed ${LANG_ENGLISH} "Close the portable app and check the portable marker, links and permissions before retrying."
!include "uninstall-confirm.nsh"

; The build runs this writer in a temporary folder. Only Uninstall.exe ships.
Section
  WriteUninstaller "$EXEDIR\Uninstall.exe"
SectionEnd

Function un.onInit
  StrCpy $RemoveData ${BST_UNCHECKED}
FunctionEnd

Section "Uninstall"
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "${BUILD_DIR}\files.txt"
  File "${__FILEDIR__}\remove-portable.ps1"
  System::Call 'Kernel32::SetEnvironmentVariable(t "LG_PORTABLE_ROOT", t "$INSTDIR")'
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\remove-portable.ps1" $RemoveData'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "$(Failed)" /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  Delete "$INSTDIR\learngraph.portable"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
