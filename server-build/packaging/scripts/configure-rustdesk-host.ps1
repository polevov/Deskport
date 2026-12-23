#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Configure RustDesk client for closed-contour Deskport Server (Windows x64/x86).

.DESCRIPTION
  - Sets ID/Relay/API servers and public key for Deskport.
  - Disables direct IP connections (direct-server = 'N') so all sessions pass deskport-hbbs RBAC.
  - With -UnattendedPassword: enables permanent-password unattended access without user popup.
  - With -RequireConfirm: requires interactive user approval on screen.
  - Pure ASCII script so Windows PowerShell 5.1 parses it cleanly without UTF-8 BOM issues.

.EXAMPLE
  .\configure-rustdesk-host.ps1 `
    -ServerHost "192.168.10.50" `
    -RelayHost "192.168.10.50" `
    -ApiServer "http://192.168.10.50:3030" `
    -Key "PUBLIC_KEY_FROM_id_ed25519_pub" `
    -UnattendedPassword "GroupStrongPassword!"

.EXAMPLE
  .\configure-rustdesk-host.ps1 `
    -ServerHost "192.168.10.50" `
    -ApiServer "http://192.168.10.50:3030" `
    -Key "PUBLIC_KEY_FROM_id_ed25519_pub" `
    -RequireConfirm
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$ServerHost,

  [Parameter(Mandatory = $false)]
  [string]$RelayHost = "",

  [switch]$NoRelay,

  [Parameter(Mandatory = $true)]
  [string]$ApiServer,

  [Parameter(Mandatory = $true)]
  [string]$Key,

  [Parameter(Mandatory = $false)]
  [string]$UnattendedPassword = "",

  [switch]$RequireConfirm,

  [switch]$AllowDirectIp
)

$ErrorActionPreference = "Stop"

if ($UnattendedPassword -and $RequireConfirm) {
  throw "Cannot specify both -UnattendedPassword and -RequireConfirm."
}

$resolvedRelay = if ($NoRelay) { "" } elseif ([string]::IsNullOrWhiteSpace($RelayHost)) { $ServerHost } else { $RelayHost }
$cleanApi = $ApiServer.TrimEnd("/")
$directVal = if ($AllowDirectIp) { "Y" } else { "N" }

$rustdeskExe = @(
  "$env:ProgramFiles\RustDesk\rustdesk.exe",
  "${env:ProgramFiles(x86)}\RustDesk\rustdesk.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $rustdeskExe) {
  throw "RustDesk client not found in Program Files. Install RustDesk first."
}

function Update-RustDeskToml {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path,
    [Parameter(Mandatory = $true)]
    [hashtable]$Options
  )

  $dir = Split-Path -Parent $Path
  if (-not (Test-Path $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }

  $lines = @()
  if (Test-Path $Path) {
    $lines = Get-Content -Path $Path -Encoding UTF8
  }
  if (-not $lines -or $lines.Count -eq 0) {
    $lines = @("[options]")
  }

  $seen = @{}
  foreach ($k in $Options.Keys) { $seen[$k] = $false }

  $out = New-Object System.Collections.Generic.List[string]
  $inOptions = $false
  $hasOptions = $false

  foreach ($line in $lines) {
    if ($line -match '^\[.*\]') {
      if ($inOptions) {
        foreach ($k in $Options.Keys) {
          if (-not $seen[$k]) {
            $out.Add("$k = '$($Options[$k])'")
            $seen[$k] = $true
          }
        }
        $inOptions = $false
      }
      if ($line -match '^\[options\]') {
        $inOptions = $true
        $hasOptions = $true
      }
      $out.Add($line)
      continue
    }

    if ($inOptions) {
      $replaced = $false
      foreach ($k in $Options.Keys) {
        if ($line -match "^\s*$([regex]::Escape($k))\s*=") {
          $out.Add("$k = '$($Options[$k])'")
          $seen[$k] = $true
          $replaced = $true
          break
        }
      }
      if ($replaced) { continue }
    }

    $out.Add($line)
  }

  if (-not $hasOptions) {
    $out.Add("[options]")
  }
  foreach ($k in $Options.Keys) {
    if (-not $seen[$k]) {
      $out.Add("$k = '$($Options[$k])'")
      $seen[$k] = $true
    }
  }

  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllLines($Path, $out, $utf8NoBom)
}

$opts = @{
  "custom-rendezvous-server" = $ServerHost
  "relay-server"             = $resolvedRelay
  "api-server"               = $cleanApi
  "key"                      = $Key
  "direct-server"            = $directVal
}

if ($UnattendedPassword) {
  $opts["approve-mode"] = "password"
  $opts["verification-method"] = "use-permanent-password"
} elseif ($RequireConfirm) {
  $opts["approve-mode"] = "click"
  $opts["verification-method"] = "use-temporary-password"
}

$svc = Get-Service -Name "RustDesk" -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -eq "Running") {
  Write-Host "==> Stopping RustDesk service..."
  Stop-Service -Name "RustDesk" -Force
}

$serviceConfig = "C:\Windows\ServiceProfiles\LocalService\AppData\Roaming\RustDesk\config\RustDesk2.toml"
$userConfig = Join-Path $env:APPDATA "RustDesk\config\RustDesk2.toml"

Write-Host "==> Writing Deskport settings into RustDesk2.toml..."
Update-RustDeskToml -Path $serviceConfig -Options $opts
if ($userConfig -and ($userConfig -ne $serviceConfig)) {
  Update-RustDeskToml -Path $userConfig -Options $opts
}

if ($svc) {
  Write-Host "==> Starting RustDesk service..."
  Start-Service -Name "RustDesk"
  Start-Sleep -Seconds 2
}

if ($UnattendedPassword) {
  Write-Host "==> Setting permanent unattended password..."
  $proc = Start-Process -FilePath $rustdeskExe -ArgumentList @("--password", $UnattendedPassword) -Wait -PassThru -NoNewWindow
  if ($proc.ExitCode -ne 0) {
    throw "rustdesk.exe --password exited with code $($proc.ExitCode)"
  }
}

$relayDisplay = if ($resolvedRelay) { $resolvedRelay } else { "disabled" }

Write-Host "==> Done!"
Write-Host "    ID server:    $ServerHost"
Write-Host "    Relay server: $relayDisplay"
Write-Host "    API server:   $cleanApi"
Write-Host "    Direct IP:    $directVal"
if ($UnattendedPassword) {
  Write-Host "    Access mode:  permanent password without user popup (approve-mode=password)"
} elseif ($RequireConfirm) {
  Write-Host "    Access mode:  user confirmation required (approve-mode=click)"
}
