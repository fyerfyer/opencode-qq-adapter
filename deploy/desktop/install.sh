#!/usr/bin/env bash
# 用户级安装：bridge systemd --user、桌面入口、图标与 opencode-qq CLI。
# 不需要 sudo，不写 /usr；config/ 与 var/ 始终留在仓库目录。
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
SERVICE="opencode-qq.service"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_PATH="$UNIT_DIR/$SERVICE"
BIN_DIR="${HOME}/.local/bin"
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
ICON_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/scalable/apps"
DESKTOP_PATH="$APP_DIR/opencode-qq.desktop"
ICON_PATH="$ICON_DIR/opencode-qq.svg"
CLI_PATH="$BIN_DIR/opencode-qq"
CONFIG_PATH="$ROOT/config/config.yaml"
LAUNCHER_SOURCE="$ROOT/deploy/desktop/opencode-qq"

usage() {
  cat <<'EOF'
用法: bash deploy/desktop/install.sh [--uninstall]

安装到用户目录（无需 sudo）：
  ~/.config/systemd/user/opencode-qq.service
  ~/.local/bin/opencode-qq
  ~/.local/share/applications/opencode-qq.desktop
  ~/.local/share/icons/hicolor/scalable/apps/opencode-qq.svg

同时复用 `node dist/main.js service install --config <root>/config/config.yaml --no-linger`
安装并启动 bridge（只管理 opencode-qq.service，不触碰 OpenCode 或 NapCat）。

卸载会停止并删除 bridge unit 与桌面入口，保留仓库内 config/ 与 var/。
EOF
}

find_node() {
  if [[ -n "${OPENCODE_QQ_NODE:-}" && -x "${OPENCODE_QQ_NODE}" ]]; then
    printf '%s\n' "${OPENCODE_QQ_NODE}"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  local candidate
  for candidate in "$HOME/.nvm/versions/node"/*/bin/node /usr/local/bin/node /usr/bin/node; do
    if [[ -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

render() {
  sed -e "s|@CLI@|$CLI_PATH|g" -e "s|@ROOT@|$ROOT|g" "$1"
}

uninstall() {
  if [[ -f "$LAUNCHER_SOURCE" ]]; then
    bash "$LAUNCHER_SOURCE" stop >/dev/null 2>&1 || true
  fi
  local node=""
  if node=$(find_node) && [[ -f "$ROOT/dist/main.js" ]]; then
    if ! "$node" "$ROOT/dist/main.js" service uninstall >/dev/null 2>&1; then
      systemctl --user disable --now "$SERVICE" >/dev/null 2>&1 || true
      rm -f "$UNIT_PATH"
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
  else
    systemctl --user disable --now "$SERVICE" >/dev/null 2>&1 || true
    rm -f "$UNIT_PATH"
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  rm -f "$DESKTOP_PATH" "$ICON_PATH" "$CLI_PATH"
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true
  fi
  if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -f -t "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor" >/dev/null 2>&1 || true
  fi
  echo "已卸载用户级集成；config/ 与 var/ 未删除。"
}

if [[ "${1:-}" == "--uninstall" ]]; then
  uninstall
  exit 0
fi
if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then
  echo "systemd --user 未运行；请在登录的桌面会话中执行本脚本" >&2
  exit 1
fi

NODE_BIN=$(find_node || true)
if [[ -z "$NODE_BIN" ]]; then
  echo "未找到 node（需要 Node >= 22.11）" >&2
  exit 1
fi
if ! "$NODE_BIN" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 11) ? 0 : 1)'; then
  echo "Node 版本过低: $("$NODE_BIN" -v)，需要 >= 22.11" >&2
  exit 1
fi

if [[ ! -f "$ROOT/dist/main.js" || ! -f "$ROOT/dist/webui/index.html" ]]; then
  echo "缺少构建产物。请先在仓库根执行: pnpm build" >&2
  exit 1
fi
if [[ ! -f "$CONFIG_PATH" ]]; then
  echo "缺少配置文件：$CONFIG_PATH（先运行 opencode-qq setup 或创建 config/config.yaml）" >&2
  exit 1
fi

mkdir -p "$UNIT_DIR" "$BIN_DIR" "$APP_DIR" "$ICON_DIR" "$ROOT/var/logs"
chmod +x "$LAUNCHER_SOURCE"

render "$ROOT/deploy/desktop/opencode-qq.desktop" > "$DESKTOP_PATH"
install -m 644 "$ROOT/deploy/desktop/opencode-qq.svg" "$ICON_PATH"
ln -sfn "$LAUNCHER_SOURCE" "$CLI_PATH"

"$NODE_BIN" "$ROOT/dist/main.js" service install --config "$CONFIG_PATH" --no-linger

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APP_DIR" >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor" >/dev/null 2>&1 || true
fi

echo "已安装 OpenCode QQ 桌面入口"
echo "  CLI:     $CLI_PATH"
echo "  Desktop: $DESKTOP_PATH"
echo "  Icon:    $ICON_PATH"
echo "  Unit:    $UNIT_PATH"
echo "  Config:  $CONFIG_PATH"
echo "  Data:    $ROOT/var/"
echo
echo "下一步: opencode-qq open"
echo "诊断:   opencode-qq doctor"
