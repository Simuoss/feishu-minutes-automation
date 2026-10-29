# 迁到另一台 Windows

把现在这台机器上的服务整包挪到另一台 Windows。公网域名、飞书应用、R2 桶都沿用，不新建。

当前跑法：

| 部分 | 现在怎么跑 | 拷文件夹会不会带上 |
|------|------------|--------------------|
| 后端 `python -m app.main`（7354） | 手开的终端，关窗口就停 | 不会自己启动 |
| 前端 `python frontend/serve.py`（7355） | 同上，并把 `/api` 反代到 7354 | 不会自己启动 |
| Cloudflare Tunnel | 本机服务 `Cloudflared`，启动类型是自动 | 不在项目目录里 |
| R2 | 后端按 `.env` 直连桶，没有单独进程 | 密钥在 `.env` 里，会一起走 |

公网入口是 `https://larkmeeting.simuoss.cn`：`/api*` → `127.0.0.1:7354`，其余 → `127.0.0.1:7355`。新机器端口不变的话，Cloudflare 控制台不用改主机名。

`data/` 大约 4GB（库加上已下载的会议）。停掉后端再拷，避免 SQLite 拷到一半。

## 不要拷的

- `.venv`。里面写死了这台机器的 Python 路径，换机器不能用。
- `__pycache__`、`.pytest_cache`。可有可无，省事就跳过。

`.env`、`data/`（含 `app.db`、`app.db-wal`、`app.db-shm`）、`models/` 都要带上。`.env` 不进 git，只存在于这份目录里；`models/` 同样不进 git，声纹模型在里面。业务阈值改过之后以数据库 `system_configs` 为准，所以必须连 `data/app.db` 一起走，不能只拷代码再让新库重新播种。

## 新机器先装环境

Python 用 3.12（这台是 3.12.9）。在项目根目录：

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
pip install sherpa-onnx
```

`sherpa-onnx` 不在 `requirements.txt` 里。不装的话纪要和飞书转写还能用，自建声纹会报模型不可用。

ffmpeg 单独装，`.env` 里写的是命令名 `ffmpeg` / `ffprobe`，装完要能在新终端里直接打出来：

```powershell
winget install --id Gyan.FFmpeg -e
ffmpeg -version
ffprobe -version
```

新开一个终端再试。当前终端的 PATH 可能还是装之前的。

## 先在新机器本机跑通

这时先别动隧道，公网仍指向旧机器。

```powershell
# 终端 1
.\.venv\Scripts\Activate.ps1
python -m app.main

# 终端 2
.\.venv\Scripts\Activate.ps1
python frontend/serve.py
```

浏览器打开 `http://127.0.0.1:7355`。用已有账号登录，打开一场已有会议，确认转写、纪要、配图都能出来。启动日志里应能看到模型分工，以及 R2 桶 CORS 那一行（失败只是警告，服务仍会起来）。

飞书长连接会随后端一起连上。**两台机器不要同时开着后端**，同一套应用会抢妙记事件。本机验证若和旧机器重叠，先把旧机器的后端停掉。

## 切公网

1. 旧机器停掉后端和前端（两个终端关掉即可）。确认没有残留：`netstat -ano | findstr ":7354 :7355"` 应为空。
2. 若切之前 `data/` 又有新下载，再把 `data/` 增量拷一次。后端已停，库是一致的。
3. 旧机器关掉隧道，并取消开机自启。不取消的话，旧电脑下次开机又会把域名抢回去。

```powershell
Stop-Service Cloudflared
Set-Service Cloudflared -StartupType Disabled
```

4. 新机器安装 cloudflared，并用**同一条隧道**的 token 注册服务。token 从 [Zero Trust → Networks → Tunnels](https://one.dash.cloudflare.com/) 里这条隧道的安装命令复制，不要从旧机器的服务配置里翻。

```powershell
winget install --id Cloudflare.cloudflared -e
& "C:\Program Files (x86)\cloudflared\cloudflared.exe" service install "<TOKEN>"
Start-Service Cloudflared
```

一条隧道同时只能有一个 cloudflared 在线。新机器 `Start-Service` 之后，旧机器必须已经停掉。

5. 新机器重新打开上面那两个终端。

控制台里的公网主机名已经指回环地址，端口仍是 7354 / 7355 就不用改。`.env` 里的 `FRONTEND_ORIGIN`、`API_PUBLIC_BASE`、飞书回调白名单也已经是这套域名加本机地址，都不用改。飞书开放平台不用重新登记。

## 切完核对

- `https://larkmeeting.simuoss.cn` 能打开，登录、打开会议、配图能加载（配图走 R2 签名地址）。
- 飞书妙记列表能拉出来。拉不出来多半是用户的飞书刷新令牌过期，在新机器上重新走一次飞书登录。
- 新机器重启后：`Cloudflared` 会自己起来；后端和前端**不会**，两个终端要重新开。需要开机自启的话再另做计划任务或服务，这次迁移不包含这一步。

## 旧机器留着时

目录可以留作备份，但不要再执行 `python -m app.main`，也不要把 `Cloudflared` 改回自动启动。两台同时连飞书或同时连同一条隧道，会互相抢事件、抢域名。
