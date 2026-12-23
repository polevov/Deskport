@echo off
setlocal EnableExtensions EnableDelayedExpansion

set "APP_DIR=%~dp0"
set "DATA_DIR=%ProgramData%\DeskportServer"
set "ENV_FILE=%DATA_DIR%\server.env"
set "RELAY_DIR=%DATA_DIR%\relay"

if exist "%ENV_FILE%" (
  for /f "usebackq tokens=* delims=" %%L in ("%ENV_FILE%") do (
    set "LINE=%%L"
    if not "!LINE!"=="" if not "!LINE:~0,1!"=="#" (
      set "%%L"
    )
  )
)

set "PORT="
if not defined HBBR_PORT set "HBBR_PORT=21117"

if not defined RELAY_ENABLED set "RELAY_ENABLED=true"
if /I "!RELAY_ENABLED!"=="false" (
  echo deskport-hbbr: RELAY_ENABLED=false ^(strict P2P mode, relay disabled^).
  exit /b 0
)
if "!RELAY_ENABLED!"=="0" (
  echo deskport-hbbr: RELAY_ENABLED=0 ^(strict P2P mode, relay disabled^).
  exit /b 0
)

if defined RELAY_DATA_DIR (
  if not "!RELAY_DATA_DIR:~0,1!"=="/" (
    set "RELAY_DIR=!RELAY_DATA_DIR!"
  )
)

if not exist "%RELAY_DIR%" mkdir "%RELAY_DIR%"
cd /d "%RELAY_DIR%"

REM Подождать до 5 секунд генерацию id_ed25519 службой hbbs при первом запуске
for /L %%I in (1,1,5) do (
  if not exist "%RELAY_DIR%\id_ed25519" (
    timeout /t 1 /nobreak >nul
  )
)

set "ARGS=-p !HBBR_PORT!"
if not defined RELAY_REQUIRE_KEY set "RELAY_REQUIRE_KEY=true"
if /I not "!RELAY_REQUIRE_KEY!"=="false" if not "!RELAY_REQUIRE_KEY!"=="0" (
  set "ARGS=!ARGS! -k _"
)

"%APP_DIR%bin\hbbr.exe" !ARGS!
