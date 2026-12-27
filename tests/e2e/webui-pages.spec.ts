import { expect, type Page, test } from "@playwright/test";

const PASSWORD = "webui-test-password";

async function login(page: Page): Promise<void> {
  await page.goto("/admin");
  const password = page.getByRole("textbox", { name: "管理员密码" });
  if (await password.isVisible().catch(() => false)) {
    await password.fill(PASSWORD);
    await page.getByRole("button", { name: "进入管理台" }).click();
  }
  await expect(page.getByRole("link", { name: "插件管理" })).toBeVisible();
}

function localDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

test("settings OpenCode resources imports and deletes MCP and toggles a skill", async ({
  page,
}) => {
  await login(page);
  await page.goto("/admin/settings");
  await page.getByRole("tab", { name: "OpenCode 资源" }).click();

  await expect(page.getByText("MCP 服务器", { exact: true })).toBeVisible();
  await expect(page.getByText("fixture-local", { exact: true })).toBeVisible();
  await expect(page.getByText("fixture-remote", { exact: true })).toBeVisible();
  await expect(page.getByText("demo-skill", { exact: true }).first()).toBeVisible();

  await page.getByRole("button", { name: "导入 JSON" }).click();
  const importDialog = page.getByRole("dialog");
  await importDialog.getByLabel("MCP 导入 JSON").fill(
    JSON.stringify({
      "e2e-imported": {
        type: "remote",
        url: "https://example.com/e2e",
        headers: { Authorization: "Bearer {env:E2E_TOKEN}" },
      },
    }),
  );
  await importDialog.getByRole("button", { name: "导入并保存" }).click();
  await expect(page.getByText(/已导入 1 个 MCP 服务器/).first()).toBeVisible();
  await expect(importDialog).toBeHidden();
  await expect(page.getByText("e2e-imported", { exact: true })).toBeVisible();
  await expect(page.getByText("https://example.com/e2e", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "删除 MCP e2e-imported" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "删除", exact: true }).click();
  await expect(page.getByText(/已删除 MCP 服务器 e2e-imported/).first()).toBeVisible();
  await expect(page.getByText("e2e-imported", { exact: true })).toHaveCount(0);

  const toggle = page.getByRole("switch", { name: "demo-skill 启用" });
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await expect(page.getByText(/已禁用技能 demo/).first()).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(page.getByText(/已启用技能 demo/).first()).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
});

test("settings triggers adds, saves and removes keywords", async ({ page }) => {
  await login(page);
  await page.goto("/admin/settings?tab=triggers");

  await expect(page.getByText("消息触发规则", { exact: true })).toBeVisible();
  const keywordInput = page.getByRole("textbox", { name: "群聊关键词", exact: true });
  await keywordInput.fill("小助手");
  await page.getByRole("button", { name: "添加群聊关键词" }).click();
  await expect(page.getByRole("button", { name: "删除关键词 小助手" })).toBeVisible();

  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText(/触发规则已保存/).first()).toBeVisible();

  await page.reload();
  await expect(page.getByRole("button", { name: "删除关键词 小助手" })).toBeVisible();

  await page.getByRole("button", { name: "删除关键词 小助手" }).click();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText(/触发规则已保存/).first()).toBeVisible();

  await page.reload();
  await expect(page.getByRole("button", { name: "删除关键词 小助手" })).toHaveCount(0);
});

test("audit filters on the server and opens a formatted detail dialog", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await page.goto("/admin/audit");

  await expect(
    page.getByRole("button", { name: "查看审计详情：admin.login" }).first(),
  ).toBeVisible();
  await page.getByRole("combobox", { name: "动作筛选" }).click();
  await page.getByRole("option", { name: "run.completed" }).click();

  const detailButton = page.getByRole("button", { name: "查看审计详情：run.completed" }).first();
  await expect(detailButton).toBeVisible();
  await expect(page.getByRole("button", { name: "查看审计详情：admin.login" })).toHaveCount(0);

  await detailButton.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("heading", { name: "run.completed" })).toBeVisible();
  await expect(dialog.getByText(/"runId": "run-fixture-1"/)).toBeVisible();
  await dialog.getByRole("button", { name: "复制 JSON" }).click();
  await expect(page.getByText(/已复制/).first()).toBeVisible();
  await dialog.getByRole("button", { name: "关闭" }).click();
  await expect(dialog).toBeHidden();
});

test("usage shows today's data, date range trend and filters", async ({ page }) => {
  await login(page);
  await page.goto("/admin/usage");

  await expect(page.getByText("每日趋势", { exact: true })).toBeVisible();
  await expect(page.getByRole("cell", { name: "demo", exact: true }).first()).toBeVisible();
  await expect(page.getByText("1 天", { exact: true })).toBeVisible();

  const yesterday = localDateKey(new Date(Date.now() - 24 * 60 * 60 * 1000));
  await page.locator("#usage-from").fill(yesterday);
  await expect(page.getByText("2 天", { exact: true })).toBeVisible();

  await page.getByRole("combobox", { name: "项目筛选" }).click();
  await page.getByRole("option", { name: "demo" }).click();
  await expect(page.getByRole("cell", { name: "demo", exact: true })).toHaveCount(2);
  await page.getByRole("combobox", { name: "成员筛选" }).click();
  await page.getByRole("option", { name: "成员 20000" }).click();
  await expect(page.getByRole("cell", { name: "20000", exact: true }).first()).toBeVisible();
});

test("projects pick a live OpenCode agent and agents page lists live agents", async ({ page }) => {
  await login(page);
  await page.goto("/admin/projects");

  await page.getByRole("button", { name: "编辑项目 demo" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("combobox", { name: "项目 Agent" })).toBeVisible();
  await expect(dialog.getByLabel("默认 model")).toHaveCount(0);
  await dialog.getByRole("combobox", { name: "项目 Agent" }).click();
  await expect(page.getByRole("option", { name: "继承默认 Agent" })).toBeVisible();
  await page.getByRole("option", { name: "Build（build）" }).click();
  await dialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("项目配置已保存").first()).toBeVisible();
  await expect(page.getByRole("row", { name: /demo/ }).first()).toContainText("build");

  await page.getByRole("button", { name: "编辑项目 demo" }).click();
  const revertDialog = page.getByRole("dialog");
  await revertDialog.getByRole("combobox", { name: "项目 Agent" }).click();
  await page.getByRole("option", { name: "继承默认 Agent" }).click();
  await revertDialog.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("项目配置已保存").first()).toBeVisible();
  await expect(page.getByRole("row", { name: /demo/ }).first()).toContainText("继承默认");

  await page.goto("/admin/agents");
  await expect(page.getByText("OpenCode 实时 Agents")).toBeVisible();
  await expect(page.getByText("Build", { exact: false }).first()).toBeVisible();
});

const NAPCAT_WEBUI_URL = "http://127.0.0.1:6099/webui?token=fixture-napcat-token";

async function mockNapCatLogin(
  page: Page,
  options: { loginOk: boolean; online?: boolean | null; selfId?: number | null },
): Promise<void> {
  const { loginOk } = options;
  await page.route("**/admin/api/napcat/login", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        configured: true,
        configuredReason: null,
        webuiUrl: NAPCAT_WEBUI_URL,
        tokenAvailable: true,
        loginOk,
        online: options.online ?? null,
        connected: true,
        selfId: options.selfId ?? (loginOk ? 123456789 : 10000),
        qrcodeAvailable: true,
        qrcodeVersion: "fixture-v1",
        qrcodeUpdatedAt: Date.now(),
      }),
    });
  });
}

async function mockConnections(
  page: Page,
  options: { online: boolean | null; loginOk: boolean | null; lastError?: string | null },
): Promise<void> {
  await page.route("**/admin/api/connections*", async (route) => {
    const request = route.request();
    if (
      request.method() !== "GET" ||
      new URL(request.url()).pathname !== "/admin/api/connections"
    ) {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        envPath: "/tmp/fixture/.env",
        envHash: "fixture-hash",
        napcat: {
          url: "ws://127.0.0.1:3001",
          tokenConfigured: true,
          status: {
            connected: true,
            online: options.online,
            loginOk: options.loginOk,
            selfId: 10000,
            lastConnectedAt: Date.now(),
            lastEventAt: Date.now(),
            lastError: options.lastError ?? null,
          },
        },
      }),
    });
  });
}

test("dashboard shows NapCat login QR card with token URL and open link", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await mockNapCatLogin(page, { loginOk: false });
  await login(page);
  await page.goto("/admin");

  await expect(page.getByText("NapCat 登录", { exact: true })).toBeVisible();
  const qr = page.getByRole("img", { name: "NapCat 登录二维码" });
  await expect(qr).toBeVisible();
  await expect(qr).toHaveAttribute("src", /\/admin\/api\/napcat\/qrcode\?v=/);
  await expect(page.getByText("需要扫码登录")).toBeVisible();

  const expectedUrl = NAPCAT_WEBUI_URL;
  const urlInput = page.getByLabel("NapCat WebUI 地址");
  await expect(urlInput).toHaveValue(expectedUrl);
  const openLink = page.getByRole("link", { name: "打开 NapCat WebUI" });
  await expect(openLink).toHaveAttribute("href", expectedUrl);
  await expect(openLink).toHaveAttribute("target", "_blank");
  await expect(openLink).toHaveAttribute("rel", /noopener/);
  await expect(openLink).toHaveAttribute("rel", /noreferrer/);

  await page.getByRole("button", { name: "复制地址" }).click();
  await expect(page.getByText("已复制 NapCat WebUI 地址").first()).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(expectedUrl);
});

test("dashboard NapCat card shows offline QQ with WebUI guidance instead of logged in", async ({
  page,
}) => {
  await mockNapCatLogin(page, { loginOk: false, online: false, selfId: 10000 });
  await mockConnections(page, {
    online: false,
    loginOk: false,
    lastError: "QQ account is offline",
  });
  await login(page);
  await page.goto("/admin");

  await expect(page.getByText("QQ 已离线", { exact: true })).toBeVisible();
  await expect(page.getByText("QQ 已登录", { exact: true })).toHaveCount(0);
  await expect(page.getByText("需要扫码登录", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/OneBot 仍连接，但 QQ 账号已离线/)).toBeVisible();
  await expect(page.getByRole("img", { name: "NapCat 登录二维码" })).toBeVisible();
  await expect(page.getByLabel("NapCat WebUI 地址")).toHaveValue(NAPCAT_WEBUI_URL);
  await expect(page.getByRole("link", { name: "打开 NapCat WebUI" })).toBeVisible();

  await page.goto("/admin/settings?tab=connections");
  await expect(page.getByText("QQ 已离线", { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/OneBot get_status 报告 QQ 账号已离线/)).toBeVisible();
  await expect(page.getByText("QQ 登录态失效", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/get_login_info 失败/)).toHaveCount(0);
  await expect(page.getByLabel("NapCat WebUI 地址")).toHaveValue(NAPCAT_WEBUI_URL);
});

test("settings connections shows the compact NapCat login entry", async ({ page }) => {
  await mockNapCatLogin(page, { loginOk: false });
  await login(page);
  await page.goto("/admin/settings?tab=connections");

  await expect(page.getByText("NapCat 登录", { exact: true })).toBeVisible();
  await expect(page.getByRole("img", { name: "NapCat 登录二维码" })).toBeVisible();
  await expect(page.getByLabel("NapCat WebUI 地址")).toHaveValue(NAPCAT_WEBUI_URL);
});

test("dashboard NapCat card folds the QR after QQ login", async ({ page }) => {
  await mockNapCatLogin(page, { loginOk: true, online: true });
  await login(page);
  await page.goto("/admin");

  await expect(page.getByText("QQ 已登录", { exact: true })).toBeVisible();
  await expect(page.getByText("QQ 123456789")).toBeVisible();
  await expect(page.getByRole("img", { name: "NapCat 登录二维码" })).toHaveCount(0);
  await page.getByRole("button", { name: "显示登录二维码" }).click();
  await expect(page.getByRole("img", { name: "NapCat 登录二维码" })).toBeVisible();
  await expect(page.getByRole("link", { name: "打开 NapCat WebUI" })).toBeVisible();
});

test("agents page creates and deletes a custom agent with confirmation", async ({ page }) => {
  await login(page);
  await page.goto("/admin/agents");
  await expect(page.getByText(/profile:/)).toBeVisible();
  await expect(page.getByText(/agents:/)).toBeVisible();

  await page.getByRole("button", { name: "新建" }).click();
  const createDialog = page.getByRole("dialog");
  await createDialog.getByLabel("文件名").fill("temp-delete-agent.md");
  await createDialog.getByRole("button", { name: "创建" }).click();
  await expect(page.getByText(/Agent 已创建/).first()).toBeVisible();
  await expect(page.getByText("temp-delete-agent.md").first()).toBeVisible();

  await page.getByRole("button", { name: "删除", exact: true }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByText(/删除 Agent temp-delete-agent\.md/)).toBeVisible();
  await confirm.getByRole("button", { name: "确认删除" }).click();
  await expect(page.getByText(/Agent 已删除/).first()).toBeVisible();
  await expect(page.getByText("temp-delete-agent.md")).toHaveCount(0);
});

test("audit Agent 运行 tab lists traces, filters, opens the drawer tree and span details", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await login(page);
  await page.goto("/admin/audit?tab=traces");

  await expect(page.getByRole("tab", { name: "Agent 运行" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const completedRow = page.getByRole("button", { name: "查看运行追踪：run-fixture-1" });
  const failedRow = page.getByRole("button", { name: "查看运行追踪：run-fixture-failed" });
  await expect(completedRow).toBeVisible();
  await expect(failedRow).toBeVisible();

  await page.getByRole("combobox", { name: "状态筛选" }).click();
  await page.getByRole("option", { name: /失败 \(failed\)/ }).click();
  await expect(failedRow).toBeVisible();
  await expect(completedRow).toHaveCount(0);
  await page.getByRole("button", { name: "重置" }).click();
  await expect(completedRow).toBeVisible();

  await page.getByRole("combobox", { name: "项目筛选" }).click();
  await page.getByRole("option", { name: "roleplay" }).click();
  await expect(failedRow).toBeVisible();
  await expect(completedRow).toHaveCount(0);
  await page.getByRole("button", { name: "重置" }).click();
  await expect(completedRow).toBeVisible();

  await completedRow.click();
  await expect(page).toHaveURL(/tab=traces/);
  await expect(page).toHaveURL(/run=run-fixture-1/);
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText("run-fixture-1", { exact: true })).toBeVisible();
  await expect(drawer.getByRole("button", { name: "查看 span tool.read" })).toHaveCount(0);
  await drawer.getByRole("button", { name: "全部展开" }).click();
  for (const label of [
    "llm.step",
    "tool.read",
    "tool.mcp__github__search",
    "permission.shell",
    "delivery.text",
    "delivery.image",
  ]) {
    await expect(drawer.getByText(label, { exact: true }).first()).toBeVisible();
  }
  await expect(drawer.getByText("MCP · github", { exact: true })).toBeVisible();
  await expect(drawer.getByText(/内容未保存/).first()).toBeVisible();

  await drawer.getByRole("button", { name: "查看 span tool.mcp__github__search" }).click();
  await expect(drawer.getByText("Span 详情", { exact: true })).toBeVisible();
  await expect(drawer.getByText(/Attributes JSON/)).toBeVisible();
  await expect(drawer.getByText(/"mcpServer": "github"/)).toBeVisible();
  await drawer.getByRole("button", { name: "复制 JSON" }).click();
  await expect(page.getByText(/Span JSON 已复制/).first()).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("mcpServer");

  await drawer.getByRole("button", { name: "全部折叠" }).click();
  await expect(drawer.getByRole("button", { name: "查看 span tool.read" })).toHaveCount(0);
  await drawer.getByRole("button", { name: "全部展开" }).click();
  await expect(drawer.getByRole("button", { name: "查看 span tool.read" })).toBeVisible();
  await drawer.getByRole("button", { name: "折叠 run" }).click();
  await expect(drawer.getByRole("button", { name: "查看 span tool.read" })).toHaveCount(0);
  await drawer.getByRole("button", { name: "展开 run" }).click();
  await expect(drawer.getByRole("button", { name: "查看 span tool.read" })).toBeVisible();

  await drawer.getByRole("button", { name: "关闭" }).click();
  await expect(drawer).toHaveCount(0);

  await failedRow.click();
  const failedDrawer = page.getByRole("dialog");
  await expect(failedDrawer).toBeVisible();
  await expect(failedDrawer.getByText("provider.transport: ECONNREFUSED").first()).toBeVisible();
  await expect(failedDrawer.locator('[data-status="error"]').first()).toBeVisible();
});

test("audit event detail opens the related trace and URL query restores the drawer", async ({
  page,
}) => {
  await login(page);
  await page.goto("/admin/audit");

  await expect(page.getByRole("tab", { name: "事件日志" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByRole("link", { name: "运行追踪" })).toHaveCount(0);
  await page.getByRole("combobox", { name: "动作筛选" }).click();
  await page.getByRole("option", { name: "run.completed" }).click();
  await expect(page.getByRole("button", { name: "查看审计详情：run.completed" })).toBeVisible();

  await page.getByRole("button", { name: "查看审计详情：run.completed" }).first().click();
  const auditDialog = page.getByRole("dialog");
  await expect(auditDialog.getByRole("button", { name: "查看对应 Trace" })).toBeVisible();
  await auditDialog.getByRole("button", { name: "查看对应 Trace" }).click();

  await expect(page).toHaveURL(/tab=traces/);
  await expect(page).toHaveURL(/run=run-fixture-1/);
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText(/内容未保存/).first()).toBeVisible();

  await page.reload();
  const restoredDrawer = page.getByRole("dialog");
  await expect(restoredDrawer).toBeVisible();
  await restoredDrawer.getByRole("button", { name: "全部展开" }).click();
  await expect(restoredDrawer.getByText("tool.mcp__github__search", { exact: true })).toBeVisible();

  await page.goto("/admin/audit?tab=traces&run=run-does-not-exist");
  const missingDrawer = page.getByRole("dialog");
  await expect(missingDrawer.getByText("无法加载运行追踪", { exact: true })).toBeVisible();
  await expect(missingDrawer.getByText(/运行追踪不存在/).first()).toBeVisible();
  await expect(missingDrawer.getByText(/不会生成 Trace/)).toBeVisible();
});

test("audit trace drawer has no horizontal overflow on a mobile viewport", async ({ page }) => {
  await login(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/admin/audit?tab=traces&run=run-fixture-1");
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  await expect(drawer.getByText(/内容未保存/).first()).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
  await drawer.getByRole("button", { name: "关闭" }).click();
  await expect(drawer).toHaveCount(0);
});
