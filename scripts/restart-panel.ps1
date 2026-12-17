# Rebuild and restart the local panel on 127.0.0.1:51730.
# ASCII only: PowerShell 5.1 reads BOM-less files as ANSI.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\restart-panel.ps1
#   ... -NoBuild

param(
  [int]$Port = 51730,
  [switch]$NoBuild
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not $NoBuild) {
  $npm = (Get-Command npm.cmd -ErrorAction Stop).Source
  Write-Output ("building: npm run build")
  & $npm run build
  if ($LASTEXITCODE -ne 0) { throw ("npm run build failed with exit code {0}" -f $LASTEXITCODE) }
}

$listen = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
foreach ($c in $listen) {
  $procId = [int]$c.OwningProcess
  if (-not $procId -or $procId -eq $PID) { continue }
  $proc = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $procId) -ErrorAction SilentlyContinue
  if (-not $proc) { continue }
  $cmd = [string]$proc.CommandLine
  if ($proc.Name -ieq 'node.exe' -and $cmd -match 'dist[\\/]index\.js') {
    Write-Output ("stopping old panel pid={0}" -f $procId)
    Stop-Process -Id $procId -Force
  } else {
    throw ("port {0} is held by unexpected process {1} (pid {2}): {3}" -f $Port, $proc.Name, $procId, $cmd)
  }
}
Start-Sleep -Seconds 1

$node = (Get-Command node.exe -ErrorAction Stop).Source
$entry = Join-Path $root 'dist\index.js'
if (-not (Test-Path -LiteralPath $entry)) { throw "missing entry: $entry" }
$vbs = Join-Path $PSScriptRoot 'run-hidden.vbs'
$argLine = '//B //Nologo "{0}" "{1}" --disable-warning=ExperimentalWarning "{2}" --no-open' -f $vbs, $node, $entry
Start-Process -FilePath 'wscript.exe' -ArgumentList $argLine -WorkingDirectory $root -WindowStyle Hidden

$deadline = (Get-Date).AddSeconds(60)
$up = $false
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 1
  $up = [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
  if ($up) { break }
}
if (-not $up) { throw ("panel did not listen on 127.0.0.1:{0} within 60s" -f $Port) }

$status = $null
try {
  $r = Invoke-WebRequest -Uri ("http://127.0.0.1:{0}/" -f $Port) -UseBasicParsing -TimeoutSec 5
  $status = $r.StatusCode
} catch { }
if ($status) {
  Write-Output ("panel up on 127.0.0.1:{0} (HTTP {1})" -f $Port, $status)
} else {
  Write-Output ("panel listening on 127.0.0.1:{0}" -f $Port)
}
