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
