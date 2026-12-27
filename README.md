# OpenCode QQ Adapter

通过 [NapCat](https://napneko.github.io/) / OneBot 11，把本机的 [OpenCode](https://opencode.ai/) 接入 QQ 私聊和群聊。你可以在 QQ 里让 coding agent 读写项目、执行命令、查看 diff、收发图片/文件，并通过 QQ 审批危险操作。

```text
QQ 客户端
   │
   ▼
NapCat（OneBot 11 WebSocket）
   │
   ▼
opencode-qq-adapter（独立 Node 进程）
   │  HTTP / SSE
   ▼
OpenCode V2 service
   │
   ▼
项目目录 / shell / git / 权限
```

`src/` 是 bridge 本体；`packages/` 下是可选的 SDK、Roleplay、Automation 和 UI 组件；`plugin/` 是 OpenCode 侧的小插件，用来把图片/文件发回 QQ。

## 功能

- QQ 私聊 / 群聊中使用 OpenCode。
- 项目切换、会话新建/恢复、运行中断、队列管理。
- YAML 定义用户、可访问项目和预算；工具权限由 OpenCode agent 配置维护。
- OpenCode `ask` 权限通过 QQ 审批转发：允许一次 / 本会话总是允许 / 拒绝。
- 入站图片：QQ 发图，agent 能看图。
- 出站图片/文件：agent 调用 `qq_send_image` / `qq_send_file` 把目标目录内媒体发回 QQ。
- 目录 KeyedMutex：同一目标目录跨 QQ 会话串行执行；进程退出自然释放，不持久化。
- 群聊零配置：任何已授权 QQ 在私聊或群里都按同一套权限使用；群内默认每人独立会话，@bot 可全局配置；可选 `groups` 白名单与 `triggers` 声明式 @/引用/关键词触发（大小写不敏感包含匹配，冷却、小时配额；WebUI 设置 → 触发规则可添加/删除关键词与开关）。
- 每日预算/限流、owner 告警；出站消息按 chat 串行排队并有界重试（OutboundQueue）。
- SQLite 持久化会话、RunQueue、审批、用量、业务审计与 Agent Run Trace（`trace_spans`）；重启对账不重放。
- 本机 WebUI：登录、状态、成员/项目、Agents、插件、审计（页内「事件日志 / Agent 运行」tabs：Agent Run 调用树/瀑布、LLM/工具/MCP/审批/投递 spans 详情，默认不保存 prompt/回复/工具原文）/用量筛选分页与趋势、YAML 高级编辑、触发规则管理、OpenCode MCP/Skills 资源管理、NapCat 实时登录二维码与带 token 的 NapCat WebUI 入口。
- 桌面入口（不做 Electron）：`deploy/desktop/` 提供 `opencode-qq` 启动器、`.desktop`、图标与 `install.sh`；`opencode-qq open` 确保 bridge 运行后用 Chrome/Chromium `--app` 独立窗口打开 `/admin`（已存在窗口聚焦，缺 Chrome 回退 `xdg-open`），并支持 `start/stop/restart/status/logs/doctor/rebuild/install/uninstall`。
- Runtime Plugin SDK：命令、hooks、独立数据目录、文本/图片/文件发送、`ownerQqs`/trigger 元数据。
- 可选 Roleplay 插件：Character Card V2/V3、世界书、表情包、Markdown 记忆和分段延迟回复。
- 可选 Automation 插件：cron/every/at 定时拉取 RSS/Atom/RDF/JSON Feed 与 BestBlogs RSS（`feedsmith` 解析），过滤/去重/摘要后仅推送 owner 私聊；`at` 需带显式时区偏移。
- systemd user service 安装器（只管理 bridge 自身）：`opencode-qq service install/status/logs/doctor/restart/rebuild/uninstall`；OpenCode service 由外部单独启动，bridge 只连接它。
- Agent 是 Prompt/模型/权限的唯一配置单元：项目只选择 Agent（留空继承 `opencode.default_agent`），模型在 Agents 页写入 Agent frontmatter；Agents 页支持新建、编辑、改模型与删除（删除前自动备份，插件托管文件受保护）。
- 独立 OpenCode profile：`opencode.config_dir` 指定 QQ 专用目录（Agents/Skills/MCP/插件/bridge 回调配置）；setup 默认放到 `<data-dir>/opencode`，不共享写代码用的 `~/.config/opencode`。

## 前置条件

- Node.js >= 22.11
- pnpm >= 10（源码开发）
- 一个可登录的 QQ 小号
- NapCat（推荐 Docker Compose）
- 本机 OpenCode V2 service
- 一个支持工具调用（需要发图时还需要 vision）的模型

## 快速开始

### 1. 安装

```bash
npm install -g opencode-qq-adapter
```

也可以从源码启动：

```bash
pnpm install
pnpm build
pnpm start
```

### 2. 生成配置

```bash
opencode-qq setup
```

向导会：

- 写入 `~/.config/opencode-qq/config.yaml`（`version: 3`）；显式传 `--data-dir <path>` 且未传 `--config` 时，config 与 `.env` 直接放在该 dataDir 下，其余数据（SQLite、inbox、plugins、chat、OpenCode profile）也在其中；
- 写入同目录 `.env`（权限 `0600`，只保存 NapCat / internal token 等密钥，管理员密码 hash 直接写入 SQLite）；
- 生成 NapCat access token 和 bridge internal token；
- 选择/创建全局 Agent（如 `qq-code`），并可为每个项目选择已有 Agent、新建 Agent 或继承默认 Agent；
- 生成 QQ 专用 OpenCode profile（默认 `<data-dir>/opencode`）并写入 `opencode.config_dir`；agent 文件、OpenCode 插件（`plugins/opencode-qq-plugin.ts`）与 `qq-bridge.json` 都放在该 profile，不触碰 `~/.config/opencode`；
- 生成独立 QQ OpenCode 连接配置：`opencode.service.mode: off`、`base_url: http://127.0.0.1:4098`（用 `--opencode-port` 可改端口），与个人 coding profile 分开启动；
- 可选地生成并启动隔离的 NapCat Docker 容器（compose 自动挂载 `napcat/cache:/app/napcat/cache`，并在配置中写入 `napcat.data_dir` / `napcat.webui_url`，WebUI 可直接显示登录二维码）；
- 交互模式下可选安装并启动 `opencode-qq.service`（systemd --user，只管 bridge；unit 写入 `OPENCODE_CONFIG_DIR=<config.opencode.config_dir>`）；
- 校验生成的配置。

NapCat 模式：

| 模式 | 说明 |
| --- | --- |
| `docker` | 生成 compose 文件并启动 `opencode-qq-napcat`，自动配置 WS 端口和 token |
| `existing` | 使用已经运行的 NapCat，只填写 WS 地址和 token |
| `skip` | 只写 bridge 配置，稍后手动配置 NapCat |

非交互示例：

```bash
opencode-qq setup \
  --owner-qq 123456789 \
  --project demo=/home/me/code/blog \
  --napcat docker \
  --agent qq-code \
  --service \
  --yes
```

常用参数：

```text
--config <path>              指定配置文件
--data-dir <path>            指定总数据目录（数据库/插件/chat/OpenCode profile；未传 --config 时也放 config 与 .env）
--opencode-config-dir <path> 指定 QQ 专用 OpenCode profile（默认 <data-dir>/opencode）
--opencode-port <port>       独立 QQ OpenCode 服务端口（默认 4098）
--owner-qq <qq>              owner QQ
--project <id=path>          项目，可重复
--project-agent <id=agent>   项目级 Agent ID，可重复；写 default 表示继承默认 Agent
--napcat docker|existing|skip
--agent qq-code             创建/更新独立的 qq-code agent（推荐）
--agent default             使用 OpenCode 默认 agent
--agent <existing>          使用已有的 OpenCode agent ID
--admin-password <p>        管理员密码（新数据库设置 / 已有数据库重置）
--reconfigure               合并已有配置（保留注释和自定义项目）
--service                   安装并启动 bridge 的 systemd user service
--skip-service              不安装 systemd user service
--yes                       非交互
--force                     覆盖已有配置（会先备份）
--skip-plugin               不安装 OpenCode 插件
```

如果只用 Docker 跑 NapCat，登录后可在 WebUI 概览/「设置 → 连接」直接扫描实时二维码，或打开日志里的 WebUI 链接/地址：

```bash
docker logs -f opencode-qq-napcat
```

登录态保存在 `~/.local/share/opencode-qq/napcat/qq`（`setup --data-dir` 时为 `<data-dir>/napcat/qq`），不要删除。仓库自带的 `docker-compose.yml` 已挂载 `./data/napcat/cache:/app/napcat/cache`；已有容器需 `docker compose up -d` 重建使挂载生效。

> **主机 suspend/resume 后 QQ 离线**：QQ 长连接可能在休眠后失效（或被风控），NapCat 进程有时不会自动重新登录。此时 WebSocket 仍可能连着，但 QQ 账号实际离线；bridge 会通过 OneBot `get_status().online` 检测并把健康状态降为 `degraded`、在 WebUI 显示「QQ 已离线」并通知 owner，但不会自动重启/登录 NapCat。恢复方式：`docker compose restart napcat`（或 `docker restart opencode-qq-napcat`），再按 NapCat WebUI 提示快速登录或重新扫码；bridge 的 `opencode-qq doctor` 也会报告离线。

### 3. 启动 OpenCode 和 bridge

OpenCode service 由你单独管理，本项目只负责连接，不会启动或停止它。setup 生成的是独立 QQ profile + 独立端口（4098），不会连到你写代码用的默认 profile：

```bash
# QQ 专用 OpenCode（与个人 coding OpenCode 并存；使用 setup 生成的 profile）
OPENCODE_CONFIG_DIR="$HOME/.local/share/opencode-qq/opencode" \
  opencode serve --hostname 127.0.0.1 --port 4098

# 如果你只想用一个 OpenCode 服务，也可以把它作为唯一 profile 启动：
# OPENCODE_CONFIG_DIR="$HOME/.local/share/opencode-qq/opencode" opencode service restart
# （此时请把配置中的 opencode.service.mode/base_url 改成对应服务）
```

`opencode.config_dir` / 生成的 systemd unit 都会让 bridge 与 OpenCode 使用同一 profile；Personal `~/.config/opencode` 下的 Skills/MCP 完全不动。

启动 bridge：

```bash
# 推荐：安装并从 systemd user service 启动（需要先 pnpm build 或 npm 全局安装）
opencode-qq service install --config ~/.config/opencode-qq/config.yaml

# 或前台运行
opencode-qq start --config ~/.config/opencode-qq/config.yaml
```

OpenCode 未启动时 bridge 仍会启动，但 `/health` 中 OpenCode 状态为不可用（bridge health 返回 `degraded`），管理页会提示先启动 OpenCode。

健康检查：

```bash
curl -s http://127.0.0.1:8787/health | jq
```

状态含义：

- `ok`：OneBot 和 OpenCode 都正常。
- `degraded`：OneBot 未连接或 OpenCode 不可用，HTTP 仍返回 200。
- `error`：数据库异常，返回 503。

### 4. 在 QQ 中验证

私聊机器人：

```text
!ping
!whoami
!projects
!use demo
!status
```

群里需要 @bot，或者按配置关闭 `security.require_mention_in_group`。

## QQ 命令

| 命令 | 说明 |
| --- | --- |
| `!ping` | 返回 `pong` |
| `!help` | 命令帮助 |
| `!whoami` | 显示 QQ、角色、群号、chatKey 和可用项目 |
| `!projects` | 列出可用项目 |
| `!use <项目>` / `!cd <项目>` | 切换项目并清理旧会话 |
| `!new` | 删除 bridge 创建的旧会话并清除绑定，保留 agent 偏好 |
| `!status` | OneBot / OpenCode / 项目 / 目录 / 会话 / 运行状态 |
| `!sessions` | 列出当前项目最近 20 个 OpenCode 会话 |
| `!switch <ID前缀>` | 恢复指定会话 |
| `!diff` | 当前会话 diff |
| `!stop` | 中断当前 run，清空排队任务 |
| `!agent` / `!agent list` | 查看或列出 primary agents |
| `!agent <ID>` | 切换当前会话 agent |
| `!reload` | 热加载配置（owner/admin，仅私聊） |
| `!plugins` | 查看已加载插件的状态、命令和错误 |
| `!approvals` | 查看当前会话待审批请求 |
| `!approve <id> once\|always\|reject` | 处理审批 |
| `!reject <id>` | 拒绝审批 |
| `!audit N` | 查看最近 N 条审计记录（owner/admin） |

Agent 的 Prompt、模型和权限统一在 OpenCode Agent（`agents/*.md`）或 WebUI **Agents** 页配置；项目只选择 Agent。`!model` 已移除（模型由 Agent frontmatter 决定，`!agent` 仅切换当前会话使用的 Agent）。

普通文本会作为 prompt 发送给 OpenCode。最终回答会做 Markdown 降级和长消息分段；群里默认 @ 发起人并引用原消息。默认只发送最终回答；如需长任务占位提示，可启用 `qq.progress_ack`。

没有可用项目时，bridge 会自动进入内置 `@chat` 问答模式，也可以发送 `!use @chat` 手动进入。该模式使用独立空目录；工具权限由 OpenCode agent 配置决定，建议为 `chat.agent` 配置只读 agent。

## WebUI

启动 bridge 后打开：

```text
http://127.0.0.1:8787/admin
```

`opencode-qq setup` 会生成管理员密码并直接保存 hash 到 SQLite；手动部署首次启动时若数据库中没有管理员，则在日志中显示随机生成的管理员初始密码（只显示一次）。WebUI 支持：

- 状态、健康检查和运行概览；
- NapCat 登录面板（概览卡片与「设置 → 连接」）：未登录时显示实时二维码、带 `?token=` 的 NapCat WebUI 地址（复制/新窗口打开）与登录状态，登录后显示 QQ 账号并折叠二维码；OneBot 连接但 QQ 离线（`online=false`，常见于主机休眠/风控）时显示「QQ 已离线」与恢复指引，`/health` 降为 `degraded` 并通知 owner；token 仅经已登录管理 API 返回，不写日志/审计；
- 成员、项目（只选择 Agent）、Agents（Prompt、模型、新建/删除，删除前自动备份）、实时 OpenCode Agents 列表与当前 profile 路径；
- 插件启停、ZIP 安装、本地目录注册、更新/回滚/卸载；
- 审计（事件日志 + Agent 运行 Trace：按 run 查看 LLM step、工具/MCP、审批、回复格式化与投递耗时/错误，默认 `logging.store_prompt_content: false` 不保存原文内容；开启后保存脱敏截断预览）、用量和 YAML 配置编辑；
- Roleplay 插件自己的角色卡、世界书、表情包、记忆和绑定管理页。

### 桌面入口

源码 checkout 构建后可将仓库以用户级桌面入口安装（不引入 Electron、不需要 sudo，`config/` 与 `var/` 留在仓库内）：

```bash
pnpm build
bash deploy/desktop/install.sh
opencode-qq open
```

`install.sh` 安装 CLI 软链、`~/.local/share/applications/opencode-qq.desktop`、图标，并复用 `service install` 安装/启动 `opencode-qq.service`；`--uninstall` 保留 `config/` 与 `var/`。详见 [`deploy/desktop/README.md`](deploy/desktop/README.md)。

管理员密码重置：

```bash
opencode-qq admin reset-password --config ~/.config/opencode-qq/config.yaml
```

## 配置

配置以 YAML 为唯一来源，当前为 `version: 3`（旧 `version: 2` 配置会自动迁移并给出 warning，建议按 `MIGRATION.md` 更新后使用 v3），示例见 [`config/config.example.yaml`](https://github.com/fyerfyer/opencode-qq-adapter/blob/main/config/config.example.yaml)。常用字段：

| 配置 | 说明 |
| --- | --- |
| `version` | 当前为 `3` |
| `server.host` / `server.port` | bridge HTTP 监听地址和端口 |
| `server.internal_token` | OpenCode 插件回调 bridge 的 token |
| `onebot.url` / `onebot.access_token` | NapCat OneBot WebSocket |
| `napcat.data_dir` / `napcat.webui_url` | 可选 NapCat 数据目录（含 `config/webui.json` 与 `cache/qrcode.png`，相对路径按配置目录解析并支持 `~`）与 NapCat WebUI 基址（默认 `http://127.0.0.1:6099`）；WebUI 登录面板据此显示二维码/token URL |
| `opencode.config_dir` | QQ 专用 OpenCode profile 目录（agents/skills/MCP/plugins）；`null` 时回退 `OPENCODE_CONFIG_DIR` → `~/.config/opencode`；修改需重启 |
| `opencode.service.mode` | `external`（自动发现本机 OpenCode service，可能使用默认 profile）/ `off`（只用 `base_url`；setup 默认 `off` + `127.0.0.1:4098`） |
| `opencode.default_agent` | 项目/问答未指定 Agent 时使用的默认 Agent（如 setup 选定的 `qq-code`） |
| `opencode.max_concurrent_runs` | 跨聊天全局并发 run 上限（默认 2） |
| `security.allowed_roots` | 项目/插件目录允许的根目录；为空表示不额外限制 |
| `security.max_prompt_chars` | 用户原始文本上限 |
| `security.require_mention_in_group` | 未配置 `triggers` 时群聊是否必须 @bot/引用 bot |
| `users.<qq>.role` | `owner` / `admin` / `member` |
| `groups.<群号>` | 可选群白名单与 `allowed_users`；配置后仅列出的群/成员可用 |
| `triggers.group` / `triggers.private` | 可选 `mention`/`reply_to_bot`/`keywords`/`cooldown_ms`/`max_per_hour` |
| `users.<qq>.projects` | 可访问项目，`*` 表示全部可见项目 |
| `projects.<id>.path` | 项目绝对路径 |
| `projects.<id>.agent` | 项目选择的 OpenCode Agent；`null` 继承 `opencode.default_agent`。模型由该 Agent frontmatter 决定 |
| `chat.enabled` | 是否启用内置 `@chat` 问答模式；`chat.agent` 指定其 Agent（可空继承默认） |
| `logging.audit_retention_days` / `run_retention_days` / `approval_retention_days` | 审计/运行记录（含关联 Agent Trace）/审批保留天数（默认 90/90/30）；run 清理时 `trace_spans` 级联删除 |
| `logging.store_prompt_content` | 默认 `false`：Agent Trace 只存结构/字数/耗时/模型/工具名/错误摘要，不存用户原文、回复、工具 input/output；设为 `true` 才保存有界脱敏预览（仍受 `logging.redact` 约束） |
| `features.images` / `files` | 入站图片、出站文件开关 |
| `storage.database_path` | SQLite 路径 |
| `storage.plugins_dir` | 插件代码/数据根目录 |
| `qq.progress_ack` | 是否发送“正在处理”占位消息 |
| `qq.outbound_max_attempts` / `outbound_retry_delay_ms` | 出站消息总尝试次数（默认 3）与重试间隔（默认 500ms） |

v3 已移除 `projects.<id>.model`、`chat.model`、`opencode.default_model`、`opencode.service.command`、`opencode.service.manage_lifecycle` 以及 `opencode.service.mode: ensure`；旧配置由 loader 迁移并 warning。密钥放在同目录 `.env` 中，不要写进 YAML。配置变更可以发送 `!reload` 或向 bridge 发送 SIGHUP；不能热加载的字段会在日志中提示需要重启。

## 可选扩展

### Runtime Plugin SDK

`@opencode-qq/plugin-sdk` 用于编写运行在 bridge 进程内的 QQ 插件：命令、hooks、媒体发送、插件数据目录和受控会话操作。

- npm：[`@opencode-qq/plugin-sdk`](https://www.npmjs.com/package/@opencode-qq/plugin-sdk)
- 文档：[`packages/plugin-sdk/README.md`](https://github.com/fyerfyer/opencode-qq-adapter/blob/main/packages/plugin-sdk/README.md)
- 示例：[`examples/`](https://github.com/fyerfyer/opencode-qq-adapter/tree/main/examples)

插件默认不启用，必须在 `config.yaml` 中显式配置：

```yaml
plugins:
  hello:
    path: ../examples/hello-plugin
    options:
      greeting: "你好"
```

插件是 bridge 进程权限下的可信代码，没有沙箱。QQ 消息不能安装或加载插件。

### Roleplay

`@opencode-qq/roleplay` 提供 Character Card V2/V3 角色扮演、世界书、情绪表情包、Markdown 长期记忆和分段延迟回复。

```bash
npm install -g @opencode-qq/roleplay
opencode-qq-roleplay setup \
  --config ~/.config/opencode-qq/config.yaml \
  --project roleplay \
  --personas ~/.local/share/opencode-qq/plugins/roleplay/personas \
  --fallback-project demo
opencode-qq-roleplay doctor --config ~/.config/opencode-qq/config.yaml
```

- npm：[`@opencode-qq/roleplay`](https://www.npmjs.com/package/@opencode-qq/roleplay)
- 文档：[`packages/roleplay/README.md`](https://github.com/fyerfyer/opencode-qq-adapter/blob/main/packages/roleplay/README.md)

Roleplay 的 setup/doctor 由它自己的 CLI 负责；core `opencode-qq setup` / `doctor` 只处理通用 bridge 配置。包内 `examples/` 还包含 DeepSeek 娘 / 蓝色大肥鱼示例角色卡。

### Automation

`@opencode-qq/automation` 是可选 Runtime Plugin：声明式定时 job 拉取 RSS/Atom 或 BestBlogs，按关键词/分类/分数（可选 judge）过滤、去重、生成摘要，并仅推送到显式配置的 owner 私聊。状态、ETag/Last-Modified 与已见条目持久化在插件 SQLite；首拉只记游标，失败指数退避，静默时段跳过执行。

- 文档：[`packages/automation/README.md`](https://github.com/fyerfyer/opencode-qq-adapter/blob/main/packages/automation/README.md)
- 配置示例见该 README；owner 必须与 `config.yaml` 中 `role: owner` 的 QQ 一致。

### OpenCode Plugin

`plugin/` 下的 OpenCode 插件提供 `qq_send_image` / `qq_send_file`。`opencode-qq setup` 默认会自动安装；手动安装和 V1 兼容说明见 [`plugin/README.md`](https://github.com/fyerfyer/opencode-qq-adapter/blob/main/plugin/README.md)。

独立 npm 包为 `@opencode-qq/opencode-plugin`，用于需要单独分发或引用插件文件的场景。

## 权限、安全与预算

- 工具/文件权限（allow / ask / deny）由 OpenCode agent/project 配置维护；bridge 不再编译策略规则集。
- OpenCode 发起 `permission.asked` 时由薄 `PermissionBridge` 转发到 QQ；审批回复支持 `1` / `2` / `3`、引用审批消息回复或 `!approve` / `!reject`。
- bridge 仅保留最小授权：用户是否允许、角色、可访问项目和预算/限流。
- 每日 cost/token 预算和每小时请求数在 bridge 层限制；最终安全边界由 OpenCode 配置执行。
- 插件可以发送的图片/文件必须位于目标目录或自己的数据目录内，并受 realpath、MIME、大小和数量限制。
- 管理面 OpenCode 资源（MCP/Skills/Agents）只做配置包装：优先使用 `opencode.config_dir`，其次 `OPENCODE_CONFIG_DIR`，默认 `~/.config/opencode`；密钥值强制使用 `{env:VAR}`，写入/删除前备份并原子替换，config hash 冲突返回 409；WebUI 的 Agents/设置页显示当前 profile 路径。

## 长期运行

systemd / Docker 部署说明见 [`deploy/systemd/README.md`](https://github.com/fyerfyer/opencode-qq-adapter/blob/main/deploy/systemd/README.md)。推荐使用内置安装器：

```bash
opencode-qq service install --config ~/.config/opencode-qq/config.yaml
opencode-qq service status
opencode-qq service logs -f
opencode-qq service doctor
opencode-qq service restart
opencode-qq service rebuild   # 仅源码 checkout：pnpm build + restart
opencode-qq service uninstall # 停止/禁用并删除 unit，保留 config 与 data
```

`service install` 只生成并管理 `opencode-qq.service`（自动写入 `OPENCODE_CONFIG_DIR` 以匹配 `opencode.config_dir`），不会再创建 `opencode.service`，也不会启动/重启 OpenCode；OpenCode 需要单独启动（推荐上文的独立 profile/端口方式）。如果希望从桌面点开管理台，可使用上文桌面入口（`deploy/desktop/install.sh` + `opencode-qq open`），它同样只管理 bridge 自身。停止 bridge 时先关闭 HTTP 监听，再清理审批、会话、插件、OneBot 和 OpenCode；Ctrl+C 超过 15 秒会强制退出。NapCat Docker 容器不会被 bridge 停止，需要时手动执行：

```bash
docker stop opencode-qq-napcat
```

## 开发

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm lint
pnpm lint:arch
```

常用源码命令：

```bash
pnpm dev                 # tsx watch 启动 bridge
pnpm dev:webui           # fixture + WebUI Vite HMR（--real 接真实 bridge）
pnpm build:packages      # 只构建 workspace 包（不含 webui）
pnpm test:contract       # 契约测试
pnpm test:integration    # 集成测试
pnpm test:e2e            # Playwright E2E
```

项目结构：

```text
src/                    bridge：OneBot、router、triggers、conversation、qq、policy、store、admin、plugins、systemd
packages/plugin-sdk/    Runtime Plugin 契约（API v3 + manifest 校验）
packages/plugin-manager/ 插件控制面（安装/更新/回滚/卸载/UI token；无 marketplace）
packages/plugin-ui/     插件 iframe 浏览器 bridge
packages/memory/        独立记忆 Library（transcript/document/retrieval/orchestration）
packages/judge/         独立 Judge Library（boolean/choice/score、并发/熔断/缓存）
packages/roleplay/      可选 Roleplay Runtime Plugin（消费 memory/judge）
packages/automation/    可选 Automation Runtime Plugin（RSS/BestBlogs 定时摘要）
packages/webui/         本机管理前端（React + TanStack Query）
examples/               Runtime Plugin 示例
plugin/                 OpenCode 插件（qq_send_image / qq_send_file）
```

## 链接

- GitHub：<https://github.com/fyerfyer/opencode-qq-adapter>
- npm：<https://www.npmjs.com/package/opencode-qq-adapter>
- Runtime Plugin SDK：<https://www.npmjs.com/package/@opencode-qq/plugin-sdk>
- Roleplay：<https://www.npmjs.com/package/@opencode-qq/roleplay>
- Automation：<https://www.npmjs.com/package/@opencode-qq/automation>
- 问题反馈：<https://github.com/fyerfyer/opencode-qq-adapter/issues>

## License

MIT
