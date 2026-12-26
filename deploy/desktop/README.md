# 桌面入口（Chrome App）

把仓库以 **systemd --user 服务 + 原生桌面入口 + Chrome 独立窗口** 的方式装到当前桌面会话，不需要 Electron，也不需要 sudo。配置（`config/`）和运行时数据（`var/`）始终留在仓库内。

## 组成

| 文件 | 安装位置 | 作用 |
| --- | --- | --- |
| `opencode-qq` | `~/.local/bin/opencode-qq`（软链） | 启停 bridge、打开/聚焦窗口、日志、诊断、重建、安装 |
| `opencode-qq.desktop` | `~/.local/share/applications/` | 应用列表入口（OpenCode QQ） |
| `opencode-qq.svg` | `~/.local/share/icons/hicolor/scalable/apps/` | 应用图标 |
| `install.sh` | 仓库内 | 安装上述文件并调用现有 `service install` 写入 bridge unit |

bridge 的 systemd user unit 由 `node dist/main.js service install --config <root>/config/config.yaml --no-linger` 生成，只管理 `opencode-qq.service`，不会创建/清理 OpenCode 或 NapCat 的 unit/容器。

## 安装

```bash
pnpm build
bash deploy/desktop/install.sh
```

然后：

```bash
opencode-qq status
opencode-qq doctor
opencode-qq open
```

`install.sh` 会校验 `dist/main.js`、`dist/webui/index.html`、`config/config.yaml`，安装桌面文件/CLI 软链，并启动 `opencode-qq.service`。之后点击桌面「OpenCode QQ」或执行 `opencode-qq open` 即可打开管理台独立窗口。

卸载：

```bash
bash deploy/desktop/install.sh --uninstall
# 或
opencode-qq uninstall
```

卸载会停止并删除 `opencode-qq.service` 与桌面入口/图标/CLI 软链，**保留 `config/` 与 `var/`**。

## 常用命令

```bash
opencode-qq open                 # 确保 bridge 运行，打开/聚焦 Chrome 独立窗口（/admin）
opencode-qq start|stop|restart   # 管理 bridge（优先 systemd user unit，否则后台进程）
opencode-qq status               # 服务/进程状态 + /health
opencode-qq logs [-f] [-n 100]   # 优先 journalctl，否则 tail var/logs/bridge.log
opencode-qq doctor               # Node、构建、配置、/health、Chrome、NapCat 容器检查
opencode-qq rebuild              # pnpm install --frozen-lockfile && pnpm build && 重启
opencode-qq install|uninstall    # 安装/卸载用户级集成
opencode-qq help
```

## 打开方式与回退

- 已安装 `opencode-qq.service`：`open` 会 `systemctl --user start` 并等待 `http://127.0.0.1:8787/health`。
- 未安装 unit：如果 `8787` 未运行，会在后台执行 `node dist/main.js start --config config/config.yaml`，日志写入 `var/logs/bridge.log`，PID 写入 `var/bridge.pid`；`stop`/`restart` 对应管理该进程。
- Chrome/Chromium 独立窗口使用独立 profile `var/chrome-app`，参数包含 `--app=http://127.0.0.1:8787/admin`；已有窗口通过 `wmctrl` 聚焦（找不到 `wmctrl` 时会新开窗口）。
- 找不到 Chrome/Chromium 时回退 `xdg-open http://127.0.0.1:8787/admin`。
- `OPENCODE_QQ_PORT` 可覆盖默认端口 8787；`OPENCODE_QQ_CONFIG` 可覆盖配置文件路径（默认 `config/config.yaml`）。

## NapCat 登录二维码

WebUI 概览页与「设置 → 连接」都显示 NapCat 登录入口：实时二维码、带 token 的 NapCat WebUI 地址（只读/复制）、打开 NapCat WebUI 按钮和当前登录状态。它读取 `napcat.data_dir` 下的：

```text
config/webui.json   # NapCat WebUI token
cache/qrcode.png    # 容器 /app/napcat/cache/qrcode.png
```

`config/config.yaml` 示例：

```yaml
napcat:
  data_dir: ../data/napcat   # 相对配置文件目录解析，支持 ~ 与绝对路径
  webui_url: http://127.0.0.1:6099
```

仓库的 `docker-compose.yml` 与 `opencode-qq setup --napcat docker` 生成的 compose 都会挂载 `napcat/cache` 到 `/app/napcat/cache`。已有容器改过 compose 后需要 `docker compose up -d` 重建（保留 `data/napcat/config` 与 `data/napcat/qq`）。token 只在已登录的管理 API/本地 UI 中返回，不写日志/审计。

## 外部服务

- **OpenCode**：bridge 只连接、不管理生命周期。按 `config/config.yaml` 的 `opencode.service`（通常 `mode: off` + `base_url: http://127.0.0.1:4098`）单独启动；`doctor` 只提示 `health` 中的 OpenCode 状态。
- **NapCat**：Docker 容器由外部维护（`docker compose up -d` / `docker stop opencode-qq-napcat`），`doctor` 只检查 `opencode-qq-napcat` 是否运行，不会启动/停止/修复容器。

## 环境变量与 nvm

桌面会话不会继承交互 shell 的 nvm PATH。`install.sh` 调用现有 `service install` 时会把当前 Node 的绝对路径写入 `opencode-qq.service`；后台回退模式会在 PATH 中查找 `node`，找不到时尝试 `$HOME/.nvm/versions/node/*/bin/node` 与系统路径。也可显式设置 `OPENCODE_QQ_NODE=/path/to/node`。nvm 切换版本后重新运行 `bash deploy/desktop/install.sh` 即可更新 unit。

## 排障

```bash
systemctl --user status opencode-qq.service
journalctl --user -u opencode-qq.service -n 200 --no-pager
opencode-qq logs -n 100
curl -s http://127.0.0.1:8787/health
opencode-qq doctor
```

- **端口被占用**：先 `opencode-qq stop`，检查 `ss -ltnp | grep 8787`。
- **点击图标没有进入管理台**：确认 `opencode-qq doctor` 通过，`curl http://127.0.0.1:8787/health` 有响应。
- **Chrome 没有独立窗口**：确认 `google-chrome`/`chromium` 在 PATH；或 `opencode-qq open` 查看回退 `xdg-open` 提示。
- **NapCat 二维码不显示**：确认 `napcat.data_dir` 指向包含 `config/webui.json` 与 `cache/qrcode.png` 的目录，容器已挂载 `/app/napcat/cache`，并重建容器使其生效。
- **Wayland**：`wmctrl` 聚焦已有窗口主要在 X11 下保证；Wayland 下可能每次新开窗口或需要手动切窗。
