#Requires -RunAsAdministrator
param(
    [string]$InstallDir = "",
    [string]$ServerUrl = "",
    [string]$Token = "",
    [string]$GroupCode = "",
    [int]$VncPort = 0,
    [string]$CaCertPath = "",
    [switch]$InsecureSkipVerify,
    [switch]$SkipServerCheck,
    [switch]$NonInteractive
)

$ErrorActionPreference = "Stop"

if (-not $InstallDir) {
    $InstallDir = Join-Path $env:ProgramFiles "Deskport"
}
$DataDir = Join-Path $env:ProgramData "Deskport"
$SourceDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BinaryName = "deskport-agent.exe"
$SrcBin = Join-Path $SourceDir $BinaryName
if (-not (Test-Path $SrcBin)) {
    throw "Не найден исполняемый файл: $SrcBin"
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null

$ExePath = [System.IO.Path]::GetFullPath((Join-Path $InstallDir $BinaryName))
$SrcFull = (Resolve-Path $SrcBin).Path
$ConfigPath = Join-Path $DataDir "agent.json"

if (-not $NonInteractive) {
    $existingCfg = $null
    if (Test-Path $ConfigPath) {
        try {
            $existingCfg = Get-Content -Raw -Encoding UTF8 $ConfigPath | ConvertFrom-Json
        } catch {}
    }

    if (-not $ServerUrl) {
        $defaultUrl = if ($existingCfg -and $existingCfg.serverUrl) { [string]$existingCfg.serverUrl } else { "https://deskport.corp.local" }
        $entered = Read-Host "Адрес сервера Дескпорт [$defaultUrl]"
        $ServerUrl = if ([string]::IsNullOrWhiteSpace($entered)) { $defaultUrl } else { $entered.Trim() }
    }

    if (-not $Token) {
        $hint = if ($existingCfg -and $existingCfg.enrollmentToken) { "Enter — оставить текущий" } else { "можно оставить пустым" }
        $enteredToken = Read-Host "Токен AGENT_ENROLLMENT_TOKEN ($hint)"
        if (-not [string]::IsNullOrWhiteSpace($enteredToken)) {
            $Token = $enteredToken.Trim()
        }
    }

    if (-not $GroupCode) {
        $defaultGroup = if ($existingCfg -and $existingCfg.groupCode) { [string]$existingCfg.groupCode } else { "" }
        $groupPrompt = if ($defaultGroup) { "Код группы компьютеров [$defaultGroup]" } else { "Код группы компьютеров (необязательно)" }
        $enteredGroup = Read-Host $groupPrompt
        if (-not [string]::IsNullOrWhiteSpace($enteredGroup)) {
            $GroupCode = $enteredGroup.Trim()
        } elseif ($defaultGroup) {
            $GroupCode = $defaultGroup
        }
    }
}

if (-not $SkipServerCheck -and $ServerUrl) {
    $checkArgs = @("--check-server", "--server", $ServerUrl)
    if ($Token) { $checkArgs += @("--token", $Token) }
    if ($CaCertPath) { $checkArgs += @("--ca-cert", $CaCertPath) }
    if ($InsecureSkipVerify) { $checkArgs += "--insecure" }
    & $SrcFull @checkArgs
    if ($LASTEXITCODE -ne 0) {
        Write-Warning "Сервер вернул ошибку при проверке (код $LASTEXITCODE). Продолжаем установку службы."
    }
}

# Останавливаем старую службу перед заменой файла
if ($SrcFull.ToLowerInvariant() -ne $ExePath.ToLowerInvariant()) {
    & sc.exe stop DeskportAgent | Out-Null
    Start-Sleep -Seconds 1
    Copy-Item -Force $SrcFull $ExePath
}

$installArgs = @("--install-service", "--config", $ConfigPath)
if ($ServerUrl) { $installArgs += @("--server", $ServerUrl) }
if ($Token) { $installArgs += @("--token", $Token) }
if ($GroupCode) { $installArgs += @("--group", $GroupCode) }
if ($VncPort -ge 1 -and $VncPort -le 65535) { $installArgs += @("--port", "$VncPort") }
if ($CaCertPath) { $installArgs += @("--ca-cert", $CaCertPath) }
if ($InsecureSkipVerify) { $installArgs += "--insecure" }

& $ExePath @installArgs
if ($LASTEXITCODE -ne 0) {
    throw "Ошибка установки службы DeskportAgent (код $LASTEXITCODE)"
}
