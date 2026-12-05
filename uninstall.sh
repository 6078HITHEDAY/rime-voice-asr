#!/bin/bash
# 卸载/回滚：移除 lua 处理器与配置补丁，保留 helper（要不要删自己决定）
set -euo pipefail

RIME="${IBUS_RIME_DIR:-$HOME/.config/ibus/rime}"
BIN="$HOME/.local/bin/asr-voice"

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"

echo "== 1/3 移除 lua 处理器 =="
rm -f "$RIME/lua/asr_voice.lua"
echo "   已删 $RIME/lua/asr_voice.lua"

echo "== 2/3 清理 custom.yaml 补丁 =="
for cf in "$RIME"/*.custom.yaml; do
  [ -f "$cf" ] || continue
  grep -q asr_voice "$cf" || continue
  python3 - "$cf" <<'PY'
from pathlib import Path
import sys

p = Path(sys.argv[1])
lines = p.read_text(encoding="utf-8").splitlines(True)
out = [l for l in lines if "asr_voice" not in l and "DeepSeek ASR" not in l]
# 收掉可能留下的连续空行
text = "".join(out).replace("\n\n\n", "\n\n")
bak = Path(str(p) + ".bak-asr")
if text.strip() in ("", "patch:") and not bak.exists():
    p.unlink()
    print("   已移除空补丁文件: " + str(p))
else:
    p.write_text(text, encoding="utf-8")
    print("   已清理: " + str(p))
PY
done

echo "== 2.5/3 移除 GNOME 扩展 =="
EXT_DST="$HOME/.local/share/gnome-shell/extensions/asr-osd@myflycat.github.com"
LEGACY_DST="$HOME/.local/share/gnome-shell/extensions/asr-osd@local"
rm -rf "$EXT_DST" "$LEGACY_DST"
dconf reset -f /org/gnome/shell/extensions/asr-osd/ 2>/dev/null || true
python3 - <<'PY'
import ast
import subprocess

uuids = {"asr-osd@myflycat.github.com", "asr-osd@local"}
get = subprocess.run(["gsettings", "get", "org.gnome.shell", "enabled-extensions"],
                     capture_output=True, text=True)
try:
    lst = ast.literal_eval(get.stdout.strip())
except Exception:
    lst = []
new_lst = [x for x in lst if x not in uuids]
if new_lst != lst:
    val = "[" + ", ".join("'%s'" % x for x in new_lst) + "]"
    subprocess.run(["gsettings", "set", "org.gnome.shell", "enabled-extensions", val],
                   check=True)
    print("   已从 enabled-extensions 移除")
else:
    print("   本来就不在 enabled-extensions 里")
PY
echo "   已删 $EXT_DST（注销重登后彻底消失）"

echo "== 3/3 重建并重启引擎 =="
if command -v rime_deployer >/dev/null 2>&1; then
  rime_deployer --build "$RIME" 2>&1 | grep -v "Error opening db 'essay'" || true
fi
pid="$(pgrep -f 'ibus-engine-[r]ime' | head -1 || true)"
if [ -n "$pid" ]; then
  kill "$pid" || true
  sleep 2
fi
ibus engine rime >/dev/null 2>&1 || true
sleep 2
echo "   当前引擎: $(ibus engine 2>/dev/null || echo '?')"

echo
echo "helper 仍保留在 $BIN（不会被输入法调用）。要彻底删："
echo "  rm -f $BIN && rm -rf /dev/shm/asr-voice \"\${XDG_CONFIG_HOME:-\$HOME/.config}/deepseek-asr\" \"\${XDG_DATA_HOME:-\$HOME/.local/share}/deepseek-asr\" \"\${XDG_STATE_HOME:-\$HOME/.local/state}/deepseek-asr\""
