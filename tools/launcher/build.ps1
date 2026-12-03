# Rebuild OpenFilmLauncher.exe from branch_launcher.py.
# Usage: powershell -ExecutionPolicy Bypass -File build.ps1
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

# The icon comes from the OpenFilm checkout; launcher.json's "repo" wins when present.
# tools/launcher sits two levels below the repository root.
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$configPath = Join-Path $PSScriptRoot 'launcher.json'
if (Test-Path -LiteralPath $configPath) {
    # UTF8: Windows PowerShell 5.1 reads a UTF-8 file as ANSI otherwise, and a
    # Chinese project name in launcher.json breaks ConvertFrom-Json.
    $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($config.repo) { $repo = $config.repo }
}

python -m pip install --user --quiet pyinstaller

$buildArgs = @(
    '-m', 'PyInstaller',
    '--noconfirm', '--clean', '--onefile', '--windowed',
    '--name', 'OpenFilmLauncher'
)
$icon = Join-Path $repo 'apps\desktop\build\icon.ico'
if (Test-Path -LiteralPath $icon) {
    $buildArgs += @('--icon', $icon, '--add-data', "$icon;.")
}
$buildArgs += 'branch_launcher.py'

python @buildArgs
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed with exit code $LASTEXITCODE" }

Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'dist\OpenFilmLauncher.exe') `
          -Destination (Join-Path $PSScriptRoot 'OpenFilmLauncher.exe') -Force
Write-Host "Built $PSScriptRoot\OpenFilmLauncher.exe"
