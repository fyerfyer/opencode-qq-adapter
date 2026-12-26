import { dirname } from "node:path";

export const BRIDGE_UNIT = "opencode-qq.service";

const DEFAULT_PATH_ENTRIES = [
  "%h/.local/bin",
  "%h/.opencode/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
];

export function renderBridgeUnit(input: {
  packageRoot: string;
  nodePath: string;
  entryPath: string;
  configPath: string;
  envFile?: string;
  configDir?: string;
}): string {
  const pathEntries = [...new Set([dirname(input.nodePath), ...DEFAULT_PATH_ENTRIES])].join(":");
  const envLines = [
    "Environment=NODE_ENV=production",
    `Environment=${quoteEnvironment(`PATH=${pathEntries}`)}`,
    ...(input.configDir
      ? [`Environment=${quoteEnvironment(`OPENCODE_CONFIG_DIR=${input.configDir}`)}`]
      : []),
    ...(input.envFile ? [`EnvironmentFile=-${input.envFile}`] : []),
  ];
  return [
    "[Unit]",
    "Description=OpenCode QQ Adapter",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${input.packageRoot}`,
    ...envLines,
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
