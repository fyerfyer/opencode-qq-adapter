import { DEFAULT_OPENCODE_PORT } from "./template.js";
import type { SetupResult } from "./types.js";

export function formatSetupSummary(result: SetupResult): string[] {
  const lines: string[] = [];
  lines.push("");
  lines.push("Next steps:");
  if (result.napcatMode === "docker") {
    if (result.napcatStarted) {
      lines.push("1. Open the NapCat WebUI and scan the QQ login QR code:");
      lines.push(`   ${result.webuiUrl ?? "http://127.0.0.1:6099/webui"}`);
      lines.push("   If the token changes after login, run: docker logs -f opencode-qq-napcat");
    } else {
      lines.push("1. NapCat Docker did not start. Fix Docker/ports and rerun setup.");
    }
  } else if (result.napcatMode === "existing") {
    lines.push(
      "1. Using the existing NapCat. Fix any token/connection warning above before starting.",
    );
  } else {
    lines.push("1. Start NapCat and add a WebSocket server in its network settings:");
    lines.push(`   URL:   ${result.napcatUrl}`);
    lines.push(`   Token: ${result.napcatAccessToken || "(empty)"}`);
  }
  lines.push(
    "2. Start OpenCode separately with the QQ profile (keeps your coding profile isolated):",
  );
  lines.push(
    `   OPENCODE_CONFIG_DIR=${quoteShellArg(result.openCodeConfigDir)} opencode serve --hostname 127.0.0.1 --port ${openCodePortFromUrl(result.openCodeUrl)}`,
  );
  lines.push(`   This config connects to ${result.openCodeUrl} (opencode.service.mode: off).`);
  lines.push("   For a single-profile setup, start your OpenCode service with the same");
  lines.push("   OPENCODE_CONFIG_DIR and update opencode.service.base_url accordingly.");
  if (result.serviceInstalled) {
    lines.push("3. systemd user service installed and started:");
    lines.push(`   ${result.serviceUnitPath ?? "opencode-qq.service"}`);
    lines.push("   Check: opencode-qq service status / opencode-qq service logs -f");
  } else {
    lines.push("3. Install and start the bridge as a systemd user service (recommended):");
    lines.push(`   opencode-qq service install --config ${result.configPath}`);
    lines.push("   Or start in foreground:");
    lines.push("   Source checkout: pnpm build && pnpm start");
    lines.push(`   Installed CLI:  opencode-qq start --config ${result.configPath}`);
  }
  lines.push("4. Open the local admin WebUI after the bridge starts:");
  lines.push(`   ${result.adminUrl}`);
  if (result.adminPassword !== null) {
    lines.push("   Use the admin password shown at the end of this output.");
  } else {
    lines.push("   Admin is already initialized; the existing password was kept.");
    lines.push("   If you do not know it, reset it with:");
    lines.push(`   opencode-qq admin reset-password --config ${result.configPath}`);
  }
  lines.push("5. Send `!ping` to the bot in a QQ private chat.");
  lines.push("");
  lines.push(`Config:      ${result.configPath}`);
  lines.push(`Environment: ${result.envPath}`);
  lines.push(`Data dir:    ${result.dataDir}`);
  lines.push(`Profile:     ${result.openCodeConfigDir}`);
  lines.push(`OpenCode:    ${result.openCodeUrl}`);
  lines.push(`Agent:       ${result.agentId ?? "OpenCode default"}`);
  if (result.agentPath !== null) lines.push(`Agent file:  ${result.agentPath}`);
  if (result.pluginPath !== null) lines.push(`Plugin:      ${result.pluginPath}`);
  lines.push(`Admin UI:    ${result.adminUrl}`);
  if (result.adminPassword !== null) {
    lines.push(`Admin pass:  ${result.adminPassword}`);
    lines.push("             Change it after the first login.");
  } else {
    lines.push("Admin pass:  unchanged (existing password still works)");
    lines.push(
      `             If forgotten, reset: opencode-qq admin reset-password --config ${result.configPath}`,
    );
  }
  if (result.webuiUrl !== null) lines.push(`NapCat UI:   ${result.webuiUrl}`);
  return lines;
}

function openCodePortFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.port.length > 0) return parsed.port;
  } catch {
    // Fall through to the default below.
  }
  return String(DEFAULT_OPENCODE_PORT);
}

function quoteShellArg(value: string): string {
  if (/^[A-Za-z0-9_./:@%+,-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
