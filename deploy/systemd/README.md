# Long-running deployment (systemd user unit)

The bridge ships a `service` command that manages a single systemd user unit,
`opencode-qq.service`. It resolves the absolute Node path, writes the unit (backing
up changed files), runs `daemon-reload`, enables and restarts the unit, waits for it
to become active, and tries `loginctl enable-linger`:

```bash
opencode-qq service install --config ~/.config/opencode-qq/config.yaml
opencode-qq service status
opencode-qq service logs -n 100        # add -f to follow
opencode-qq service doctor
opencode-qq service restart
opencode-qq service rebuild            # pnpm build + restart (source checkout)
opencode-qq service uninstall          # stop/disable/remove unit; keeps config and data
```

`install` requires a built `dist/main.js` (run `pnpm build` first in a source
checkout) and Node.js >= 22.11. The generated unit includes:

- `WorkingDirectory` and absolute Node/entry paths for your checkout;
- `Environment=NODE_ENV=production` and a `PATH` starting with the Node binary
  directory, plus `%h/.local/bin`, `%h/.opencode/bin`, `/usr/local/bin`, `/usr/bin`
  and `/bin`;
- `Environment=OPENCODE_CONFIG_DIR=<dir>` from `opencode.config_dir` (falling back
  to `OPENCODE_CONFIG_DIR` in the install environment) so the bridge and Admin
  agents/MCP/Skills resolve the same dedicated QQ profile;
- `EnvironmentFile=-<config dir>/.env` (missing file is ignored);
- `Restart=on-failure`, `RestartSec=5`, `TimeoutStopSec=20`, `KillSignal=SIGTERM`,
  `NoNewPrivileges=true` and `PrivateTmp=true`.

`install` restarts the bridge and polls `systemctl --user is-active` for up to ~15
seconds. If it fails, the CLI prints the error and the last 30 journal lines
(`journalctl --user -u opencode-qq.service -n 30 --no-pager`). Use `--no-start` to
write/enable without starting, `--no-linger` to skip `loginctl enable-linger`, or
`--unit-dir <path>` for a custom unit directory.

`doctor` checks the config file, Node executable, build artifact, env file, bridge
unit, active state, `linger` and `/health`. A degraded `/health` response (HTTP 200
with OpenCode unavailable) still counts as healthy for the bridge process itself.

## OpenCode is managed separately

The bridge only connects to an OpenCode service; it never starts, restarts or stops
OpenCode and does not install an `opencode.service` unit. Start OpenCode on its own
before or alongside the bridge:

```bash
# Dedicated QQ profile on its own port (recommended; keeps your coding OpenCode separate):
OPENCODE_CONFIG_DIR="$HOME/.local/share/opencode-qq/opencode" \
  opencode serve --hostname 127.0.0.1 --port 4098

# Or use the default service manager with the QQ profile as its only profile:
# OPENCODE_CONFIG_DIR="$HOME/.local/share/opencode-qq/opencode" opencode service start
```

`opencode-qq setup` writes `opencode.config_dir: <data-dir>/opencode` and points
`opencode.service.mode: off` at `http://127.0.0.1:4098`. If no OpenCode service is
reachable, the bridge still starts in a degraded state and `/health` reports
OpenCode as unavailable with a start hint. You can also configure
`opencode.service.mode: external` to discover the default service, but that service
may load your personal profile and is not isolated.

## Manual installation

The checked-in `deploy/systemd/opencode-qq.service` assumes a source checkout at
`~/Projects/opencode-qq-adapter` and Node at `~/.nvm/versions/node/v22.19.0/bin/node`
(OpenCode stays in `PATH` via `%h/.opencode/bin`, but is started separately).
Adjust the paths (and `OPENCODE_CONFIG_DIR` to match your `opencode.config_dir`)
before installing.

For an npm install, point the unit at the global binary/config instead:

```ini
ExecStart=/usr/local/bin/opencode-qq start --config %h/.config/opencode-qq/config.yaml
EnvironmentFile=-%h/.config/opencode-qq/.env
WorkingDirectory=%h
```

```bash
cd ~/Projects/opencode-qq-adapter
pnpm install
pnpm build

mkdir -p ~/.config/systemd/user
cp deploy/systemd/opencode-qq.service ~/.config/systemd/user/

systemctl --user daemon-reload
systemctl --user enable --now opencode-qq.service

# Keep user services running after logout/reboot without an active login:
loginctl enable-linger "$USER"

# Start OpenCode separately with the same profile (not managed by this unit):
OPENCODE_CONFIG_DIR="$HOME/.local/share/opencode-qq/opencode" \
  opencode serve --hostname 127.0.0.1 --port 4098
```

Useful commands:

```bash
systemctl --user status opencode-qq.service
journalctl --user -u opencode-qq.service -f
systemctl --user restart opencode-qq.service
curl -s http://127.0.0.1:8787/health
```

## Why QQ still asks for a QR code sometimes

The bridge process is not what logs out. NapCat holds the QQ login session. A
QR code is required again when QQ invalidates that session, for example after:

- logging the same QQ account in somewhere else or approving a new device;
- a long host/container outage, a clock/timezone jump, or too many restarts;
- QQ risk control on a new account or unusual network.

For a stable bot:

1. Use a dedicated QQ account, not your main account.
2. Keep the NapCat data volume (`data/napcat/qq`) persistent. This repo already
   mounts it; do not delete it during upgrades.
3. Keep the host clock/timezone correct and use `restart: unless-stopped`.
4. Keep the phone that owns the account available for the occasional QR scan.
5. Prefer a wired/stable network and avoid switching public IPs frequently.
6. Do not run a second NapCat instance for the same QQ account at the same time.

NapCat's container is already configured with `restart: unless-stopped` in
`docker-compose.yml`. The `opencode-qq.service` unit above makes the bridge restart
automatically; start OpenCode separately (for example with its own service manager)
if it should also survive reboots.
