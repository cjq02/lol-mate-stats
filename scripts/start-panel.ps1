# Start the lol-mate-stats panel (127.0.0.1:51730) without rebuilding dist.
# Delegates to restart-panel.ps1 -NoBuild so launch/port checks stay in one place.
# ASCII only: PowerShell 5.1 reads BOM-less files as ANSI.

param([int]$Port = 51730)

$ErrorActionPreference = 'Stop'
$restart = Join-Path $PSScriptRoot 'restart-panel.ps1'
& $restart -Port $Port -NoBuild
exit 0
