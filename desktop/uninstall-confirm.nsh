LangString RemoveApp ${LANG_SIMPCHINESE} "卸载 ${PRODUCT_NAME}"
LangString RemoveApp ${LANG_ENGLISH} "Uninstall ${PRODUCT_NAME}"
LangString DeleteData ${LANG_SIMPCHINESE} "同时永久删除当前用户的本地数据"
LangString DeleteData ${LANG_ENGLISH} "Permanently delete this user's local data"
LangString DataDetails ${LANG_SIMPCHINESE} "包括对话、笔记、附件、设置和本地工作区文件。默认保留，重新安装后可继续使用。"
LangString DataDetails ${LANG_ENGLISH} "Includes chats, notes, attachments, settings and local workspace files. Keep them to resume after reinstalling."
LangString ConfirmData ${LANG_SIMPCHINESE} "确定永久删除以下目录中的所有数据？此操作无法撤销。"
LangString ConfirmData ${LANG_ENGLISH} "Permanently delete all data in this folder? This cannot be undone."
LangString PurgeFailed ${LANG_SIMPCHINESE} "用户数据未完全删除。请关闭占用文件的程序，检查目录权限，然后重试卸载。"
LangString PurgeFailed ${LANG_ENGLISH} "Some data could not be removed. Close open files, check permissions and retry the uninstall."

Function un.Confirm
  !insertmacro MUI_HEADER_TEXT "$(RemoveApp)" "$(ProgramPath)"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 28u "$INSTDIR"
  Pop $0
  ${NSD_CreateCheckbox} 0 36u 100% 14u "$(DeleteData)"
  Pop $DataCheckbox
  ${NSD_SetState} $DataCheckbox $RemoveData
  ${NSD_CreateLabel} 12u 54u 94% 70u "$(DataDetails)$\r$\n$\r$\n${PROFILE_DIR}"
  Pop $0
  nsDialogs::Show
FunctionEnd

Function un.ConfirmLeave
  ${NSD_GetState} $DataCheckbox $RemoveData
  ${If} $RemoveData == ${BST_CHECKED}
    MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "$(ConfirmData)$\r$\n${PROFILE_DIR}" IDYES +2
    Abort
  ${EndIf}
FunctionEnd
