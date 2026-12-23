; Установщик серверной части «Дескпорт» для Windows x64 (API + Консоль + hbbs/hbbr)
; Собирается внутри Docker через makensis
; Поддерживает тихую установку: deskport-server-...-windows-x64-setup.exe /S

!include "LogicLib.nsh"
!include "x64.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "1.4.0"
!endif
!ifndef STAGE_DIR
  !define STAGE_DIR "/tmp/deskport-server-build/win-x64"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "/out/windows/deskport-server-setup.exe"
!endif

Name "Дескпорт Сервер ${APP_VERSION} (x64)"
OutFile "${OUT_FILE}"
RequestExecutionLevel admin
Unicode True
InstallDir "$PROGRAMFILES64\Deskport Server"

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "Серверная часть Дескпорт поддерживается только на 64-разрядной ОС Windows (x64)."
    Abort
  ${EndIf}
FunctionEnd

Page directory
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Section "Deskport Server (x64)"
  SetOutPath "$INSTDIR"
  File /r "${STAGE_DIR}/*"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  SetShellVarContext all
  CreateDirectory "$APPDATA\DeskportServer"
  CreateDirectory "$APPDATA\DeskportServer\relay"
  IfFileExists "$APPDATA\DeskportServer\server.env" +2 0
    CopyFiles /SILENT "$INSTDIR\server.env.example" "$APPDATA\DeskportServer\server.env"

  nsExec::ExecToLog 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\install-service.ps1"'

  SetRegView 64
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportServer" "DisplayName" "Дескпорт Сервер (x64)"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportServer" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportServer" "UninstallString" '"$INSTDIR\Uninstall.exe"'
SectionEnd

Section "Uninstall"
  nsExec::ExecToLog 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\uninstall-service.ps1"'
  RMDir /r "$INSTDIR\dist"
  RMDir /r "$INSTDIR\db"
  RMDir /r "$INSTDIR\bin"
  Delete "$INSTDIR\server.cjs"
  Delete "$INSTDIR\start-server.cmd"
  Delete "$INSTDIR\start-hbbs.cmd"
  Delete "$INSTDIR\start-hbbr.cmd"
  Delete "$INSTDIR\server.env.example"
  Delete "$INSTDIR\BUILD_INFO.txt"
  Delete "$INSTDIR\install-service.ps1"
  Delete "$INSTDIR\uninstall-service.ps1"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  SetRegView 64
  DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportServer"
SectionEnd
