#Requires -RunAsAdministrator
param(
    [string]$SqlHost = "",
    [string]$SqlDbName = "",
    [string]$SqlUser = "",
    [string]$SqlPassword = "",
    [string]$AgentToken = "",
    [string]$RelayPublicHost = "",
    [int]$Port = 3000
)

$ErrorActionPreference = "Stop"

if (-not [Environment]::Is64BitOperatingSystem) {
    throw "Серверная часть Дескпорт поддерживает только 64-разрядную ОС Windows (x64)."
}

$NodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    Write-Warning "Node.js 22 LTS (x64) не найден в PATH. Установите Node.js x64 перед запуском службы."
}

$InstallDir = Join-Path $env:ProgramFiles "Deskport Server"
$DataDir = Join-Path $env:ProgramData "DeskportServer"
$RelayDir = Join-Path $DataDir "relay"
$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
New-Item -ItemType Directory -Force -Path $RelayDir | Out-Null

# Копирование артефактов сервера (если запускается из распакованного ZIP)
if ((Resolve-Path $SourceDir).Path -ne (Resolve-Path $InstallDir).Path) {
    Copy-Item -Force (Join-Path $SourceDir "server.cjs") (Join-Path $InstallDir "server.cjs")
    Copy-Item -Force (Join-Path $SourceDir "start-server.cmd") (Join-Path $InstallDir "start-server.cmd")
    Copy-Item -Force (Join-Path $SourceDir "start-hbbs.cmd") (Join-Path $InstallDir "start-hbbs.cmd")
    Copy-Item -Force (Join-Path $SourceDir "start-hbbr.cmd") (Join-Path $InstallDir "start-hbbr.cmd")
    Copy-Item -Force (Join-Path $SourceDir "server.env.example") (Join-Path $InstallDir "server.env.example")
    Copy-Item -Force -Recurse (Join-Path $SourceDir "dist") (Join-Path $InstallDir "dist")
    Copy-Item -Force -Recurse (Join-Path $SourceDir "db") (Join-Path $InstallDir "db")
    if (Test-Path (Join-Path $SourceDir "bin")) {
        Copy-Item -Force -Recurse (Join-Path $SourceDir "bin") (Join-Path $InstallDir "bin")
    }
}

$EnvPath = Join-Path $DataDir "server.env"
if (-not (Test-Path $EnvPath)) {
    Copy-Item (Join-Path $InstallDir "server.env.example") $EnvPath
}

if ($SqlHost -or $SqlDbName -or $SqlUser -or $SqlPassword -or $AgentToken -or $RelayPublicHost -or $Port -ne 3000) {
    $lines = Get-Content -Encoding UTF8 $EnvPath
    $updates = @{
        "PORT" = "$Port"
    }
    if ($SqlHost)         { $updates["SQL_HOST"] = $SqlHost }
    if ($SqlDbName)       { $updates["SQL_DB_NAME"] = $SqlDbName }
    if ($SqlUser)         { $updates["SQL_USER"] = $SqlUser }
    if ($SqlPassword)     { $updates["SQL_PASSWORD"] = $SqlPassword }
    if ($AgentToken)      { $updates["AGENT_ENROLLMENT_TOKEN"] = $AgentToken }
    if ($RelayPublicHost) { $updates["RELAY_PUBLIC_HOST"] = $RelayPublicHost }

    $newLines = foreach ($line in $lines) {
        $replaced = $false
        foreach ($key in $updates.Keys) {
            if ($line -match "^$key=") {
                "$key=$($updates[$key])"
                $replaced = $true
                break
            }
        }
        if (-not $replaced) { $line }
    }
    $newLines | Set-Content -Encoding UTF8 $EnvPath
}

function Register-DeskportTask {
    param(
        [string]$Name,
        [string]$ScriptFile
    )
    $CmdPath = Join-Path $InstallDir $ScriptFile
    $Action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$CmdPath`"" -WorkingDirectory $InstallDir
    $Trigger = New-ScheduledTaskTrigger -AtStartup
    $Principal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
    $Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)

    if (Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $Name -Confirm:$false
    }
    Register-ScheduledTask -TaskName $Name -Action $Action -Trigger $Trigger -Principal $Principal -Settings $Settings | Out-Null
}

Register-DeskportTask -Name "DeskportServer" -ScriptFile "start-server.cmd"

if (Test-Path (Join-Path $InstallDir "bin\hbbs.exe")) {
    Register-DeskportTask -Name "DeskportHbbs" -ScriptFile "start-hbbs.cmd"
    Register-DeskportTask -Name "DeskportHbbr" -ScriptFile "start-hbbr.cmd"
    Start-ScheduledTask -TaskName "DeskportHbbs" -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1
    Start-ScheduledTask -TaskName "DeskportHbbr" -ErrorAction SilentlyContinue
}

Write-Host "Серверная часть Дескпорт (x64 + hbbs/hbbr) установлена в: $InstallDir"
Write-Host "Конфигурация окружения: $EnvPath"
Write-Host "SQL-схема PostgreSQL:   $InstallDir\db\schema.sql"
Write-Host "Публичный ключ Relay:   $RelayDir\id_ed25519.pub"
Write-Host "После настройки PostgreSQL и server.env выполните: Start-ScheduledTask -TaskName DeskportServer"
