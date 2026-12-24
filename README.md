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
- SQLite 持久化会话、RunQueue、审批、用量和审计；重启对账不重放。
- 本机 WebUI：登录、状态、成员/项目、Agents、插件、审计/用量筛选分页与趋势、YAML 高级编辑、触发规则管理、OpenCode MCP/Skills 资源管理。
- Runtime Plugin SDK：命令、hooks、独立数据目录、文本/图片/文件发送、`ownerQqs`/trigger 元数据。
- 可选 Roleplay 插件：Character Card V2/V3、世界书、表情包、Markdown 记忆和分段延迟回复。
- 可选 Automation 插件：cron/every/at 定时拉取 RSS/Atom/RDF/JSON Feed 与 BestBlogs RSS（`feedsmith` 解析），过滤/去重/摘要后仅推送 owner 私聊；`at` 需带显式时区偏移。
- systemd user service 安装器：`opencode-qq service install/status/logs/doctor/restart/rebuild`。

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

- 写入 `~/.config/opencode-qq/config.yaml`；
- 写入 `~/.config/opencode-qq/.env`（权限 `0600`）；
- 生成 NapCat access token 和 bridge internal token；
- 安装 OpenCode 侧的 `qq_send_image` / `qq_send_file` 插件；
- 写入 `~/.config/opencode/qq-bridge.json`（设置 `OPENCODE_CONFIG_DIR` 时写入该独立配置根）；
- 可选地生成并启动隔离的 NapCat Docker 容器；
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
  --yes
```

常用参数：

```text
--config <path>       指定配置文件
--data-dir <path>     指定数据目录
--owner-qq <qq>       owner QQ
--project <id=path>   项目，可重复
--napcat docker|existing|skip
--agent qq-code      创建/更新独立的 qq-code agent（推荐）
--agent default      使用 OpenCode 默认 agent
--agent <existing>   使用已有的 OpenCode agent ID
--admin-password <p> 管理员密码（新数据库设置 / 已有数据库重置）
--reconfigure        合并已有配置（保留注释和自定义项目）
--yes                非交互
--force              覆盖已有配置（会先备份）
--skip-plugin        不安装 OpenCode 插件
```

如果只用 Docker 跑 NapCat，登录后打开日志里的 WebUI 扫码：

```bash
docker logs -f opencode-qq-napcat
```

登录态保存在 `~/.local/share/opencode-qq/napcat/qq`，不要删除。

### 3. 启动 OpenCode 和 bridge

```bash
# 终端 1
opencode serve --service

# 终端 2
opencode-qq start
```

如果 OpenCode 已经在运行，重启一次让新安装的插件生效：

```bash
opencode service restart
```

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
| `!new` | 删除 bridge 创建的旧会话并清除绑定，保留模型/agent 偏好 |
| `!status` | OneBot / OpenCode / 项目 / 目录 / 会话 / 运行状态 |
| `!sessions` | 列出当前项目最近 20 个 OpenCode 会话 |
| `!switch <ID前缀>` | 恢复指定会话 |
| `!diff` | 当前会话 diff |
| `!stop` | 中断当前 run，清空排队任务 |
| `!model` / `!model list` | 查看或列出可用模型 |
| `!model <provider/model[#variant]>` | 切换当前会话模型 |
| `!agent` / `!agent list` | 查看或列出 primary agents |
| `!agent <ID>` | 切换当前会话 agent |
| `!reload` | 热加载配置（owner/admin，仅私聊） |
| `!plugins` | 查看已加载插件的状态、命令和错误 |
| `!approvals` | 查看当前会话待审批请求 |
| `!approve <id> once\|always\|reject` | 处理审批 |
| `!reject <id>` | 拒绝审批 |
| `!audit N` | 查看最近 N 条审计记录（owner/admin） |

普通文本会作为 prompt 发送给 OpenCode。最终回答会做 Markdown 降级和长消息分段；群里默认 @ 发起人并引用原消息。默认只发送最终回答；如需长任务占位提示，可启用 `qq.progress_ack`。

没有可用项目时，bridge 会自动进入内置 `@chat` 问答模式，也可以发送 `!use @chat` 手动进入。该模式使用独立空目录；工具权限由 OpenCode agent 配置决定，建议为 `chat.agent` 配置只读 agent。

## WebUI

启动 bridge 后打开：

```text
http://127.0.0.1:8787/admin
```

首次启动会在日志中显示管理员初始密码，只显示一次。WebUI 支持：

- 状态、健康检查和运行概览；
- 成员、项目、Agents 和模型配置；
- 插件启停、ZIP 安装、本地目录注册、更新/回滚/卸载；
- 审计、用量和 YAML 配置编辑；
- Roleplay 插件自己的角色卡、世界书、表情包、记忆和绑定管理页。

管理员密码重置：

```bash
opencode-qq admin reset-password --config ~/.config/opencode-qq/config.yaml
```

## 配置

配置以 YAML 为唯一来源，示例见 [`config/config.example.yaml`](https://github.com/fyerfyer/opencode-qq-adapter/blob/main/config/config.example.yaml)。常用字段：

| 配置 | 说明 |
| --- | --- |
| `server.host` / `server.port` | bridge HTTP 监听地址和端口 |
| `server.internal_token` | OpenCode 插件回调 bridge 的 token |
| `onebot.url` / `onebot.access_token` | NapCat OneBot WebSocket |
| `opencode.service.mode` | `external` / `ensure` / `off` |
| `opencode.default_agent` | 所有 QQ run 使用的核心 Agent，未配置时回退 `qq-code` |
| `opencode.default_model` | 未在 Agent frontmatter 指定模型时使用 |
| `opencode.max_concurrent_runs` | 跨聊天全局并发 run 上限（默认 2） |
| `security.allowed_roots` | 项目/插件目录允许的根目录；为空表示不额外限制 |
| `security.max_prompt_chars` | 用户原始文本上限 |
| `security.require_mention_in_group` | 未配置 `triggers` 时群聊是否必须 @bot/引用 bot |
| `users.<qq>.role` | `owner` / `admin` / `member` |
| `groups.<群号>` | 可选群白名单与 `allowed_users`；配置后仅列出的群/成员可用 |
| `triggers.group` / `triggers.private` | 可选 `mention`/`reply_to_bot`/`keywords`/`cooldown_ms`/`max_per_hour` |
| `users.<qq>.projects` | 可访问项目，`*` 表示全部可见项目 |
| `projects.<id>.path` | 项目绝对路径 |
| `projects.<id>.agent` / `model` | 项目级 Agent/model 覆盖 |
| `chat.enabled` | 是否启用内置 `@chat` 问答模式 |
| `features.images` / `files` | 入站图片、出站文件开关 |
| `storage.database_path` | SQLite 路径 |
| `storage.plugins_dir` | 插件代码/数据根目录 |
| `qq.progress_ack` | 是否发送“正在处理”占位消息 |
| `qq.outbound_max_attempts` / `outbound_retry_delay_ms` | 出站消息总尝试次数（默认 3）与重试间隔（默认 500ms） |

密钥放在同目录 `.env` 中，不要写进 YAML。配置变更可以发送 `!reload` 或向 bridge 发送 SIGHUP；不能热加载的字段会在日志中提示需要重启。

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
- 管理面 OpenCode 资源（MCP/Skills）只做配置包装：尊重 `OPENCODE_CONFIG_DIR`（默认 `~/.config/opencode`），密钥值强制使用 `{env:VAR}`，写入前备份并原子替换，config hash 冲突返回 409。

## 长期运行

systemd / Docker 部署说明见 [`deploy/systemd/README.md`](https://github.com/fyerfyer/opencode-qq-adapter/blob/main/deploy/systemd/README.md)。推荐使用内置安装器：

```bash
opencode-qq service install --config ~/.config/opencode-qq/config.yaml
opencode-qq service status
opencode-qq service logs -f
opencode-qq service doctor
opencode-qq service restart
opencode-qq service rebuild   # 仅源码 checkout：pnpm build + restart
```

停止 bridge 时先关闭 HTTP 监听，再清理审批、会话、插件、OneBot 和 OpenCode；Ctrl+C 超过 15 秒会强制退出。NapCat Docker 容器不会被 bridge 停止，需要时手动执行：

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
pnpm dev:ui              # WebUI Vite 开发服务器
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
