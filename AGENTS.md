# AGENTS.md

## 项目概览

- 定位：把本机 OpenCode V2 接入 QQ（NapCat / OneBot 11）的**薄核心桥接 + 可插拔扩展**个人 Agent 平台；用户对话/Roleplay 统一走 OpenCode 有状态 session，utility/记忆整理/Jev 走无状态能力。
- 仓库形态：单 monorepo + pnpm workspace；core bridge 在 `src/`，可选包在 `packages/`（plugin-sdk、plugin-ui、plugin-manager、memory、judge、roleplay、webui），OpenCode 侧插件在 `plugin/`。
- 运行时基线：Node.js `>=22.11`、TypeScript ESM、pnpm；SQLite 持久化；本地管理面只绑定 loopback。
- 当前已实现架构与规划差距见 `docs/dev/architecture.md` 与 `docs/dev/design/*`（本地文档，见下方“文档地图”）。

## 文档地图

> `docs/` 为**本地设计/计划笔记，已加入 `.gitignore`，不提交**；根目录 `DESIGN.md`/`REFACTOR.md`/`HISTORY.md`/`CHANGELOG.md`/`MIGRATION.md` 也通过 `.git/info/exclude` 本地排除（`DESIGN.md` 已拆解归档）。若本地 `docs/` 不存在，以 `README.md`、各包 README 与代码为准。

- 用户向：`README.md`、`packages/*/README.md`、`plugin/README.md`、`deploy/systemd/README.md`；`docs/user/README.md` 为索引。
- 必须优先阅读（本地）：
  - `docs/dev/architecture.md`：当前架构事实源（模块/包、依赖方向、端口、主链路、配置/DB、规划与差距）。
  - `docs/dev/design/README.md`：模块设计文档（`core-bridge`、`plugin-system`、`memory`、`judge`、`plugin-manager`、`roleplay`、`webui`）。
  - `docs/dev/testing.md`：测试分层、命令、门禁与验证约定。
  - `docs/dev/error-model.md`：错误分类、失败语义与禁止模式。
  - `docs/dev/decisions/`：已确认架构决策（ADR）。
- 历史材料在 `docs/dev/archive/`（带 `ARCHIVED` banner，不作为现状依据）；任务记录在 `docs/dev/tasks/`。
- 根目录 `CHANGELOG.md`、`MIGRATION.md` 保留发布/迁移记录。

## 常用命令

```bash
pnpm install
pnpm build          # 构建所有包与 webui
pnpm typecheck      # 类型检查（包含各包与 webui）
pnpm lint           # biome check .
pnpm lint:arch      # dependency-cruiser 依赖方向护栏
pnpm test           # vitest run（unit + contract + integration）
pnpm test:contract
pnpm test:integration
pnpm test:e2e       # 先 build，再跑 Playwright（WebUI / 插件 UI）
pnpm dev            # tsx watch 启动 bridge（predev 构建 workspace 包）
pnpm dev:webui      # fixture + WebUI Vite HMR（--real 接真实 bridge）
pnpm build:packages # 只构建 packages/*（排除 webui）
pnpm setup / pnpm doctor / pnpm config:validate
pnpm test:qq / pnpm test:qq:media   # 真实 NapCat 环境 live 验证（手动）
```

- `prepublishOnly` 会跑 `lint`、`lint:arch`、`typecheck`、`test`。
- 改动前先确认命令与脚本以 `package.json` 为准；新增/变更脚本时同步更新 `docs/dev/testing.md` 与 `README.md`。

## 编码红线

- **不硬编码业务数据**：业务逻辑中不得出现具体平台名、个人偏好、路径、ID 或用户数据；只放配置、数据文件、fixtures 或测试数据。
- **Fail fast**：非法状态、缺失配置、未初始化依赖直接报错；不写静默 fallback、万能 catch、无依据兼容兜底；旧配置迁移必须是显式 preprocessor + warning。
- **能删不增**：新增 interface/抽象/兼容层前，必须说明现有接口哪里不够、第二个真实实现或真实边界是什么；不为“将来可能”造轮子。
- **入口保持薄**：`main` / `cli` / `app` 只做配置、装配、生命周期；业务分支/聚合计算放模块。
- **尊重依赖方向**：core `src/` 不 import `packages/{memory,judge,roleplay,plugin-manager}`；`memory`/`judge` 不依赖 bridge/roleplay/plugin-manager；`roleplay`/`plugin-manager` 不依赖 `src/`；SDK 契约源（`src/plugins/{sdk,manifest-contract,storage,testing,ui-protocol}.ts`）不依赖 core 实现或可选包；禁止循环依赖；用 `pnpm lint:arch` 验证。
- **测试断言行为**：断言用户可见结果或业务不变量，不测私有实现/mock 调用次数；必须覆盖错误/超时/取消/竞态路径；不为通过而弱化/删除测试。
- **控制范围**：只改当前任务范围；无关重构另开任务；不提交 secret、`.env`、`config.yaml`、个人数据。
- **文档同步**：改边界/契约/依赖/存储/配置/错误语义时，更新 `docs/dev/architecture.md`、相关 `docs/dev/design/*.md`、相关 `docs/dev/testing.md` / `error-model.md`，并在 `docs/dev/decisions/` 新增 ADR（`docs/` 仅本地，不提交）。
- **插件边界**：Runtime Plugin 只通过 SDK 表面接入，不安装/选择 Agent/model 或替换权限；`plugin-sdk` 是纯契约，manifest 在 import 执行前校验。

## 任务流程与上下文纪律

- 非平凡任务（多文件、行为变化、重构、难 bug、评测/调研）先澄清并写 PRD/设计/测试计划到 `docs/dev/tasks/<YYYY-MM-DD>-<task>/`，**写完文档先等用户明确确认，再改实现代码**（用户明确说“直接实现/不用确认”除外）。轻量修复按需裁剪。
- 主 Agent 上下文用于需求澄清、方案决策、关键小步修改、集成、最终审查与汇报；大范围代码检索、长日志/大 trace 分析、资料调研、独立只读审查适合外派 subagent，要求只回传结论 + 关键证据（文件:行 / 命令 / 链接）。
- 有写权限的并行子代理必须用独立 `git worktree` + 独立分支隔离；主 Agent 必须复核子代理产出并重新跑验证，不能直接当事实。
- 读取大文件先看目录/标题/范围（`rg`、`sed -n`、统计），不要把大文档/大 trace/数据集整份塞上下文；阶段结束或上下文过长时整理工件并开新 session。
- 遇到失败先给证据与原因，不编造通过结果；未运行的验证明确标注“未运行”及原因。

## Git 提交规则

- **每次 `git commit` 之前必须停下来，先向用户展示本次改动摘要、关键 diff 或文件列表，以及已运行的测试结果。**
- 必须等待用户明确回复“可以提交 / commit / 通过审核”后，才能执行 `git commit`。
- 不要在任务结束时自动提交，也不要把“实现完成”等同于“允许提交”。
- 未经用户明确批准，不得执行 `git commit --amend`、`git rebase`、`git reset` 改写历史，或 `git push`。
- 如果用户要求先审查，保持改动在工作区，不要为了“干净”而自行提交。

## 验证与汇报

- 提交前至少运行与改动相关的测试；可用时运行 `pnpm build`、`pnpm typecheck`、`pnpm lint`、`pnpm lint:arch`、`pnpm test`。
- 在提交审查消息中说明哪些命令通过、哪些未运行以及原因；涉及 WebUI/插件 UI 时补充 `pnpm test:e2e` 或说明未运行原因。
- **每完成一个功能/修复都做真实环境验证**：启动或重启实际运行栈（`docker compose up -d`、`docker compose -f docker-compose.test.yml up -d`、重新构建/启动 bridge 与 WebUI，确认 OpenCode service 可用），用 **OpenCode Browser** 实际打开前端页面检查关键页面/iframe/登录/控制台错误（必要时发截图/说明），再结合 `pnpm test:e2e` 与 live QQ 链路验证；不要只凭单元测试或构建通过就宣布完成。
- 若 NapCat / QQ Bot / 测试账号需要扫码登录，先把对应的 NapCat WebUI 链接（含 token，例如 `http://127.0.0.1:16199/webui?token=...`）发给用户并等待扫码；扫码完成后再跑真实 QQ 消息/审批/media 验证。未扫码/未运行的真实环境项必须明确标注“未运行/原因”，不得写成已通过。
- 真实环境验证后保留/清理自己启动的进程与容器：默认保留 `docker compose` 的 NapCat 与 bridge 方便用户使用；临时测试容器/标签页按需清理，并在汇报中说明 URL、端口与日志路径。
- 纯文档改动（如 `docs/` 本地文档）不强制跑全量业务测试；至少检查链接/路径/命令一致性并注明未运行项。
