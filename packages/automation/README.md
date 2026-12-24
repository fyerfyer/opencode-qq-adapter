# @opencode-qq/automation

`opencode-qq-adapter` 的定时订阅 Runtime Plugin（id `automation`，SDK v3，capabilities：`messages` / `agent` / `admin` / `commands`）。它按 cron / every / at 调度 RSS / Atom / RDF / JSON Feed 或 BestBlogs RSS 源（解析使用 `feedsmith`），经关键词/分类/分数与可选 Jev 语义过滤后生成纯文本摘要，**只推送到显式配置的 owner 私聊**。

## 配置

在 bridge 的 `config.yaml` 中启用（路径相对配置文件或绝对路径）：

```yaml
plugins:
  automation:
    path: /absolute/path/to/packages/automation
    options:
      # 必填：必须是正整数，且必须属于 config.users 中的 owner QQ 列表。
      owner_qq: 10001

      # 可选：IANA 时区（影响 cron 与静默时段的本地时间）；省略时使用主机本地时区。
      timezone: Asia/Shanghai

      # 可选：静默时段（本地 HH:MM，支持跨午夜，例如 23:00 -> 07:00）。
      # 静默期间不拉取、不推进 seen/etag 状态，只把 next_run_at 延后 5 分钟。
      quiet_hours:
        start: "23:00"
        end: "07:30"

      fetch_timeout_ms: 15000       # 拉取源超时，默认 15000
      max_items_per_digest: 8       # 默认每条摘要最多条数，默认 8
      digest_max_chars: 1800        # 摘要最大字符数，默认 1800
      retry_base_ms: 60000          # 失败退避基数，默认 60000（1 分钟）
      retry_max_ms: 1800000         # 失败退避上限，默认 1800000（30 分钟）

      jobs:
        - id: ai-blogs              # 唯一；仅小写字母、数字、'-'、'_'
          enabled: true             # 默认 true
          # schedule 支持字符串或对象：
          #   "every 30m" / "every 2h" / "every 1d" / "every 30s"
          #   "at 2026-12-31T00:00:00Z"（必须带显式时区偏移 Z 或 ±HH:MM）
          #   "0 9 * * *"（cron 表达式，解析时用 croner 校验）
          #   对象：{ type: cron, expr: "0 9 * * *", timezone: Asia/Shanghai }
          #         { type: every, ms: 7200000 }
          #         { type: at, at: "2026-12-31T00:00:00+08:00" }
          schedule: "0 9 * * *"
          source:
            kind: bestblogs
            # 可选，默认 https://www.bestblogs.dev/zh/feeds/rss
            feed_url: https://www.bestblogs.dev/zh/feeds/rss
            category: AI
            type: article
            language: zh
            timeFilter: 1w
            minScore: 85
            keyword: agent
            featured: true
            qualified: true
          filter:
            keywords: ["agent", "llm"]       # 任一命中（大小写不敏感，匹配标题/摘要/正文/tags）
            exclude_keywords: ["招聘", "ad"]  # 任一命中即排除
            categories: ["AI"]               # 非空时要求条目标签包含其一
            min_score: 85                    # 条目无 score 或低于阈值时排除
            judge:
              enabled: false
              # Jev 语义相关性过滤：启用且缺少密钥环境变量时直接报错，不静默降级。
              url: https://api.typesafe.ai/v1/systemone
              model: jev-1.14.0
              api_key_env: JEV_API_KEY
              timeout_ms: 20000
          digest:
            max_items: 8                     # 覆盖全局 max_items_per_digest
            use_agent_summary: false         # true 时调用无状态 context.agent.complete
            title: AI 每日摘要               # 默认「自动摘要：<job id>」

        - id: rss-example
          schedule:
            type: every
            ms: 1800000
          source:
            kind: rss
            url: https://example.com/feed.xml
          filter:
            keywords: []
          digest:
            title: 示例 RSS
```

### 选项校验

- `owner_qq` 必填且为正整数；`setup` 时校验它属于上下文中的 `ownerQqs`（配置里 `role: owner` 的用户），否则 `setup` 抛错，插件加载失败。
- `schedule` 的 cron 表达式在解析（`parseAutomationOptions`）时通过 `croner` 校验，非法表达式立即报错；`every` 时长必须为正；`at` 必须是带显式时区偏移（`Z` 或 `±HH:MM`）的 ISO8601 时间，缺少偏移直接报错，`at` 对象不再接受 `timezone` 字段。
- `quiet_hours.start/end` 必须是 `HH:MM`，且不能相等；`timezone` 必须是合法 IANA 时区（用于 cron 与静默时段/摘要本地时间；`at` 的时间由字符串自身偏移决定）。
- RSS 源必须有合法 http(s) `url`；BestBlogs 只保留 RSS 模式，只接受规范字段 `feed_url`、`category`、`type`、`language`、`timeFilter`、`minScore`、`keyword`、`featured`、`qualified`，已删除的 `mode` / `api_url` / `api_key_env` 与 snake/camel 别名（如 `time_filter` / `min_score` / `feedUrl`）会作为未知字段报错；参数类型非法、环境变量名非法等都会在解析时报带路径上下文的 `AutomationOptionsError`。
- `filter.judge.timeout_ms` 上限 60000；`retry_max_ms` 不得小于 `retry_base_ms`。

## 运行语义

- **首次拉取**（`initialized=false`）：把拉取到的全部条目写入 `seen_items`，保存 `etag` / `last_modified` / `initialized=true`，**不推送**（建立基线）。
- **去重**：按 `sourceId+externalId`（`job.id` + 条目 id/guid/链接）以及规范化 URL 的 SHA-256（`canonicalUrlHash`：小写 host、去 fragment、去 `utm_*`/`ref`/`spm` 等追踪参数、去末尾斜杠、排序 query）双路去重；批量去重与摘要去重共用 `normalize.ts` 的 `filterDuplicateEntries` / `dedupeSourceItems`。
- **源解析**：RSS 2.0 / RSS 1.0 (RDF) / Atom / JSON Feed 由 `feedsmith` 自动识别并解析；网络层保留带 `status`/`url` 的 `FeedFetchError`、超时/外部取消（`AbortSignal.timeout` + `AbortSignal.any`）与相对链接解析。
- **HTTP 304**：发送 `If-None-Match` / `If-Modified-Since`；收到 304 时不重复处理，只保存成功状态与下次运行时间。
- **过滤**：确定性关键词/排除词/分类标签/分数过滤后，如启用 `filter.judge.enabled` 则对候选逐条调用 `JudgeClient` 的 boolean 语义相关性判定（通过 `@opencode-qq/judge`）。Judge 失败抛出 `JudgeError`，缺少 `api_key_env` 指定环境变量时抛出 `JudgeConfigurationError`，**不 fail-open**，整次任务按失败退避处理且不推进 seen/etag 状态。
- **摘要与发送**：`buildDigest` 生成纯文本（标题、每条标题/来源/分数/URL/简短摘要），按 `digest_max_chars` 截断；`use_agent_summary: true` 时调用注入的无状态 `agent.complete`，失败原样抛出。只有摘要生成与发送都成功后才会 `markSeen` 并保存 `etag` / `last_modified` / `initialized`。发送目标固定为构造时传入的 owner 私聊：`{ type: "private", userId: ownerQq, chatKey: "private:<ownerQq>" }`，没有群聊或他人推送入口。
- **失败退避**：失败写 `last_status="error"`、`last_error`、`failure_count+1`，下次运行时间为 `now + min(retry_max_ms, retry_base_ms * 2^(failure_count-1))`；成功后重置 `failure_count=0`、清空 `last_error`。
- **静默时段**：不拉取、不写 seen/etag/initialized，只把 `next_run_at` 设为 `now + 5 分钟`；静默结束后的到期 tick 正常执行。
- **并发**：同一 job 不会并发执行（重复触发复用同一 in-flight Promise）；不同 job 串行执行；`stop()` 会 abort 在途请求并等待全部任务释放。
- **定时器上限**：等待延迟 clamp 到 Node 的 32 位上限 `2_147_483_647`ms；超长间隔（如 `every 30d` 或远期 cron/at）触发后会按剩余时间重新 arm，不会溢出为 1ms 忙循环。
- **一次性 `at`**：已过期且从未运行的任务在启动时立即执行（`next_run_at = now`）；成功执行后 `next_run_at = null`，不会重复运行；时间字符串必须带显式偏移，按绝对时刻解析。
- **持久化**：SQLite 位于 `<plugin dataDir>/automation.db`（默认 `<storage.plugins_dir>/automation/automation.db`），包含 `jobs` 状态表与 `seen_items` 表；重启后保留 `next_run_at`、`etag`、`last_modified`、`initialized` 与已见记录。旧库残留的 `cursor_json` 列不再读写、无需迁移。

## 管理端与命令

- Admin API（挂在 `/admin/api/plugins/automation`，继承 core 管理员会话/CSRF/loopback 校验）：
  - `GET /admin/api/plugins/automation/status`：返回 owner、时区、静默时段及各 job 的调度/运行状态、`lastStatus`、`lastError`、`failureCount`、`nextRunAt`、`lastRunAt`、`initialized` 等；**不含任何密钥值**（只显示环境变量名）。
  - `POST /admin/api/plugins/automation/jobs/:id/run`：手动触发一次任务并返回 `JobRunResult`（`status` 为 `initialized` / `not_modified` / `no_new_items` / `sent` / `quiet_hours` / `error`）；未知任务返回 404 JSON。
- QQ 命令（仅 owner、仅私聊）：
  - `!automation` 或 `!automation list`：查看任务列表与最近状态/下次运行时间。
  - `!automation run <id>`：手动执行指定任务并返回中文结果（静默时段同样会延后而非拉取）。

## 存储与错误语义

- 数据库字段：`jobs(job_id PK, next_run_at, last_run_at, last_status, last_error, failure_count, etag, last_modified, initialized, updated_at)`；`seen_items(source_id, external_id, url_hash, first_seen_at, PRIMARY KEY(source_id, external_id))`。
- 网络/HTTP 失败、解析失败抛带 `status` 与 `url` 的 `FeedFetchError`；BestBlogs 仅通过 RSS 抓取，不存在 API 模式、API key 或响应 envelope 处理。
- 所有错误均按错误模型处理：不静默兜底、不吞错；失败任务按退避重试，完整错误摘要写入 `last_error` 并记录日志。

## 开发与测试

```bash
pnpm build:sdk && pnpm build:judge
pnpm --dir packages/automation typecheck
pnpm --dir packages/automation build
pnpm vitest run tests/unit/automation-package.test.ts
pnpm lint:arch
```

单元测试注入 fake fetch/clock/judge/agent，不使用真实网络、NapCat、QQ 或 OpenCode。
