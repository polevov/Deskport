; Современный установщик «Дескпорт Агент» для Windows (x32 / x64)
; NSIS Modern UI 2 + фирменный стиль ОАО «Уралтрубпром» + поддержка HiDPI
; Полностью автономный: при обновлении подтягивает предыдущие настройки из agent.json,
; читает вывод агента в UTF-16LE (без кракозябр в логах), отображает полный результат
; проверки связи в прокручиваемом поле, открывает брандмауэр и запускает службу Windows.
;
; Тихая установка:
;   deskport-vnc-agent-2.0.0-windows-x64-setup.exe /S /SERVER=http://192.168.10.50:3030 /TOKEN=xxx /GROUP=WS-HQ-LAN /PORT=5950 /INSECURE=1

!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "2.0.0"
!endif
!ifndef APP_VERSION_QUAD
  !define APP_VERSION_QUAD "${APP_VERSION}.0"
!endif
!ifndef ARCH_LABEL
  !define ARCH_LABEL "x64"
!endif
!ifndef DEFAULT_SERVER_URL
  !define DEFAULT_SERVER_URL "https://deskport.corp.local"
!endif
!ifndef DEFAULT_VNC_PORT
  !define DEFAULT_VNC_PORT "5950"
!endif
!ifndef DEFAULT_GROUP_CODE
  !define DEFAULT_GROUP_CODE ""
!endif
!ifndef CONFIG_EXAMPLE_FILE
  !define CONFIG_EXAMPLE_FILE "../config.example.json"
!endif
!ifndef BINARY_FILE
  !define BINARY_FILE "deskport-agent.exe"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "deskport-agent-setup.exe"
!endif

Name "Дескпорт Агент ${APP_VERSION} (${ARCH_LABEL})"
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
VIAddVersionKey /LANG=1049 "ProductName" "Дескпорт Агент (${ARCH_LABEL})"
VIAddVersionKey /LANG=1049 "CompanyName" "ОАО «Уралтрубпром»"
VIAddVersionKey /LANG=1049 "FileDescription" "Установщик службы удалённого доступа Дескпорт"
VIAddVersionKey /LANG=1049 "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=1049 "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=1049 "LegalCopyright" "ОАО «Уралтрубпром»"

!if "${ARCH_LABEL}" == "x64"
  InstallDir "$PROGRAMFILES64\Deskport"
!else
  InstallDir "$PROGRAMFILES32\Deskport"
!endif
InstallDirRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportAgent" "InstallLocation"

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

; Win32-флаги: WS_CHILD|WS_VISIBLE|WS_VSCROLL|WS_TABSTOP|ES_MULTILINE|ES_READONLY|ES_AUTOVSCROLL
!define DP_RESULT_STYLE 0x50210844
; Win32-флаги: WS_CHILD|WS_VISIBLE|SS_RIGHT
!define DP_STATIC_RIGHT 0x50000002

; Переменные мастера (уникальные имена с префиксом Dp, без конфликтов со встроенными)
Var DpDialog
Var DpServerInput
Var DpTokenInput
Var DpGroupInput
Var DpPortInput
Var DpInsecureCheck
Var DpTestBtn
Var DpStatusBadge
Var DpResultBox

Var DpServerUrl
Var DpAgentToken
Var DpGroupCode
Var DpVncPort
Var DpInsecureFlag
Var DpInsecureBool
Var DpLoadedExisting
Var DpCheckCode
Var DpCheckOutput
Var DpOutFile
Var DpOutText
Var DpCfgField
Var DpArgs
Var DpFinishText

; --- Страницы мастера ---
!define MUI_WELCOMEPAGE_TITLE "Установка «Дескпорт Агент» ${APP_VERSION}"
!define MUI_WELCOMEPAGE_TEXT "Мастер установит или обновит фоновый VNC/RFB-агент ОАО «Уралтрубпром» (${ARCH_LABEL}) на этот компьютер.$\r$\n$\r$\nВо время установки будут автоматически выполнены:$\r$\n  • загрузка предыдущих настроек (при обновлении);$\r$\n  • проверка связи с сервером Дескпорт;$\r$\n  • сохранение C:\ProgramData\Deskport\agent.json;$\r$\n  • регистрация и запуск службы DeskportAgent;$\r$\n  • открытие входящего порта в брандмауэре Windows.$\r$\n$\r$\nНажмите «Далее» для продолжения."
!insertmacro MUI_PAGE_WELCOME

Page custom DpServerPageCreate DpServerPageLeave

!define MUI_PAGE_HEADER_TEXT "Каталог установки"
!define MUI_PAGE_HEADER_SUBTEXT "Выберите папку для размещения исполняемого файла агента."
!insertmacro MUI_PAGE_DIRECTORY

!define MUI_PAGE_HEADER_TEXT "Установка службы DeskportAgent"
!define MUI_PAGE_HEADER_SUBTEXT "Выполняется копирование файлов, настройка брандмауэра и запуск службы."
!insertmacro MUI_PAGE_INSTFILES

!define MUI_FINISHPAGE_TITLE "Установка завершена"
!define MUI_FINISHPAGE_TEXT "$DpFinishText"
!insertmacro MUI_PAGE_FINISH

; --- Страницы удаления ---
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "Russian"

; Чтение всего UTF-16LE (с BOM 0xFF 0xFE) файла в переменную $DpOutText
Function DpReadUTF16File
  StrCpy $DpOutText ""
  ${IfNot} ${FileExists} "$DpOutFile"
    Return
  ${EndIf}
  ClearErrors
  FileOpen $R0 "$DpOutFile" r
  IfErrors dp_read_done
  FileSeek $R0 2 SET
  ClearErrors
  dp_read_loop:
    FileReadUTF16LE $R0 $R1
    IfErrors dp_read_close
    StrCpy $DpOutText "$DpOutText$R1"
    Goto dp_read_loop
  dp_read_close:
    FileClose $R0
  dp_read_done:
  ; Удаляем завершающие перевод строки / возврат каретки
  dp_trim_end:
    StrLen $R2 $DpOutText
    ${If} $R2 == 0
      Return
    ${EndIf}
    StrCpy $R3 $DpOutText 1 -1
    ${If} $R3 == "$\n"
    ${OrIf} $R3 == "$\r"
      IntOp $R2 $R2 - 1
      StrCpy $DpOutText $DpOutText $R2
      Goto dp_trim_end
    ${EndIf}
FunctionEnd

; Макрос генерации вывода строк UTF-16LE в журнал установки/удаления без кракозябр
!macro DP_DEFINE_PRINT_UTF16 PREFIX LBL
Function ${PREFIX}DpPrintUTF16File
  ${IfNot} ${FileExists} "$DpOutFile"
    Return
  ${EndIf}
  ClearErrors
  FileOpen $R0 "$DpOutFile" r
  IfErrors dp_print_done_${LBL}
  FileSeek $R0 2 SET
  ClearErrors
  dp_print_loop_${LBL}:
    FileReadUTF16LE $R0 $R1
    IfErrors dp_print_close_${LBL}
    dp_print_trim_${LBL}:
      StrLen $R2 $R1
      ${If} $R2 > 0
        StrCpy $R3 $R1 1 -1
        ${If} $R3 == "$\n"
        ${OrIf} $R3 == "$\r"
          IntOp $R2 $R2 - 1
          StrCpy $R1 $R1 $R2
          Goto dp_print_trim_${LBL}
        ${EndIf}
      ${EndIf}
    ${If} $R1 != ""
      DetailPrint "$R1"
    ${EndIf}
    Goto dp_print_loop_${LBL}
  dp_print_close_${LBL}:
    FileClose $R0
  dp_print_done_${LBL}:
FunctionEnd
!macroend

!insertmacro DP_DEFINE_PRINT_UTF16 "" "inst"
!insertmacro DP_DEFINE_PRINT_UTF16 "un." "uninst"

; Чтение одного поля из существующего agent.json через бинарник агента (UTF-16LE)
Function DpLoadConfigField
  StrCpy $DpOutFile "$PLUGINSDIR\dp-cfg.txt"
  Delete "$DpOutFile"
  nsExec::Exec '"$PLUGINSDIR\deskport-agent.exe" --config "$APPDATA\Deskport\agent.json" --get-config $DpCfgField --out-file "$DpOutFile"'
  Pop $0
  ${If} $0 == "0"
    Call DpReadUTF16File
  ${Else}
    StrCpy $DpOutText ""
  ${EndIf}
  Delete "$DpOutFile"
FunctionEnd

Function .onInit
  SetShellVarContext all

  StrCpy $DpServerUrl "${DEFAULT_SERVER_URL}"
  StrCpy $DpAgentToken ""
  StrCpy $DpGroupCode "${DEFAULT_GROUP_CODE}"
  StrCpy $DpVncPort "${DEFAULT_VNC_PORT}"
  StrCpy $DpInsecureFlag "0"
  StrCpy $DpLoadedExisting "0"
  StrCpy $DpCheckCode ""
  StrCpy $DpCheckOutput ""
  StrCpy $DpFinishText "Агент «Дескпорт» установлен."

  ; При обновлении подтягиваем предыдущие настройки из C:\ProgramData\Deskport\agent.json
  ${If} ${FileExists} "$APPDATA\Deskport\agent.json"
    InitPluginsDir
    File "/oname=$PLUGINSDIR\deskport-agent.exe" "${BINARY_FILE}"

    StrCpy $DpCfgField "serverUrl"
    Call DpLoadConfigField
    ${If} $DpOutText != ""
      StrCpy $DpServerUrl $DpOutText
    ${EndIf}

    StrCpy $DpCfgField "enrollmentToken"
    Call DpLoadConfigField
    StrCpy $DpAgentToken $DpOutText

    StrCpy $DpCfgField "groupCode"
    Call DpLoadConfigField
    StrCpy $DpGroupCode $DpOutText

    StrCpy $DpCfgField "vncPort"
    Call DpLoadConfigField
    ${If} $DpOutText != ""
      StrCpy $DpVncPort $DpOutText
    ${EndIf}

    StrCpy $DpCfgField "insecureSkipVerify"
    Call DpLoadConfigField
    ${If} $DpOutText == "1"
      StrCpy $DpInsecureFlag "1"
    ${Else}
      StrCpy $DpInsecureFlag "0"
    ${EndIf}

    StrCpy $DpLoadedExisting "1"
  ${EndIf}

  ; Аргументы командной строки (для тихой установки /S) имеют приоритет над agent.json
  ${GetParameters} $DpArgs

  ${GetOptions} $DpArgs "/SERVER=" $0
  ${If} $0 != ""
    StrCpy $DpServerUrl $0
  ${EndIf}

  ${GetOptions} $DpArgs "/TOKEN=" $0
  ${If} $0 != ""
    StrCpy $DpAgentToken $0
  ${EndIf}

  ${GetOptions} $DpArgs "/GROUP=" $0
  ${If} $0 != ""
    StrCpy $DpGroupCode $0
  ${EndIf}

  ${GetOptions} $DpArgs "/PORT=" $0
  ${If} $0 != ""
    StrCpy $DpVncPort $0
  ${EndIf}

  ${GetOptions} $DpArgs "/INSECURE=" $0
  ${If} $0 == "1"
    StrCpy $DpInsecureFlag "1"
  ${ElseIf} $0 == "0"
    StrCpy $DpInsecureFlag "0"
  ${EndIf}
FunctionEnd

Function DpReadFields
  ${NSD_GetText} $DpServerInput $DpServerUrl
  ${NSD_GetText} $DpTokenInput $DpAgentToken
  ${NSD_GetText} $DpGroupInput $DpGroupCode
  ${NSD_GetText} $DpPortInput $DpVncPort
  ${If} $DpVncPort == ""
    StrCpy $DpVncPort "${DEFAULT_VNC_PORT}"
  ${EndIf}
  ${NSD_GetState} $DpInsecureCheck $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $DpInsecureFlag "1"
  ${Else}
    StrCpy $DpInsecureFlag "0"
  ${EndIf}
FunctionEnd

Function DpApplyCheckColors
  ${If} $DpCheckCode == "0"
    SetCtlColors $DpStatusBadge 0x0B7A3B transparent
    ${NSD_SetText} $DpStatusBadge "Сервер доступен"
    SetCtlColors $DpResultBox 0x14532D 0xF0FDF4
  ${ElseIf} $DpCheckCode == "2"
    SetCtlColors $DpStatusBadge 0xB45309 transparent
    ${NSD_SetText} $DpStatusBadge "Требуется проверка токена"
    SetCtlColors $DpResultBox 0x78350F 0xFFFBEB
  ${Else}
    SetCtlColors $DpStatusBadge 0xB91C1C transparent
    ${NSD_SetText} $DpStatusBadge "Ошибка подключения"
    SetCtlColors $DpResultBox 0x991B1B 0xFEF2F2
  ${EndIf}
FunctionEnd

Function DpRunServerCheck
  Call DpReadFields

  ${If} $DpServerUrl == ""
    StrCpy $DpCheckCode "1"
    StrCpy $DpCheckOutput "Укажите адрес сервера (например, http://192.168.10.50:3030)."
    Call DpApplyCheckColors
    ${NSD_SetText} $DpResultBox "$DpCheckOutput"
    Return
  ${EndIf}

  InitPluginsDir
  ${IfNot} ${FileExists} "$PLUGINSDIR\deskport-agent.exe"
    File "/oname=$PLUGINSDIR\deskport-agent.exe" "${BINARY_FILE}"
  ${EndIf}

  SetCtlColors $DpStatusBadge 0x334155 transparent
  ${NSD_SetText} $DpStatusBadge "Проверка /api/client/ping..."
  SetCtlColors $DpResultBox 0x334155 0xF8FAFC
  ${NSD_SetText} $DpResultBox "Подключение к $DpServerUrl (до 12 сек)..."

  StrCpy $DpOutFile "$PLUGINSDIR\dp-check.txt"
  Delete "$DpOutFile"

  StrCpy $0 '"$PLUGINSDIR\deskport-agent.exe" --check-server --server "$DpServerUrl" --out-file "$DpOutFile"'
  ${If} $DpAgentToken != ""
    StrCpy $0 '$0 --token "$DpAgentToken"'
  ${EndIf}
  ${If} $DpInsecureFlag == "1"
    StrCpy $0 '$0 --insecure=true'
  ${Else}
    StrCpy $0 '$0 --insecure=false'
  ${EndIf}

  nsExec::Exec $0
  Pop $DpCheckCode
  Call DpReadUTF16File
  Delete "$DpOutFile"

  ${If} $DpOutText != ""
    StrCpy $DpCheckOutput "$DpOutText"
  ${ElseIf} $DpCheckCode == "0"
    StrCpy $DpCheckOutput "OK: сервер $DpServerUrl доступен."
  ${Else}
    StrCpy $DpCheckOutput "Не удалось выполнить проверку сервера (код $DpCheckCode)."
  ${EndIf}

  Call DpApplyCheckColors
  ${NSD_SetText} $DpResultBox "$DpCheckOutput"
FunctionEnd

Function DpOnTestClick
  Pop $0
  Call DpRunServerCheck
FunctionEnd

Function DpServerPageCreate
  !insertmacro MUI_HEADER_TEXT "Подключение к серверу Дескпорт" "Укажите параметры связи и проверьте доступность сервера перед установкой."

  nsDialogs::Create 1018
  Pop $DpDialog
  ${If} $DpDialog == error
    Abort
  ${EndIf}

  ; Вся разметка строго уложена в стандартную высоту внутренней области MUI2 (140u)
  ${NSD_CreateLabel} 0 0 54% 9u "Адрес сервера (http:// или https://):"
  Pop $0
  ${If} $DpLoadedExisting == "1"
    nsDialogs::CreateControl STATIC ${DP_STATIC_RIGHT} 0 54% 0 46% 9u "Загружены текущие настройки"
    Pop $0
    SetCtlColors $0 0x0052A5 transparent
  ${EndIf}
  ${NSD_CreateText} 0 10u 100% 12u "$DpServerUrl"
  Pop $DpServerInput

  ${NSD_CreateLabel} 0 25u 100% 9u "Токен регистрации AGENT_ENROLLMENT_TOKEN (необязательно):"
  Pop $0
  ${NSD_CreatePassword} 0 35u 100% 12u "$DpAgentToken"
  Pop $DpTokenInput

  ${NSD_CreateLabel} 0 50u 62% 9u "Код группы (пусто — группа по умолчанию):"
  Pop $0
  ${NSD_CreateText} 0 60u 62% 12u "$DpGroupCode"
  Pop $DpGroupInput

  ${NSD_CreateLabel} 66% 50u 34% 9u "Порт VNC (TCP):"
  Pop $0
  ${NSD_CreateNumber} 66% 60u 34% 12u "$DpVncPort"
  Pop $DpPortInput

  ${NSD_CreateCheckbox} 0 75u 100% 11u "Разрешить самоподписанный TLS-сертификат (тестовый стенд)"
  Pop $DpInsecureCheck
  ${If} $DpInsecureFlag == "1"
    ${NSD_Check} $DpInsecureCheck
  ${EndIf}

  ${NSD_CreateButton} 0 89u 96u 15u "Проверить связь"
  Pop $DpTestBtn
  ${NSD_OnClick} $DpTestBtn DpOnTestClick

  ${NSD_CreateLabel} 104u 92u 196u 10u "Проверка /api/client/ping (до 12 сек)"
  Pop $DpStatusBadge
  SetCtlColors $DpStatusBadge 0x64748B transparent

  ; Прокручиваемое многострочное поле результата проверки (полный текст всегда виден)
  nsDialogs::CreateControl EDIT ${DP_RESULT_STYLE} ${__NSD_Text_EXSTYLE} 0 107u 100% 31u ""
  Pop $DpResultBox
  ${If} $DpCheckOutput != ""
    Call DpApplyCheckColors
    ${NSD_SetText} $DpResultBox "$DpCheckOutput"
  ${Else}
    SetCtlColors $DpResultBox 0x475569 0xF8FAFC
    ${NSD_SetText} $DpResultBox "Нажмите «Проверить связь», чтобы убедиться, что сервер отвечает и токен верен."
  ${EndIf}

  nsDialogs::Show
FunctionEnd

Function DpServerPageLeave
  Call DpRunServerCheck
  ${If} $DpCheckCode != "0"
    MessageBox MB_YESNO|MB_ICONEXCLAMATION "Не удалось подтвердить подключение к серверу:$\r$\n$\r$\n$DpCheckOutput$\r$\n$\r$\nПродолжить установку службы с этим адресом?" IDYES dp_continue_install
    Abort
  dp_continue_install:
  ${EndIf}
FunctionEnd

Section "Deskport Agent"
  SetShellVarContext all
  SetOutPath "$INSTDIR"
  InitPluginsDir

  ; Остановка текущей службы при обновлении (без вывода CP866 из sc.exe в журнал)
  ${If} ${FileExists} "$INSTDIR\deskport-agent.exe"
    DetailPrint "Остановка текущей службы DeskportAgent..."
    nsExec::Exec 'sc.exe stop DeskportAgent'
    Pop $0
    Sleep 1500
  ${EndIf}

  File "/oname=deskport-agent.exe" "${BINARY_FILE}"
  File "/oname=agent.example.json" "${CONFIG_EXAMPLE_FILE}"

  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "$APPDATA\Deskport"

  ${If} $DpInsecureFlag == "1"
    StrCpy $DpInsecureBool "true"
  ${Else}
    StrCpy $DpInsecureBool "false"
  ${EndIf}

  StrCpy $DpOutFile "$PLUGINSDIR\dp-inst.txt"
  Delete "$DpOutFile"

  ; Прямая регистрация службы Windows, запись agent.json и открытие брандмауэра
  StrCpy $1 '--install-service --config "$APPDATA\Deskport\agent.json" --server "$DpServerUrl" --port $DpVncPort --insecure=$DpInsecureBool --out-file "$DpOutFile"'
  ${If} $DpAgentToken != ""
  ${OrIf} $DpLoadedExisting == "1"
    StrCpy $1 '$1 --token "$DpAgentToken"'
  ${EndIf}
  ${If} $DpGroupCode != ""
  ${OrIf} $DpLoadedExisting == "1"
    StrCpy $1 '$1 --group "$DpGroupCode"'
  ${EndIf}

  DetailPrint "Регистрация и запуск службы DeskportAgent (сервер: $DpServerUrl, порт VNC: $DpVncPort)..."
  nsExec::Exec '"$INSTDIR\deskport-agent.exe" $1'
  Pop $0
  Call DpReadUTF16File
  StrCpy $DpCheckOutput "$DpOutText"
  Call DpPrintUTF16File
  Delete "$DpOutFile"

  ${If} $0 != "0"
    StrCpy $DpFinishText "Файлы скопированы, но при запуске службы DeskportAgent возникла ошибка (код $0).$\r$\n$\r$\nПодробности: $DpCheckOutput$\r$\nЖурнал: $APPDATA\Deskport\agent.log"
    MessageBox MB_ICONSTOP|MB_OK "Не удалось зарегистрировать или запустить службу DeskportAgent (код $0):$\r$\n$\r$\n$DpCheckOutput"
    SetErrorLevel $0
  ${Else}
    StrCpy $DpFinishText "Служба Windows «DeskportAgent» успешно установлена и запущена.$\r$\n$\r$\nСервер: $DpServerUrl$\r$\nПорт VNC (открыт в брандмауэре для LAN): TCP $DpVncPort$\r$\nКонфигурация: $APPDATA\Deskport\agent.json$\r$\nЖурнал работы: $APPDATA\Deskport\agent.log"
  ${EndIf}

  ; Запись в «Установленные приложения» Windows 10/11
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportAgent" "DisplayName" "Дескпорт Агент (${ARCH_LABEL})"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportAgent" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportAgent" "Publisher" "ОАО «Уралтрубпром»"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportAgent" "DisplayIcon" "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportAgent" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportAgent" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportAgent" "NoModify" 1
  WriteRegDWORD HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportAgent" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext all
  InitPluginsDir

  StrCpy $DpOutFile "$PLUGINSDIR\dp-uninst.txt"
  Delete "$DpOutFile"

  DetailPrint "Остановка и удаление службы Windows DeskportAgent..."
  nsExec::Exec '"$INSTDIR\deskport-agent.exe" --uninstall-service --out-file "$DpOutFile"'
  Pop $0
  Call un.DpPrintUTF16File
  Delete "$DpOutFile"
  Sleep 500

  Delete "$INSTDIR\deskport-agent.exe"
  Delete "$INSTDIR\agent.example.json"
  Delete "$INSTDIR\install-service.ps1"
  Delete "$INSTDIR\uninstall-service.ps1"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskportAgent"
SectionEnd
