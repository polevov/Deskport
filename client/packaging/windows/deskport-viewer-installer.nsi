; Установщик «Дескпорт Просмотрщик» для Windows (x32 / x64)
; NSIS Modern UI 2 + фирменный стиль ОАО «Уралтрубпром» + поддержка HiDPI
; Устанавливает графический просмотрщик оператора в Program Files, создаёт ярлыки
; в меню «Пуск» и на рабочем столе (без консольного окна, -H=windowsgui),
; регистрирует удаление в «Установленных приложениях» Windows.
;
; Тихая установка:
;   deskport-vnc-viewer-2.0.0.2-windows-x64-setup.exe /S /SERVER=https://deskport.corp.local /NODESKTOP=1 /NOSTARTMENU=1 /INSECURE=1

!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "2.0.0.2"
!endif
!ifndef APP_VERSION_QUAD
  !define APP_VERSION_QUAD "${APP_VERSION}"
!endif
!ifndef ARCH_LABEL
  !define ARCH_LABEL "x64"
!endif
!ifndef DEFAULT_SERVER_URL
  !define DEFAULT_SERVER_URL "https://deskport.corp.local"
!endif
!ifndef DEFAULT_INSECURE_FLAG
  !define DEFAULT_INSECURE_FLAG "0"
!endif
!ifndef BINARY_FILE
  !define BINARY_FILE "deskport-vnc-viewer.exe"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "deskport-viewer-setup.exe"
!endif

!define DP_UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportViewer"
!define DP_SM_DIR "Дескпорт Просмотрщик"
!define DP_SHORTCUT_NAME "Дескпорт Просмотрщик"

Name "Дескпорт Просмотрщик ${APP_VERSION} (${ARCH_LABEL})"
BrandingText "ОАО «Уралтрубпром» · Дескпорт VNC/RFB"
OutFile "${OUT_FILE}"
RequestExecutionLevel admin
Unicode True
ManifestDPIAware true
SetCompressor /SOLID lzma
ShowInstDetails show
ShowUnInstDetails show

; Метаданные Windows (свойства файла и окно UAC)
VIProductVersion "${APP_VERSION_QUAD}"
VIAddVersionKey /LANG=1049 "ProductName" "Дескпорт Просмотрщик (${ARCH_LABEL})"
VIAddVersionKey /LANG=1049 "CompanyName" "ОАО «Уралтрубпром»"
VIAddVersionKey /LANG=1049 "FileDescription" "Установщик просмотрщика удалённого доступа Дескпорт"
VIAddVersionKey /LANG=1049 "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=1049 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=1049 "LegalCopyright" "ОАО «Уралтрубпром»"

!if "${ARCH_LABEL}" == "x64"
  InstallDir "$PROGRAMFILES64\Deskport Viewer"
!else
  InstallDir "$PROGRAMFILES32\Deskport Viewer"
!endif
InstallDirRegKey HKLM "${DP_UNINST_KEY}" "InstallLocation"

; Фирменное оформление Modern UI 2 (forward slashes для Linux makensis)
!define MUI_ICON "assets/deskport.ico"
!define MUI_UNICON "assets/deskport.ico"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_BITMAP "assets/header.bmp"
!define MUI_HEADERIMAGE_RIGHT
!define MUI_WELCOMEFINISHPAGE_BITMAP "assets/sidebar.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "assets/sidebar.bmp"
!define MUI_ABORTWARNING
!define MUI_BGCOLOR "FFFFFF"

; Win32-флаг: WS_CHILD|WS_VISIBLE|SS_RIGHT
!define DP_STATIC_RIGHT 0x50000002

; Переменные мастера
Var DpDialog
Var DpServerInput
Var DpInsecureCheck
Var DpDesktopCheck
Var DpStartMenuCheck

Var DpServerUrl
Var DpInsecureFlag
Var DpCreateDesktop
Var DpCreateStartMenu
Var DpLaunchArgs
Var DpLoadedExisting
Var DpArgs
Var DpFinishText

; --- Страницы мастера ---
!define MUI_WELCOMEPAGE_TITLE "Установка «Дескпорт Просмотрщик» ${APP_VERSION}"
!define MUI_WELCOMEPAGE_TEXT "Мастер установит или обновит клиент оператора удалённого доступа «Дескпорт» ОАО «Уралтрубпром» (${ARCH_LABEL}) на этот компьютер.$\r$\n$\r$\nВо время установки будут выполнены:$\r$\n  • копирование просмотрщика в Program Files;$\r$\n  • настройка адреса сервера Дескпорт;$\r$\n  • создание ярлыков в меню «Пуск» и на рабочем столе;$\r$\n  • регистрация программы в системе для удобного удаления.$\r$\n$\r$\nНажмите «Далее» для продолжения."
!insertmacro MUI_PAGE_WELCOME

Page custom DpViewerPageCreate DpViewerPageLeave

!define MUI_PAGE_HEADER_TEXT "Каталог установки"
!define MUI_PAGE_HEADER_SUBTEXT "Выберите папку для размещения просмотрщика «Дескпорт»."
!insertmacro MUI_PAGE_DIRECTORY

!define MUI_PAGE_HEADER_TEXT "Установка «Дескпорт Просмотрщик»"
!define MUI_PAGE_HEADER_SUBTEXT "Выполняется копирование файлов и создание ярлыков."
!insertmacro MUI_PAGE_INSTFILES

!define MUI_FINISHPAGE_TITLE "Установка завершена"
!define MUI_FINISHPAGE_TEXT "$DpFinishText"
!define MUI_FINISHPAGE_RUN "$INSTDIR\deskport-vnc-viewer.exe"
!define MUI_FINISHPAGE_RUN_PARAMETERS "$DpLaunchArgs"
!define MUI_FINISHPAGE_RUN_TEXT "Запустить «Дескпорт Просмотрщик» сейчас"
!insertmacro MUI_PAGE_FINISH

; --- Страницы удаления ---
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "Russian"

Function .onInit
  SetShellVarContext all

  StrCpy $DpServerUrl "${DEFAULT_SERVER_URL}"
  StrCpy $DpInsecureFlag "${DEFAULT_INSECURE_FLAG}"
  StrCpy $DpCreateDesktop "1"
  StrCpy $DpCreateStartMenu "1"
  StrCpy $DpLoadedExisting "0"
  StrCpy $DpLaunchArgs "--gui"
  StrCpy $DpFinishText "«Дескпорт Просмотрщик» успешно установлен."

  ; При обновлении подтягиваем ранее сохранённый адрес сервера из реестра
  ReadRegStr $0 HKLM "${DP_UNINST_KEY}" "ServerUrl"
  ${If} $0 != ""
    StrCpy $DpServerUrl $0
    StrCpy $DpLoadedExisting "1"
  ${EndIf}
  ReadRegStr $0 HKLM "${DP_UNINST_KEY}" "InsecureTls"
  ${If} $0 == "1"
    StrCpy $DpInsecureFlag "1"
  ${ElseIf} $0 == "0"
    StrCpy $DpInsecureFlag "0"
  ${EndIf}

  ; Аргументы командной строки (для тихой установки /S) имеют приоритет
  ${GetParameters} $DpArgs

  ${GetOptions} $DpArgs "/SERVER=" $0
  ${If} $0 != ""
    StrCpy $DpServerUrl $0
  ${EndIf}

  ${GetOptions} $DpArgs "/INSECURE=" $0
  ${If} $0 == "1"
    StrCpy $DpInsecureFlag "1"
  ${ElseIf} $0 == "0"
    StrCpy $DpInsecureFlag "0"
  ${EndIf}

  ${GetOptions} $DpArgs "/NODESKTOP=" $0
  ${If} $0 == "1"
    StrCpy $DpCreateDesktop "0"
  ${EndIf}

  ${GetOptions} $DpArgs "/NOSTARTMENU=" $0
  ${If} $0 == "1"
    StrCpy $DpCreateStartMenu "0"
  ${EndIf}
FunctionEnd

Function DpViewerPageCreate
  !insertmacro MUI_HEADER_TEXT "Параметры просмотрщика" "Укажите адрес сервера Дескпорт и нужные ярлыки."

  nsDialogs::Create 1018
  Pop $DpDialog
  ${If} $DpDialog == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 4u 54% 9u "Адрес сервера (http:// или https://):"
  Pop $0
  ${If} $DpLoadedExisting == "1"
    nsDialogs::CreateControl STATIC ${DP_STATIC_RIGHT} 0 54% 4u 46% 9u "Загружены текущие настройки"
    Pop $0
    SetCtlColors $0 0x0052A5 transparent
  ${EndIf}

  ${NSD_CreateText} 0 15u 100% 13u "$DpServerUrl"
  Pop $DpServerInput

  ${NSD_CreateLabel} 0 31u 100% 18u "Этот адрес будет передан в ярлыки приложения для всех пользователей компьютера. При необходимости его можно изменить на экране входа в программе."
  Pop $0
  SetCtlColors $0 0x475569 transparent

  ${NSD_CreateCheckbox} 0 56u 100% 12u "Разрешить самоподписанный TLS-сертификат (тестовый стенд)"
  Pop $DpInsecureCheck
  ${If} $DpInsecureFlag == "1"
    ${NSD_Check} $DpInsecureCheck
  ${EndIf}

  ${NSD_CreateCheckbox} 0 74u 100% 12u "Создать ярлык на рабочем столе (для всех пользователей)"
  Pop $DpDesktopCheck
  ${If} $DpCreateDesktop == "1"
    ${NSD_Check} $DpDesktopCheck
  ${EndIf}

  ${NSD_CreateCheckbox} 0 90u 100% 12u "Создать папку и ярлык в меню «Пуск»"
  Pop $DpStartMenuCheck
  ${If} $DpCreateStartMenu == "1"
    ${NSD_Check} $DpStartMenuCheck
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Function DpViewerPageLeave
  ${NSD_GetText} $DpServerInput $DpServerUrl

  ${NSD_GetState} $DpInsecureCheck $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $DpInsecureFlag "1"
  ${Else}
    StrCpy $DpInsecureFlag "0"
  ${EndIf}

  ${NSD_GetState} $DpDesktopCheck $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $DpCreateDesktop "1"
  ${Else}
    StrCpy $DpCreateDesktop "0"
  ${EndIf}

  ${NSD_GetState} $DpStartMenuCheck $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $DpCreateStartMenu "1"
  ${Else}
    StrCpy $DpCreateStartMenu "0"
  ${EndIf}
FunctionEnd

Section "Deskport Viewer"
  SetShellVarContext all
  SetOutPath "$INSTDIR"

  ; Закрываем запущенный процесс просмотрщика при обновлении
  nsExec::Exec 'taskkill /F /IM deskport-vnc-viewer.exe'
  Pop $0
  Sleep 400

  File "/oname=deskport-vnc-viewer.exe" "${BINARY_FILE}"
  File "/oname=deskport.ico" "assets/deskport.ico"

  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; Формируем параметры запуска для ярлыков (всегда GUI-режим без окна консоли)
  StrCpy $DpLaunchArgs "--gui"
  ${If} $DpServerUrl != ""
    StrCpy $DpLaunchArgs '$DpLaunchArgs --server "$DpServerUrl"'
  ${EndIf}
  ${If} $DpInsecureFlag == "1"
    StrCpy $DpLaunchArgs "$DpLaunchArgs --insecure=true"
  ${Else}
    StrCpy $DpLaunchArgs "$DpLaunchArgs --insecure=false"
  ${EndIf}

  ${If} $DpCreateStartMenu == "1"
    CreateDirectory "$SMPROGRAMS\${DP_SM_DIR}"
    CreateShortCut "$SMPROGRAMS\${DP_SM_DIR}\${DP_SHORTCUT_NAME}.lnk" "$INSTDIR\deskport-vnc-viewer.exe" "$DpLaunchArgs" "$INSTDIR\deskport.ico" 0
    CreateShortCut "$SMPROGRAMS\${DP_SM_DIR}\Удалить ${DP_SHORTCUT_NAME}.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\Uninstall.exe" 0
  ${EndIf}

  ${If} $DpCreateDesktop == "1"
    CreateShortCut "$DESKTOP\${DP_SHORTCUT_NAME}.lnk" "$INSTDIR\deskport-vnc-viewer.exe" "$DpLaunchArgs" "$INSTDIR\deskport.ico" 0
  ${EndIf}

  ; Запись в «Установленные приложения» Windows 10/11
  WriteRegStr HKLM "${DP_UNINST_KEY}" "DisplayName" "Дескпорт Просмотрщик (${ARCH_LABEL})"
  WriteRegStr HKLM "${DP_UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKLM "${DP_UNINST_KEY}" "Publisher" "ОАО «Уралтрубпром»"
  WriteRegStr HKLM "${DP_UNINST_KEY}" "DisplayIcon" "$INSTDIR\deskport.ico"
  WriteRegStr HKLM "${DP_UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${DP_UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKLM "${DP_UNINST_KEY}" "ServerUrl" "$DpServerUrl"
  WriteRegStr HKLM "${DP_UNINST_KEY}" "InsecureTls" "$DpInsecureFlag"
  WriteRegDWORD HKLM "${DP_UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${DP_UNINST_KEY}" "NoRepair" 1

  ${If} $DpServerUrl != ""
    StrCpy $DpFinishText "«Дескпорт Просмотрщик» успешно установлен.$\r$\n$\r$\nКаталог: $INSTDIR$\r$\nСервер: $DpServerUrl$\r$\n$\r$\nЯрлык добавлен для быстрого запуска без окна консоли."
  ${Else}
    StrCpy $DpFinishText "«Дескпорт Просмотрщик» успешно установлен.$\r$\n$\r$\nКаталог: $INSTDIR$\r$\n$\r$\nЯрлык добавлен для быстрого запуска без окна консоли."
  ${EndIf}
SectionEnd

Section "Uninstall"
  SetShellVarContext all

  nsExec::Exec 'taskkill /F /IM deskport-vnc-viewer.exe'
  Pop $0
  Sleep 300

  Delete "$DESKTOP\${DP_SHORTCUT_NAME}.lnk"
  Delete "$SMPROGRAMS\${DP_SM_DIR}\${DP_SHORTCUT_NAME}.lnk"
  Delete "$SMPROGRAMS\${DP_SM_DIR}\Удалить ${DP_SHORTCUT_NAME}.lnk"
  RMDir "$SMPROGRAMS\${DP_SM_DIR}"

  Delete "$INSTDIR\deskport-vnc-viewer.exe"
  Delete "$INSTDIR\deskport.ico"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"

  DeleteRegKey HKLM "${DP_UNINST_KEY}"
SectionEnd
