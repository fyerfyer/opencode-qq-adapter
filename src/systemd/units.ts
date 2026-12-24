export const OPENCODE_UNIT = "opencode.service";
export const BRIDGE_UNIT = "opencode-qq.service";

export function renderOpencodeUnit(input: {
  packageRoot: string;
  opencodePath: string;
  opencodeArgs: string[];
  envFile?: string;
  configDir?: string;
}): string {
  const envLines = [
    ...(input.configDir
      ? [`Environment=${quoteEnvironment(`OPENCODE_CONFIG_DIR=${input.configDir}`)}`]
      : []),
    ...(input.envFile ? [`EnvironmentFile=-${input.envFile}`] : []),
  ];
  return [
    "[Unit]",
    "Description=OpenCode V2 service for opencode-qq-adapter",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${input.packageRoot}`,
    `ExecStart=${[input.opencodePath, ...input.opencodeArgs].map(quoteUnitArg).join(" ")}`,
    ...envLines,
    "Restart=on-failure",
    "RestartSec=5",
    "TimeoutStopSec=20",
    "NoNewPrivileges=true",
    "PrivateTmp=true",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function renderBridgeUnit(input: {
  packageRoot: string;
  nodePath: string;
  entryPath: string;
  configPath: string;
  envFile?: string;
}): string {
  return [
    "[Unit]",
    "Description=OpenCode QQ Adapter",
    "After=network-online.target opencode.service",
    "Wants=network-online.target opencode.service",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${input.packageRoot}`,
    ...(input.envFile ? [`EnvironmentFile=-${input.envFile}`] : []),
    `ExecStart=${[input.nodePath, input.entryPath, "start", "--config", input.configPath]
      .map(quoteUnitArg)
      .join(" ")}`,
    "Restart=on-failure",
    "RestartSec=5",
    "TimeoutStopSec=20",
    "KillSignal=SIGTERM",
    "NoNewPrivileges=true",
    "PrivateTmp=true",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function quoteUnitArg(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function quoteEnvironment(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
