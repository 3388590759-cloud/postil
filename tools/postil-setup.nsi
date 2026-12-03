Unicode true
RequestExecutionLevel user
SetCompressor /SOLID lzma
Name "Postil ${POSTIL_VERSION}"
OutFile "${POSTIL_OUTPUT}"
Icon "${POSTIL_ICON}"
VIProductVersion "${POSTIL_VERSION}.0"
VIAddVersionKey "ProductName" "Postil"
VIAddVersionKey "FileDescription" "Postil Setup"
VIAddVersionKey "FileVersion" "${POSTIL_VERSION}"
VIAddVersionKey "ProductVersion" "${POSTIL_VERSION}"
VIAddVersionKey "LegalCopyright" "Postil contributors"

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "nsDialogs.nsh"
!include "x64.nsh"
!include "Win\WinError.nsh"

!define INSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Postil"
!define WEBVIEW_KEY "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
!if ${NSIS_PTR_SIZE} == 4
  !define SHELL_EXECUTE_INFO_SIZE 60
!else
  !define SHELL_EXECUTE_INFO_SIZE 112
!endif
!define /math SHELL_EXECUTE_PROCESS_OFFSET ${SHELL_EXECUTE_INFO_SIZE} - ${NSIS_PTR_SIZE}

Var Params
Var Scope
Var Update
Var PortableDir
Var MachineOption
Var Stage

!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
Page custom ChooseScope ApplyScope
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(DefaultApp)"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION OpenDefaultApps
!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

LangString DefaultApp ${LANG_ENGLISH} "Choose Postil as the default app for Markdown"
LangString DefaultApp ${LANG_SIMPCHINESE} "将 Postil 设为 Markdown 默认打开方式"
LangString UserInstall ${LANG_ENGLISH} "Install for me"
LangString UserInstall ${LANG_SIMPCHINESE} "仅为当前用户安装"
LangString MachineInstall ${LANG_ENGLISH} "Install for all users (administrator approval required)"
LangString MachineInstall ${LANG_SIMPCHINESE} "为所有用户安装（需管理员授权）"
LangString ScopePrompt ${LANG_ENGLISH} "Who can use this installation?"
LangString ScopePrompt ${LANG_SIMPCHINESE} "选择安装范围"
LangString NoElevation ${LANG_ENGLISH} "Administrator approval is required for this operation."
LangString NoElevation ${LANG_SIMPCHINESE} "此操作需要管理员授权。"
LangString NoWebView ${LANG_ENGLISH} "WebView2 Runtime setup failed. Check the network and try again."
LangString NoWebView ${LANG_SIMPCHINESE} "WebView2 Runtime 安装失败。请检查网络后重试。"
LangString Failed ${LANG_ENGLISH} "Postil setup could not finish. Close other Postil processes and check folder permissions."
LangString Failed ${LANG_SIMPCHINESE} "无法完成安装。请关闭其他 Postil 进程并检查文件夹权限。"
LangString NoX64 ${LANG_ENGLISH} "This Postil package requires 64-bit Windows."
LangString NoX64 ${LANG_SIMPCHINESE} "此版本需要 64 位 Windows。"
LangString WrongUninstaller ${LANG_ENGLISH} "Open the uninstaller from its registered Postil installation folder."
LangString WrongUninstaller ${LANG_SIMPCHINESE} "请从 Windows 中登记的 Postil 安装目录打开卸载器。"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "$(NoX64)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  SetRegView 64
  StrCpy $Scope "user"
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Postil"
  ${GetParameters} $Params
  ClearErrors
  ${GetOptions} $Params "/ALLUSERS" $0
  ${IfNot} ${Errors}
    System::Call 'shell32::IsUserAnAdmin() i.r0'
    ${If} $0 == 0
      MessageBox MB_OK|MB_ICONSTOP "$(NoElevation)" /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
    StrCpy $Scope "machine"
    SetShellVarContext all
    StrCpy $INSTDIR "$PROGRAMFILES64\Postil"
  ${EndIf}

  ClearErrors
  ${GetOptions} $Params "/UPDATE" $0
  ${IfNot} ${Errors}
    StrCpy $Update "1"
    ClearErrors
    ${GetOptions} $Params "/PORTABLE=" $PortableDir
    ${IfNot} ${Errors}
      ${If} $Scope != "user"
      ${OrIfNot} ${FileExists} "$PortableDir\portable"
      ${OrIfNot} ${FileExists} "$PortableDir\postil.exe"
        SetErrorLevel 2
        Quit
      ${EndIf}
      StrCpy $Scope "portable"
      StrCpy $INSTDIR $PortableDir
    ${EndIf}
    ClearErrors
    ${GetOptions} $Params "/PARENT=" $0
    ${IfNot} ${Errors}
      System::Call 'kernel32::OpenProcess(i 0x100000, i 0, i r0) p.r1'
      ${If} $1 != 0
        System::Call 'kernel32::WaitForSingleObject(p r1, i 30000) i.r2'
        System::Call 'kernel32::CloseHandle(p r1)'
        ${If} $2 != 0
          MessageBox MB_OK|MB_ICONSTOP "$(Failed)" /SD IDOK
          SetErrorLevel 2
          Quit
        ${EndIf}
      ${EndIf}
    ${EndIf}
    ClearErrors
    ${GetOptions} $Params "/ELEVATE" $0
    ${IfNot} ${Errors}
      StrCpy $INSTDIR "$PROGRAMFILES64\Postil"
      ${IfNot} ${FileExists} "$INSTDIR\postil.exe"
        SetErrorLevel 2
        Quit
      ${EndIf}
      Call RunElevatedUpdate
      ${If} $0 != 0
      ${AndIf} $0 != ${ERROR_CANCELLED}
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(Failed)" /SD IDOK
      ${EndIf}
      SetErrorLevel $0
      Call RestartPostil
      Quit
    ${EndIf}
    SetSilent silent
  ${EndIf}
FunctionEnd

Function RunElevatedUpdate
  ; SHELLEXECUTEINFOW. Request a process handle and wait for the launch to complete.
  System::Call '*(i ${SHELL_EXECUTE_INFO_SIZE}, i 0x540, p 0, w "runas", w "$EXEPATH", w "/ALLUSERS /UPDATE /S", w "$SYSDIR", &i${NSIS_PTR_SIZE} 1, p 0, p 0, p 0, p 0, &i${NSIS_PTR_SIZE} 0, p 0, p 0) p.r1'
  System::Call 'shell32::ShellExecuteExW(p r1) i.r2 ?e'
  Pop $0
  ${If} $2 == 0
    System::Free $1
    Return
  ${EndIf}
  IntPtrOp $2 $1 + ${SHELL_EXECUTE_PROCESS_OFFSET}
  System::Call '*$2(p.r2)'
  System::Free $1
  StrCpy $0 2
  ${If} $2 != 0
    System::Call 'kernel32::WaitForSingleObject(p r2, i -1) i.r3'
    ${If} $3 == 0
      System::Call 'kernel32::GetExitCodeProcess(p r2, *i .r0) i.r3'
      ${If} $3 == 0
        StrCpy $0 2
      ${EndIf}
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r2)'
  ${EndIf}
FunctionEnd

Function ChooseScope
  ${If} $Scope == "machine"
    Abort
  ${EndIf}
  !insertmacro MUI_HEADER_TEXT "Postil" "$(ScopePrompt)"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == "error"
    Abort
  ${EndIf}
  ${NSD_CreateRadioButton} 0 12u 100% 14u "$(UserInstall)"
  Pop $0
  ${NSD_Check} $0
  ${NSD_CreateRadioButton} 0 36u 100% 14u "$(MachineInstall)"
  Pop $MachineOption
  nsDialogs::Show
FunctionEnd

Function ApplyScope
  ${NSD_GetState} $MachineOption $0
  ${If} $0 == ${BST_CHECKED}
    ClearErrors
    ExecShell "runas" "$EXEPATH" "/ALLUSERS"
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(NoElevation)"
      Abort
    ${EndIf}
    Quit
  ${EndIf}
FunctionEnd

Function OpenDefaultApps
  ${If} $Scope == "machine"
    ExecShell "open" "ms-settings:defaultapps?registeredAppMachine=Postil"
  ${Else}
    ExecShell "open" "ms-settings:defaultapps?registeredAppUser=Postil"
  ${EndIf}
FunctionEnd

Function RuntimeVersion
  SetRegView 32
  ReadRegStr $0 HKLM "${WEBVIEW_KEY}" "pv"
  ${If} $Scope != "machine"
    ${If} $0 == ""
    ${OrIf} $0 == "0.0.0.0"
      ReadRegStr $0 HKCU "${WEBVIEW_KEY}" "pv"
    ${EndIf}
  ${EndIf}
  SetRegView 64
FunctionEnd

Function RestartPostil
  SetOutPath "$INSTDIR"
  Exec '"$INSTDIR\postil.exe" --postil-updated'
FunctionEnd

Section "Postil"
  Call RuntimeVersion
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    DetailPrint "Installing Microsoft Edge WebView2 Runtime"
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    File "/oname=MicrosoftEdgeWebView2Setup.exe" "${WEBVIEW_SETUP}"
    ExecWait '"$PLUGINSDIR\MicrosoftEdgeWebView2Setup.exe" /silent /install' $0
    Call RuntimeVersion
    ${If} $0 == ""
    ${OrIf} $0 == "0.0.0.0"
      ${If} $Scope != "machine"
      ${OrIf} $Update != "1"
        MessageBox MB_OK|MB_ICONSTOP "$(NoWebView)" /SD IDOK
        ${If} $Update == "1"
          Call RestartPostil
        ${EndIf}
      ${EndIf}
      SetErrorLevel 3
      Abort
    ${EndIf}
  ${EndIf}

  ClearErrors
  CreateDirectory "$INSTDIR"
  GetTempFileName $Stage "$INSTDIR"
  ${If} ${Errors}
    Goto install_failed
  ${EndIf}
  Delete "$Stage"
  SetOutPath "$Stage"
  File "${POSTIL_PAYLOAD}\postil.exe"
  File "${POSTIL_PAYLOAD}\LICENSE.txt"
  File "${POSTIL_PAYLOAD}\THIRD-PARTY-NOTICES.txt"
  ${If} ${Errors}
    Goto install_failed
  ${EndIf}
  System::Call 'kernel32::MoveFileExW(w "$Stage\postil.exe", w "$INSTDIR\postil.exe", i 9) i.r0'
  ${If} $0 == 0
    Goto install_failed
  ${EndIf}
  SetOutPath "$INSTDIR"
  CopyFiles /SILENT "$Stage\LICENSE.txt" "$INSTDIR"
  CopyFiles /SILENT "$Stage\THIRD-PARTY-NOTICES.txt" "$INSTDIR"
  Call RemoveStage

  ${If} $Scope != "portable"
    WriteUninstaller "$INSTDIR\Uninstall.exe"
    StrCpy $0 ""
    ${If} $Scope == "machine"
      StrCpy $0 " /ALLUSERS"
    ${EndIf}
    WriteRegStr SHCTX "${INSTALL_KEY}" "DisplayName" "Postil"
    WriteRegStr SHCTX "${INSTALL_KEY}" "DisplayVersion" "${POSTIL_VERSION}"
    WriteRegStr SHCTX "${INSTALL_KEY}" "DisplayIcon" "$INSTDIR\postil.exe"
    WriteRegStr SHCTX "${INSTALL_KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr SHCTX "${INSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"$0'
    WriteRegDWORD SHCTX "${INSTALL_KEY}" "NoModify" 1
    WriteRegDWORD SHCTX "${INSTALL_KEY}" "NoRepair" 1
    ExecWait '"$INSTDIR\postil.exe" --postil-install-shortcut "$SMPROGRAMS\Postil.lnk"' $0
    ${If} $0 != 0
      Goto install_failed
    ${EndIf}
    ExecWait '"$INSTDIR\postil.exe" --postil-install-associations $Scope' $0
    ${If} $0 != 0
      Goto install_failed
    ${EndIf}
  ${EndIf}
  ${If} $Update == "1"
  ${AndIf} $Scope != "machine"
    Call RestartPostil
  ${EndIf}
  Goto done

install_failed:
  SetOutPath "$TEMP"
  Call RemoveStage
  ${If} $Scope != "machine"
  ${OrIf} $Update != "1"
    MessageBox MB_OK|MB_ICONSTOP "$(Failed)" /SD IDOK
    ${If} $Update == "1"
      Call RestartPostil
    ${EndIf}
  ${EndIf}
  SetErrorLevel 2
  Abort
done:
SectionEnd

Function RemoveStage
  ${If} $Stage != ""
    Delete "$Stage\postil.exe"
    Delete "$Stage\LICENSE.txt"
    Delete "$Stage\THIRD-PARTY-NOTICES.txt"
    RMDir "$Stage"
  ${EndIf}
FunctionEnd

Function un.onInit
  SetRegView 64
  ; NSIS preserves the original uninstaller directory in $INSTDIR after copying to TEMP.
  SetShellVarContext current
  ${If} $INSTDIR == "$LOCALAPPDATA\Programs\Postil"
    StrCpy $Scope "user"
  ${ElseIf} $INSTDIR == "$PROGRAMFILES64\Postil"
    SetShellVarContext all
    StrCpy $Scope "machine"
  ${EndIf}
  ReadRegStr $0 SHCTX "${INSTALL_KEY}" "InstallLocation"
  ${If} $Scope == ""
  ${OrIf} $0 != $INSTDIR
    MessageBox MB_OK|MB_ICONSTOP "$(WrongUninstaller)" /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
  ${If} $Scope == "machine"
    System::Call 'shell32::IsUserAnAdmin() i.r0'
    ${If} $0 == 0
      ClearErrors
      ExecShell "runas" "$INSTDIR\Uninstall.exe" "/ALLUSERS"
      ${If} ${Errors}
        MessageBox MB_OK|MB_ICONSTOP "$(NoElevation)" /SD IDOK
        SetErrorLevel 2
      ${EndIf}
      Quit
    ${EndIf}
  ${EndIf}
FunctionEnd

Section "Uninstall"
  ClearErrors
  ${If} ${FileExists} "$INSTDIR\postil.exe"
    ExecWait '"$INSTDIR\postil.exe" --postil-uninstall-associations $Scope' $0
    Delete "$INSTDIR\postil.exe"
  ${EndIf}
  ${If} ${Errors}
    ExecWait '"$INSTDIR\postil.exe" --postil-install-associations $Scope' $0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(Failed)" /SD IDOK
    SetErrorLevel 2
    Abort
  ${EndIf}
  Delete "$SMPROGRAMS\Postil.lnk"
  DeleteRegKey SHCTX "${INSTALL_KEY}"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\THIRD-PARTY-NOTICES.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
