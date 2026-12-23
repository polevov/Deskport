@echo off
setlocal EnableExtensions EnableDelayedExpansion

set "APP_DIR=%~dp0"
set "DATA_DIR=%ProgramData%\DeskportServer"
set "ENV_FILE=%DATA_DIR%\server.env"

if exist "%ENV_FILE%" (
  for /f "usebackq tokens=* delims=" %%L in ("%ENV_FILE%") do (
    set "LINE=%%L"
    if not "!LINE!"=="" if not "!LINE:~0,1!"=="#" (
      set "%%L"
    )
  )
)

set "NODE_ENV=production"
set "DESKPORT_DIST_DIR=%APP_DIR%dist"
cd /d "%APP_DIR%"

node.exe "%APP_DIR%server.cjs"
