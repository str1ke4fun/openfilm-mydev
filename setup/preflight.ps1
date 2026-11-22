#Requires -Version 5.1
<#
  Read-only readiness check for a custom OpenFilm delivery.

  Finds DeepSeek Harness (PATH first, then the DSH NEXT install), checks that its CLI runs, that the `acp` profile
  composes, and that it has providers and a default model. Optionally checks that OpenFilm is installed.

  It never writes the registry, PATH, files or environment, never installs anything, and never prints a secret: it
  reports only whether an `apiKeyEnv` variable is set, not its value.

    .\setup\preflight.ps1                  human readable
    .\setup\preflight.ps1 -Json            machine readable
    .\setup\preflight.ps1 -RequireHarness  exit non-zero unless the harness is ready
    .\setup\preflight.ps1 -RequireOpenFilm exit non-zero unless OpenFilm is installed

  Exit codes: 0 pass, 2 no harness, 3 harness CLI cannot run, 4 profile/providers/model incomplete,
              5 OpenFilm not installed, 6 unsupported OS or PowerShell.
#>
[CmdletBinding()]
param(
  [switch]$Json,
  [switch]$RequireHarness,
  [switch]$RequireOpenFilm
)

$ErrorActionPreference = 'Stop'

function Show-Report {
  param($Report, [switch]$Machine)
  if ($Machine) {
    $Report | ConvertTo-Json -Depth 8
  } else {
    Write-Output "OpenFilm preflight"
    Write-Output "  system:    $($Report.os) / PowerShell $($Report.powerShell)"
    Write-Output "  harness:   $($Report.harness.id) $(if ($Report.harness.found) { $Report.harness.cli } else { 'not found' })"
    if ($Report.harness.found) {
      Write-Output "  version:   $(if ($Report.harness.version) { $Report.harness.version } else { 'could not be read' })"
      Write-Output "  profile:   $($Report.harness.profilePath) ($($Report.harness.providers) providers)"
      Write-Output "  model:     $($Report.harness.defaultModel.provider) / $($Report.harness.defaultModel.model)"
      foreach ($entry in $Report.harness.apiKeyEnv) {
        Write-Output "  key:       $($entry.name) $(if ($entry.set) { 'is set' } else { 'is not set' })"
      }
    }
    Write-Output "  OpenFilm:  $(if ($Report.openfilm.installed) { $Report.openfilm.path } else { 'not installed' })"
    foreach ($warning in $Report.warnings) { Write-Output "  warning:   $warning" }
    Write-Output "  result:    $(if ($Report.ok) { 'ok' } else { 'not ready' })"
  }
}

$report = [ordered]@{
  ok       = $false
  os       = $(if ($env:OS) { $env:OS } else { 'unknown' })
  powerShell = $PSVersionTable.PSVersion.ToString()
  harness  = [ordered]@{
    id          = 'deepseek'
    found       = $false
    source      = $null
    cli         = $null
    version     = $null
    profile     = 'acp'
    profilePath = $null
    providers   = 0
    defaultModel = [ordered]@{ provider = $null; model = $null }
    apiKeyEnv   = @()
  }
  openfilm = [ordered]@{ installed = $false; path = $null }
  warnings = @()
}

$supported = ($PSVersionTable.PSVersion.Major -ge 5) -and ($env:OS -eq 'Windows_NT')
if (-not $supported) {
  $report.warnings += 'This check supports Windows with Windows PowerShell 5.1 or PowerShell 7.'
  Show-Report $report -Machine:$Json
  exit 6
}

# --- harness: where it is, without running anything yet ------------------------------------------------
$cli = $null
$source = $null
foreach ($name in @('dsh.exe', 'dsh.cmd', 'dsh')) {
  $found = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { $cli = $found.Source; $source = 'path'; break }
}
if (-not $cli) {
  $candidates = @(
    (Join-Path $env:APPDATA 'npm\dsh.cmd'),
    (Join-Path $env:APPDATA 'npm\dsh'),
    (Join-Path $env:LOCALAPPDATA 'Programs\DSH NEXT\resources\runtime\cli\bin\dsh.cmd')
  )
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) { $cli = $candidate; $source = 'app'; break }
  }
}
$report.harness.found = [bool]$cli
$report.harness.source = $source
$report.harness.cli = $cli
$report.harness.profilePath = Join-Path $env:USERPROFILE '.dsh\profiles\acp\cordis.patch.yml'

# --- harness: does its CLI run, and does the acp profile compose --------------------------------------
$cliOk = $false
$dumpText = $null
if ($cli) {
  try {
    $versionLines = & $cli --version 2>$null
    if ($LASTEXITCODE -eq 0) {
      $cliOk = $true
      if ($versionLines) { $report.harness.version = [string]($versionLines | Select-Object -First 1) }
    }
  } catch {
    $report.warnings += 'The harness CLI could not be run (`--version` failed).'
  }
}
if (-not $cliOk) { $report.warnings += 'The harness CLI is not usable; repair or choose another program.' }

if ($cliOk) {
  try {
    $dumpLines = & $cli --profile acp --dump-config 2>$null
    if ($LASTEXITCODE -eq 0 -and $dumpLines) { $dumpText = ($dumpLines -join "`n") }
  } catch {
    $report.warnings += '`--dump-config` failed; the profile may be incomplete.'
  }
}

if ($dumpText) {
  # Provider ids are the keys one level under `providers:`. Counting by indentation keeps this read-only and
  # dependency-free (no YAML module is installed on a clean machine).
  $providerIds = @()
  $inProviders = $false
  $baseIndent = -1
  foreach ($line in ($dumpText -split "\r?\n")) {
    if (-not $inProviders) {
      if ($line -match '^(\s*)providers:\s*$') { $inProviders = $true; $baseIndent = $Matches[1].Length }
      continue
    }
    if ($line.Trim() -eq '') { continue }
    $indent = $line.Length - $line.TrimStart().Length
    if ($indent -le $baseIndent) { $inProviders = $false; continue }
    if ($indent -eq ($baseIndent + 2) -and $line -match '^\s*([A-Za-z0-9][A-Za-z0-9._-]*):\s*$') { $providerIds += $Matches[1] }
  }
  $report.harness.providers = $providerIds.Count

  # Only the name of an apiKeyEnv and whether the variable is set: never its value.
  $names = [regex]::Matches($dumpText, '(?m)apiKeyEnv:\s*([A-Za-z_][A-Za-z0-9_]*)') | ForEach-Object { $_.Groups[1].Value }
  $unique = @($names | Select-Object -Unique)
  $report.harness.apiKeyEnv = @($unique | ForEach-Object {
    [ordered]@{ name = $_; set = [bool]([Environment]::GetEnvironmentVariable($_)) }
  })

  $defaultBlock = [regex]::Match($dumpText, '(?ms)id:\s*agent-default-model.*?config:\s*\r?\n(?<body>(?:\s+.*(?:\r?\n|$))*)')
  if ($defaultBlock.Success) {
    $body = $defaultBlock.Groups['body'].Value
    if ($body -match 'provider:\s*([^\s]+)') { $report.harness.defaultModel.provider = $Matches[1] }
    if ($body -match 'model:\s*([^\s]+)') { $report.harness.defaultModel.model = $Matches[1] }
  }
}

$profileOk = [bool]($dumpText -and $report.harness.providers -gt 0 -and
  $report.harness.defaultModel.provider -and $report.harness.defaultModel.model)
if ($report.harness.found -and -not $profileOk) { $report.warnings += 'The acp profile has no provider or no default model.' }

# --- OpenFilm: the installer's own files, or the uninstall entry -------------------------------------
$openfilmPath = Join-Path $env:LOCALAPPDATA 'Programs\OpenFilm\OpenFilm.exe'
if (Test-Path -LiteralPath $openfilmPath) {
  $report.openfilm.installed = $true
  $report.openfilm.path = $openfilmPath
} else {
  $keys = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )
  foreach ($key in $keys) {
    $entry = Get-ItemProperty -Path $key -ErrorAction SilentlyContinue |
      Where-Object { $_.DisplayName -like 'OpenFilm*' } | Select-Object -First 1
    if ($entry) {
      $report.openfilm.installed = $true
      $report.openfilm.path = $(if ($entry.InstallLocation) { $entry.InstallLocation } else { $null })
      break
    }
  }
}

# --- the required conditions, and the documented exit codes ------------------------------------------
if ($RequireHarness -and -not $report.harness.found) {
  $report.warnings += 'Required harness was not found.'
  Show-Report $report -Machine:$Json
  exit 2
}
if ($RequireHarness -and -not $cliOk) {
  $report.warnings += 'Required harness CLI cannot run.'
  Show-Report $report -Machine:$Json
  exit 3
}
if ($RequireHarness -and -not $profileOk) {
  $report.warnings += 'Required harness profile, providers or default model are incomplete.'
  Show-Report $report -Machine:$Json
  exit 4
}
if ($RequireOpenFilm -and -not $report.openfilm.installed) {
  $report.warnings += 'Required OpenFilm installation was not found.'
  Show-Report $report -Machine:$Json
  exit 5
}

$report.ok = $true
Show-Report $report -Machine:$Json
exit 0
