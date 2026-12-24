/**
 * Architecture guardrails.
 *
 * Core must stay independent from optional runtime packages, and optional
 * packages must never reach back into core implementation files.
 */
module.exports = {
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: {
      path: "(^|/)(dist|coverage|node_modules|tests/fixtures)/",
    },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: "tsconfig.json" },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default"],
    },
  },
  forbidden: [
    {
      name: "core-no-optional-packages",
      comment: "src/ must not import the optional memory, judge, roleplay or automation packages.",
      severity: "error",
      from: { path: "^src/" },
      to: { path: "^packages/(memory|judge|roleplay|automation)/" },
    },
    {
      name: "core-no-optional-node-modules",
      comment: "Workspace links must not hide core -> optional package imports.",
      severity: "error",
      from: { path: "^src/" },
      to: { path: "node_modules/@opencode-qq/(memory|judge|roleplay|automation)/" },
    },
    {
      name: "memory-no-bridge-or-domain-packages",
      comment: "@opencode-qq/memory is a library and must stay independent.",
      severity: "error",
      from: { path: "^packages/memory/" },
      to: { path: "^(src|packages/(roleplay|judge|plugin-manager|automation))/" },
    },
    {
      name: "judge-no-bridge-or-domain-packages",
      comment: "@opencode-qq/judge is a library and must stay independent.",
      severity: "error",
      from: { path: "^packages/judge/" },
      to: { path: "^(src|packages/(memory|roleplay|plugin-manager|automation))/" },
    },
    {
      name: "roleplay-no-core",
      comment: "Roleplay may depend on plugin-sdk, memory and judge, never on core internals.",
      severity: "error",
      from: { path: "^packages/roleplay/" },
      to: { path: "^src/" },
    },
    {
      name: "automation-no-core-or-other-optional-packages",
      comment: "Automation is a runtime plugin: it may depend on SDK and judge libraries, never on core or other plugins.",
      severity: "error",
      from: { path: "^packages/automation/" },
      to: { path: "^(src|packages/(memory|roleplay|plugin-manager))/" },
    },
    {
      name: "plugin-manager-no-core-or-domain-packages",
      comment: "Plugin Manager is an independent control plane package.",
      severity: "error",
      from: { path: "^packages/plugin-manager/" },
      to: { path: "^(src|packages/(memory|judge|roleplay|automation))/" },
    },
    {
      name: "sdk-no-core-impl",
      comment: "The SDK contract sources must not depend on other core implementation files.",
      severity: "error",
      from: { path: "^src/plugins/(sdk|manifest-contract|storage|testing|ui-protocol)\\.ts$" },
      to: {
        path: "^src/(?!plugins/(sdk|manifest-contract|storage|testing|ui-protocol)\\.ts$)",
      },
    },
    {
      name: "sdk-no-optional-packages",
      comment: "The SDK contract sources must not depend on optional runtime packages.",
      severity: "error",
      from: { path: "^src/plugins/(sdk|manifest-contract|storage|testing|ui-protocol)\\.ts$" },
      to: { path: "^(packages/(memory|judge|roleplay|plugin-manager|automation)/|node_modules/@opencode-qq/(memory|judge|roleplay|plugin-manager|automation)/)" },
    },
    {
      name: "opencode-no-admin",
      comment: "OpenCode integration modules must not depend on admin orchestration.",
      severity: "error",
      from: { path: "^src/opencode/" },
      to: { path: "^src/admin/" },
    },
    {
      name: "config-no-admin",
      comment: "Config modules must not depend on admin orchestration.",
      severity: "error",
      from: { path: "^src/config/" },
      to: { path: "^src/admin/" },
    },
    {
      name: "no-circular",
      comment: "Circular dependencies make module boundaries and tests fragile.",
      severity: "error",
      from: {},
      to: { circular: true },
    },
  ],
};
