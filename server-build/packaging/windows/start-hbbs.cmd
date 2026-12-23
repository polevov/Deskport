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

set "DESKPORT_HTTP_PORT=%PORT%"
if not defined DESKPORT_HTTP_PORT set "DESKPORT_HTTP_PORT=3000"
set "PORT="
if not defined HBBS_PORT set "HBBS_PORT=21116"

if defined HBBS_ENFORCEMENT_SECRET (
  if not "!HBBS_ENFORCEMENT_SECRET!"=="" (
    if not defined DESKPORT_ENFORCEMENT_URL set "DESKPORT_ENFORCEMENT_URL=http://127.0.0.1:!DESKPORT_HTTP_PORT!/api/internal/authorize-session"
    if not defined DESKPORT_ENFORCEMENT_MODE set "DESKPORT_ENFORCEMENT_MODE=enforce"
    if not defined DESKPORT_ENFORCEMENT_TIMEOUT_MS set "DESKPORT_ENFORCEMENT_TIMEOUT_MS=3000"
  )
)

if defined RELAY_DATA_DIR (
  if not "!RELAY_DATA_DIR:~0,1!"=="/" (
    set "RELAY_DIR=!RELAY_DATA_DIR!"
  )
)

if not exist "%RELAY_DIR%" mkdir "%RELAY_DIR%"
cd /d "%RELAY_DIR%"

set "ARGS=-p !HBBS_PORT!"
if not defined RELAY_ENABLED set "RELAY_ENABLED=true"
if /I not "!RELAY_ENABLED!"=="false" if not "!RELAY_ENABLED!"=="0" (
  if defined RELAY_PUBLIC_HOST (
    if not "!RELAY_PUBLIC_HOST!"=="" (
      set "ARGS=!ARGS! -r !RELAY_PUBLIC_HOST!"
    )
  )
)

if not defined RELAY_REQUIRE_KEY set "RELAY_REQUIRE_KEY=true"
if /I not "!RELAY_REQUIRE_KEY!"=="false" if not "!RELAY_REQUIRE_KEY!"=="0" (
  set "ARGS=!ARGS! -k _"
)

"%APP_DIR%bin\hbbs.exe" !ARGS!
