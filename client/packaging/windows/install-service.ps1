#Requires -RunAsAdministrator
param(
    [string]$InstallDir = "",
    [string]$ServerUrl = "",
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
$ExamplePath = Join-Path $SourceDir "agent.example.json"

$exampleCfg = $null
if (Test-Path $ExamplePath) {
    try {
        $exampleCfg = Get-Content -Raw -Encoding UTF8 $ExamplePath | ConvertFrom-Json
    } catch {}
}

$existingCfg = $null
if (Test-Path $ConfigPath) {
    try {
        $existingCfg = Get-Content -Raw -Encoding UTF8 $ConfigPath | ConvertFrom-Json
    } catch {}
}

$defaultUrl = if ($existingCfg -and $existingCfg.serverUrl) { [string]$existingCfg.serverUrl }
              elseif ($exampleCfg -and $exampleCfg.serverUrl) { [string]$exampleCfg.serverUrl }
              else { "https://deskport.corp.local" }
$defaultGroup = if ($existingCfg -and $null -ne $existingCfg.groupCode) { [string]$existingCfg.groupCode }
                elseif ($exampleCfg -and $null -ne $exampleCfg.groupCode) { [string]$exampleCfg.groupCode }
                else { "" }
$defaultPort = if ($existingCfg -and $existingCfg.vncPort) { [int]$existingCfg.vncPort }
               elseif ($exampleCfg -and $exampleCfg.vncPort) { [int]$exampleCfg.vncPort }
               else { 5950 }
$defaultCa = if ($existingCfg -and $existingCfg.caCertPath) { [string]$existingCfg.caCertPath }
             elseif ($exampleCfg -and $exampleCfg.caCertPath) { [string]$exampleCfg.caCertPath }
             else { "" }
$defaultInsecure = if ($existingCfg -and $null -ne $existingCfg.insecureSkipVerify) { [bool]$existingCfg.insecureSkipVerify }
                   elseif ($exampleCfg -and $null -ne $exampleCfg.insecureSkipVerify) { [bool]$exampleCfg.insecureSkipVerify }
                   else { $false }

$effectiveInsecure = if ($PSBoundParameters.ContainsKey("InsecureSkipVerify")) { [bool]$InsecureSkipVerify } else { $defaultInsecure }

if (-not $NonInteractive) {
    if (-not $ServerUrl) {
        $entered = Read-Host "Адрес сервера Дескпорт [$defaultUrl]"
        $ServerUrl = if ([string]::IsNullOrWhiteSpace($entered)) { $defaultUrl } else { $entered.Trim() }
    }

    if (-not $PSBoundParameters.ContainsKey("GroupCode")) {
        $groupPrompt = if ($defaultGroup) { "Код группы компьютеров [$defaultGroup]" } else { "Код группы компьютеров (необязательно)" }
        $enteredGroup = Read-Host $groupPrompt
        if (-not [string]::IsNullOrWhiteSpace($enteredGroup)) {
            $GroupCode = $enteredGroup.Trim()
        } elseif ($defaultGroup) {
            $GroupCode = $defaultGroup
        }
    }

    if ($VncPort -le 0) {
        $enteredPort = Read-Host "Порт VNC (TCP) [$defaultPort]"
        if ([string]::IsNullOrWhiteSpace($enteredPort)) {
            $VncPort = $defaultPort
        } elseif ($enteredPort.Trim() -match '^\d+$') {
            $VncPort = [int]$enteredPort.Trim()
        } else {
            $VncPort = $defaultPort
        }
    }

    if (-not $PSBoundParameters.ContainsKey("InsecureSkipVerify")) {
        $defAns = if ($defaultInsecure) { "y" } else { "n" }
        $enteredInsecure = Read-Host "Пропускать проверку TLS-сертификата (y/n) [$defAns]"
        if (-not [string]::IsNullOrWhiteSpace($enteredInsecure)) {
            $effectiveInsecure = $enteredInsecure.Trim().ToLowerInvariant() -in @("y", "yes", "1", "true", "д", "да")
        }
    }
} else {
    if (-not $ServerUrl) { $ServerUrl = $defaultUrl }
    if (-not $PSBoundParameters.ContainsKey("GroupCode")) { $GroupCode = $defaultGroup }
    if ($VncPort -le 0) { $VncPort = $defaultPort }
}

if (-not $CaCertPath -and $defaultCa) {
    $CaCertPath = $defaultCa
}

if (-not $SkipServerCheck -and $ServerUrl) {
    $checkArgs = @("--check-server", "--server", $ServerUrl)
    if ($CaCertPath) { $checkArgs += @("--ca-cert", $CaCertPath) }
    $checkArgs += if ($effectiveInsecure) { "--insecure=true" } else { "--insecure=false" }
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
if ($PSBoundParameters.ContainsKey("GroupCode") -or $GroupCode) { $installArgs += @("--group", $GroupCode) }
if ($VncPort -ge 1 -and $VncPort -le 65535) { $installArgs += @("--port", "$VncPort") }
if ($CaCertPath) { $installArgs += @("--ca-cert", $CaCertPath) }
$installArgs += if ($effectiveInsecure) { "--insecure=true" } else { "--insecure=false" }

& $ExePath @installArgs
if ($LASTEXITCODE -ne 0) {
    throw "Ошибка установки службы DeskportAgent (код $LASTEXITCODE)"
}
