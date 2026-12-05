# Astronomos uninstaller
#
# For portable / unpacked installs. If you used the NSIS installer, prefer
# Settings > Uninstall in the app, or Windows Settings / Control Panel.
#
# Keeps: ~/.astronomos/ (providers.json and credentials.json)
# Removes: running processes, shortcuts, registry uninstall entries
#
# Usage: powershell -ExecutionPolicy Bypass -File uninstall.ps1
# Note: kept ASCII-only so Windows PowerShell 5.1 reads it correctly.

$ErrorActionPreference = 'SilentlyContinue'
$appName = 'Astronomos'

Write-Host '=== Astronomos uninstall ===' -ForegroundColor Yellow

# 1) Stop running instances
Get-Process -Name $appName -ErrorAction SilentlyContinue | ForEach-Object {
  Write-Host "Stopping process: $($_.Id)"
  Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
}

# 2) Prefer the NSIS uninstaller when present
$uninstaller = Join-Path $PSScriptRoot 'Uninstall Astronomos.exe'
if (-not (Test-Path $uninstaller)) {
  $uninstaller = Join-Path $PSScriptRoot 'uninstall.exe'
}
if (Test-Path $uninstaller) {
  Write-Host "Running: $uninstaller" -ForegroundColor Cyan
  Start-Process -FilePath $uninstaller -Wait -ErrorAction SilentlyContinue
  Write-Host 'Done.' -ForegroundColor Green
  exit 0
}

# 3) Portable: remove shortcuts
$desktop = [Environment]::GetFolderPath('Desktop')
$startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
foreach ($dir in @($desktop, $startMenu)) {
  Get-ChildItem -Path $dir -Filter "*$appName*.lnk" -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Host "Removing shortcut: $($_.FullName)"
    Remove-Item $_.FullName -Force -ErrorAction SilentlyContinue
  }
}

# 4) Remove registry uninstall entries matching this app only
$keys = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
)
foreach ($base in $keys) {
  Get-ChildItem -Path $base -ErrorAction SilentlyContinue | ForEach-Object {
    $props = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
    if ($props.DisplayName -eq $appName) {
      Write-Host "Removing registry key: $($_.PSPath)"
      Remove-Item $_.PSPath -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

# 5) Do not delete the script's own directory while it is running.
Write-Host ''
Write-Host 'Done. Portable builds: delete the program folder manually.' -ForegroundColor Green
Write-Host 'Config kept at: ~/.astronomos/' -ForegroundColor Green
