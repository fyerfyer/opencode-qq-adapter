# @opencode-qq/plugin-manager

Control plane for `opencode-qq-adapter` runtime plugins: package inspection,
safe ZIP extraction, install/update/rollback/uninstall, managed backups and
iframe UI asset tokens.

It is intentionally **not** a marketplace or plugin registry. Plugins are
distributed as npm packages, ZIP archives or local directories; the Runtime
Host stays in the bridge core. The manifest contract is shared with
`@opencode-qq/plugin-sdk/manifest`.

The package has no dependency on bridge internals, `@opencode-qq/memory`,
`@opencode-qq/judge` or `@opencode-qq/roleplay`; the core admin layer supplies
narrow config-editor, runtime-host and audit adapters.
