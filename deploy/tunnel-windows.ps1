# 断线自动重连的 MySQL SSH 隧道（Windows 原生，不依赖 WSL）
#
# 用法：
#   1. 先确保 `ssh cjq.tencent "echo ok"` 能免密登录
#   2. 双击运行，或放到 shell:startup 里开机自启
#   3. 应用侧把 .env 的 HOST 改成 127.0.0.1、PORT 改成 13306
#
# 端口被占用时，把下面的 13306 和 .env 里的端口一起改掉。

$ErrorActionPreference = 'SilentlyContinue'

$ssh = Join-Path $env:WINDIR 'System32\OpenSSH\ssh.exe'
$localPort = 13306
$target = 'cjq.tencent'

while ($true) {
  Write-Host "$(Get-Date -Format 'HH:mm:ss') 建立隧道 127.0.0.1:$localPort → ${target}:3306"
  & $ssh -N `
    -o BatchMode=yes `
    -o ExitOnForwardFailure=yes `
    -o ServerAliveInterval=30 `
    -o ServerAliveCountMax=3 `
    -o TCPKeepAlive=yes `
    -o ConnectTimeout=10 `
    -L "127.0.0.1:${localPort}:127.0.0.1:3306" `
    $target
  Write-Host "$(Get-Date -Format 'HH:mm:ss') 隧道已断开，5 秒后重连"
  Start-Sleep -Seconds 5
}
