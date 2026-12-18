# Stop the lol-mate-stats panel listening on 127.0.0.1:51730.
# ASCII only: PowerShell 5.1 reads BOM-less files as ANSI.

param([int]$Port = 51730)

$ErrorActionPreference = 'Continue'
$listen = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if (-not $listen) {
  Write-Output ("panel is not listening on 127.0.0.1:{0}" -f $Port)
  exit 0
}

foreach ($c in @($listen)) {
  if (-not $c) { continue }
  $procId = [int]$c.OwningProcess
  if (-not $procId -or $procId -eq $PID) { continue }
  $proc = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $procId) -ErrorAction SilentlyContinue
  if ($proc -and $proc.Name -ieq 'node.exe' -and [string]$proc.CommandLine -match 'dist[\\/]index\.js') {
    Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    Write-Output ("stopped panel pid={0}" -f $procId)
  } else {
    $name = if ($proc) { $proc.Name } else { 'unknown' }
    Write-Output ("port {0} held by unexpected process {1} (pid {2})" -f $Port, $name, $procId)
    exit 1
  }
}

$deadline = (Get-Date).AddSeconds(10)
while ((Get-Date) -lt $deadline) {
  if (-not (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
    Write-Output ("panel stopped (port {0} closed)" -f $Port)
    exit 0
  }
  Start-Sleep -Milliseconds 500
}
throw ("panel port {0} is still listening after stop" -f $Port)
