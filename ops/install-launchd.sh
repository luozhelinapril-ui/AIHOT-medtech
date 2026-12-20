#!/bin/zsh
# 在 Mac Mini 上安装定时任务：每 30 分钟运行一次 `npm run tick`（到点出刊，平时每 2 小时采集一轮）。
# 用法：zsh ops/install-launchd.sh      卸载：zsh ops/install-launchd.sh uninstall
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="com.aihot-medtech.tick"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
mkdir -p "$ROOT/ops/logs" "$HOME/Library/LaunchAgents"

if [[ "$1" == "uninstall" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "已卸载 $LABEL"
  exit 0
fi

tmp=$(mktemp "$PLIST.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>/bin/zsh</string><string>-lc</string><string>cd "$ROOT" &amp;&amp; npm run -s tick</string></array>
  <key>StartInterval</key><integer>1800</integer>
  <key>RunAtLoad</key><false/>
  <key>StandardOutPath</key><string>$ROOT/ops/logs/launchd.out.log</string>
  <key>StandardErrorPath</key><string>$ROOT/ops/logs/launchd.err.log</string>
</dict>
</plist>
PLIST
plutil -lint "$tmp"
mv "$tmp" "$PLIST"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "已安装 $LABEL：每 30 分钟运行一次。日志在 $ROOT/ops/logs/"
echo "查看状态：launchctl print gui/$(id -u)/$LABEL | grep -E 'state|last exit'"
