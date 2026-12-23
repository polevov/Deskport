#Requires -RunAsAdministrator
param(
    [string]$InstallDir = ""
)

$ErrorActionPreference = "Stop"

if (-not $InstallDir) {
    $InstallDir = Join-Path $env:ProgramFiles "Deskport"
}
$ExePath = Join-Path $InstallDir "deskport-agent.exe"
if (Test-Path $ExePath) {
    & $ExePath --uninstall-service
} else {
    & sc.exe stop DeskportAgent | Out-Null
    & sc.exe delete DeskportAgent | Out-Null
    & netsh.exe advfirewall firewall delete rule name="Deskport VNC Agent" | Out-Null
}

if (Test-Path $InstallDir) {
    Remove-Item -Recurse -Force $InstallDir -ErrorAction SilentlyContinue
}
Write-Host "Служба DeskportAgent удалена. Конфигурация в $env:ProgramData\Deskport сохранена."
