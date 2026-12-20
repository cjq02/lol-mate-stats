# 另一台机器接入 MySQL（SSH 隧道）

面板跑在另一台电脑上时，不需要把 MySQL 的 3306 开放到公网，用 SSH 隧道把服务器本机的 3306 映射到本机端口即可。

```
面板进程 ──► 127.0.0.1:13306 ──► SSH 隧道 ──► cjq.tencent:127.0.0.1:3306 ──► MySQL
```

多台机器可以同时各起一条隧道，互不影响；每条隧道就是一条普通 SSH 连接。

| 项 | 值 |
| --- | --- |
| SSH 别名 | `cjq.tencent`（`43.138.230.64`，`root`） |
| 本机端口 | `13306`（可改，改的话 `.env` 要一起改） |
| 远端地址 | `127.0.0.1:3306`（服务器上的 MySQL） |
| 数据库账号 | `lol_mate_user` / 库 `lol_mate_stats` |

---

## 1. 配置免密 SSH

隧道服务不能用交互式密码登录（`BatchMode=yes`），必须先配好密钥。

### 1.1 生成密钥（已有 `~/.ssh/id_ed25519` 就跳过）

```powershell
ssh-keygen -t ed25519 -C "lol-mate-stats"
```

### 1.2 把公钥传到服务器

Windows PowerShell：

```powershell
type $env:USERPROFILE\.ssh\id_ed25519.pub | ssh root@43.138.230.64 "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
```

macOS / Linux：

```bash
ssh-copy-id -i ~/.ssh/id_ed25519.pub root@43.138.230.64
```

### 1.3 配 SSH 别名

编辑 `~/.ssh/config`（Windows 是 `C:\Users\<你>\.ssh\config`），没有就新建：

```sshconfig
Host cjq.tencent
    HostName 43.138.230.64
    User root
    IdentityFile ~/.ssh/id_ed25519
    IdentitiesOnly yes
```

### 1.4 验证

```powershell
ssh -o BatchMode=yes cjq.tencent "echo ok"
```

输出 `ok` 才能继续，弹密码提示说明密钥没生效。

---

## 2. 起一条常驻隧道

三种方式任选一种，效果一样：本机 `127.0.0.1:13306` 转发到服务器 `127.0.0.1:3306`。

### 方式 A：Windows + WSL（推荐，与主机器一致）

需要 WSL2 + 一个启用了 systemd 的发行版（Ubuntu 22.04+/24.04）。

```bash
# 在 WSL 里执行
wsl -d Ubuntu-24.04
sudo nano /etc/wsl.conf      # 确认有 [boot] systemd=true，改完 wsl --shutdown 重进
```

复制仓库里的单元文件并启用：

```bash
cd /mnt/d/me/git/lol-mate-stats          # 换成你的仓库路径
mkdir -p ~/.config/systemd/user
cp deploy/lol-mate-mysql-tunnel.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now lol-mate-mysql-tunnel.service
systemctl --user status lol-mate-mysql-tunnel.service   # active (running)
ss -lntp | grep 13306                                   # LISTEN 127.0.0.1:13306
```

Windows 可以直接访问 WSL 里监听的 `127.0.0.1` 端口，所以面板照常跑在 Windows 上。

想让隧道在登录 Windows 后就自动起来（不用先打开 WSL 终端），注册一个「登录时运行」的计划任务。**必须用常驻命令托住 WSL**：`-- true` 会立刻退出，WSL 随之关闭，systemd 用户单元里的隧道也会跟着停，hostbook 就会看到 13306 时通时不通。

```powershell
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '//B //Nologo "D:\me\git\hostbook\scripts\run-hidden.vbs" wsl.exe -d Ubuntu-24.04 -u <你的WSL用户名> -- sleep infinity'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
Register-ScheduledTask -TaskName 'lol-mate-wsl' -Action $action -Trigger $trigger -Force
Start-ScheduledTask -TaskName 'lol-mate-wsl'
```

`wscript` + `run-hidden.vbs` 让 WSL 在隐藏控制台里常驻，不会弹可见窗口。`schtasks /create ... /sc onlogon` 在本机非管理员会话下会被拒绝，所以用 `Register-ScheduledTask`，不需要提权。如果任务已注册过，只执行最后一行 `Start-ScheduledTask` 即可。

### 方式 B：Windows 原生（不装 WSL）

Windows 上不再需要本项目专用的启动脚本：本机用
`D:\Me\Git\opencode-go-analysis\deploy\ssh-tunnels.ps1` 统一管理所有项目的转发，
配置在 `%LOCALAPPDATA%\ssh-tunnels\tunnels.json`：

```jsonc
{
  "hosts": [
    { "alias": "cjq.tencent", "forwards": [
        "127.0.0.1:3306:127.0.0.1:3306",    // opencode-go-analysis
        "127.0.0.1:13306:127.0.0.1:3306"    // 本项目
    ] }
  ]
}
```

一个「登录时」计划任务（任务名 `ssh-tunnels`）拉起它即可，断线自动退避重连，
新增项目只加一行、保存后自动生效。注册/验证/卸载命令见
`opencode-go-analysis/docs/second-machine.md` 的「方式 4」。

确认端口：

```powershell
Test-NetConnection 127.0.0.1 -Port 13306   # TcpTestSucceeded : True
Get-Content "$env:LOCALAPPDATA\ssh-tunnels\tunnel.log" -Tail 20
```

### 方式 C：macOS / Linux

```bash
brew install autossh   # macOS；Linux 用 apt install autossh
autossh -M 0 -N -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -L 127.0.0.1:13306:127.0.0.1:3306 cjq.tencent
```

常驻可以写成 systemd 用户服务（Linux）或 LaunchAgent（macOS），参数和 `deploy/lol-mate-mysql-tunnel.service` 一致。

---

## 3. 配置 `.env`

把 `.env.example` 复制成 `.env`，数据库部分改成走隧道：

```dotenv
LOL_MATE_MYSQL_HOST=127.0.0.1
LOL_MATE_MYSQL_PORT=13306
LOL_MATE_MYSQL_USER=lol_mate_user
LOL_MATE_MYSQL_PASSWORD=找管理员要
LOL_MATE_MYSQL_DATABASE=lol_mate_stats
```

**不要设置 `LOL_MATE_MYSQL_SSL=1`。** 隧道已经加密，再套一层 MySQL TLS 只会增加开销；直连公网时才需要它。

`.env` 在 `.gitignore` 里，不要提交。

---

## 4. 验证

```powershell
# 1. 端口是否在监听（隧道进程正常）
Get-NetTCPConnection -LocalPort 13306 -State Listen

# 2. 应用能否连上库（会打印 用户@主机:端口/库 和是否可用）
npm run doctor
```

`npm run doctor` 里「数据库」这一行显示 `✔` 并且后面是 `lol_mate_user@127.0.0.1:13306/lol_mate_stats` 就通了。

如果机器上有 mysql 客户端，也可以直接试：

```bash
mysql -h 127.0.0.1 -P 13306 -u lol_mate_user -p -e "SELECT COUNT(*) FROM lol_mate_stats.matches"
```

最后启动面板，打开「我的战绩」，能看到历史对局就说明整条链路正常。

---

## 5. 排错

| 现象 | 原因 / 处理 |
| --- | --- |
| `ssh: Permission denied (publickey)` | 公钥没加到服务器的 `authorized_keys`，或 `User` 写错（这里是 `root`） |
| `bind: Address already in use` / `ExitOnForwardFailure` 退出 | 本机 13306 已被占用（例如另一条隧道），换个端口，`.env` 一起改 |
| 隧道起来了但 `npm run doctor` 数据库打叉 | `.env` 的 `HOST`/`PORT` 没改成 `127.0.0.1`/`13306`，或者改完没重启面板 |
| 重启电脑后连不上 | WSL 没启动 / 计划任务没生效；先手动 `wsl -d Ubuntu-24.04 -- true` 再试 |
| 隧道过一会儿就断 | SSH 保活参数没生效；确认命令行带了 `ServerAliveInterval=30 ServerAliveCountMax=3` |
| 面板打开战绩明显变慢 | 隧道每条查询多一个 RTT（实测约 31ms → 61ms），属于正常现象 |
| `Too many connections` | 多台机器各自持有一个 8 连接池，MySQL `max_connections` 不够就调大 |
| 防火墙删掉 3306 后连不上，但隧道显示正常 | 应用还在用公网 IP 直连；检查 `.env` 是不是 `127.0.0.1:13306` |

---

## 6. 服务器防火墙

服务器（腾讯云轻量应用服务器 `/ cjq.tencent`）控制台 →「防火墙」里**不要放行 3306**，只保留 `22`（SSH，隧道依赖它）和对外提供服务的端口（80/443 等）。

| 做法 | 适用 | 操作 |
| --- | --- | --- |
| 删除 3306 规则（推荐） | 所有机器都走隧道 | 勾选 `MySQL (3306)` → 删除，即时生效 |
| 来源改成固定 IP | 还有机器要直连 | 编辑规则，把「全部IPv4地址」换成 `x.x.x.x/32` |

删除前先在每台机器上确认走的是隧道（`npm run doctor` 里「数据库」显示 `127.0.0.1:13306`），删完用 `Test-NetConnection 43.138.230.64 -Port 3306` 验证直连已不通，面板仍能读到历史战绩。

## 7. 注意

- **不要把 3306 再开回公网**：所有机器都走隧道后，MySQL 可以只监听 `127.0.0.1`。
- **别用 root 直连 MySQL**：`lol_mate_user` 只对这个库有权限，够用。
- **私钥别外传**：`~/.ssh/id_ed25519` 等同于服务器 root 登录权限。
- **端口一致性**：`deploy/lol-mate-mysql-tunnel.service` 里的 `13306`、`.env` 的 `LOL_MATE_MYSQL_PORT`、排错时的客户端命令必须一致。
