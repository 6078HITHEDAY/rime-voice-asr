#!/bin/bash
# 安装 DeepSeek ASR 语音输入到 Rime（ibus-rime）
# 幂等：重复跑不会重复插配置行
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
RIME="$HOME/.config/ibus/rime"
BIN="$HOME/.local/bin/asr-voice"

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"

echo "== 1/6 安装 helper =="
install -Dm755 "$SRC/asr-voice" "$BIN"
echo "   $BIN"

echo "== 2/6 安装 lua 处理器 =="
[ -d "$RIME/lua" ] || { echo "找不到 $RIME/lua，Rime 目录不对？"; exit 1; }
install -Dm644 "$SRC/asr_voice.lua" "$RIME/lua/asr_voice.lua"
echo "   $RIME/lua/asr_voice.lua"

echo "== 3/6 给方案打补丁（只处理已存在的 custom.yaml）=="
patched=0
for name in double_pinyin_flypy rime_mint rime_mint_flypy terra_pinyin wubi98_mint; do
  cf="$RIME/$name.custom.yaml"
  [ -f "$cf" ] || continue
  [ -f "$cf.bak-asr" ] || cp -a "$cf" "$cf.bak-asr"
  python3 - "$cf" <<'PY'
import sys
p = sys.argv[1]
s = open(p, encoding="utf-8").read()
if "asr_voice" in s:
    print("   已有 asr_voice 补丁，跳过: " + p)
    raise SystemExit(0)
out = []
for line in s.splitlines(True):
    out.append(line)
    if line.strip() == "patch:":
        out.append('  # 语音输入（DeepSeek ASR，按住 F9 说话，松开上屏）\n')
        out.append('  "engine/processors/@before 0": lua_processor@*asr_voice\n\n')
open(p, "w", encoding="utf-8").write("".join(out))
print("   已打补丁: " + p)
PY
  patched=$((patched + 1))
done
[ "$patched" -gt 0 ] || { echo "   ⚠ 没找到任何 <schema>.custom.yaml"; }

echo "== 4/6 安装 GNOME 扩展（浮层 + F9 总开关）=="
EXT_SRC="$SRC/extension/asr-osd@local"
EXT_DST="$HOME/.local/share/gnome-shell/extensions/asr-osd@local"
if [ -d "$EXT_SRC" ]; then
  mkdir -p "$HOME/.local/share/gnome-shell/extensions"
  rm -rf "$EXT_DST"
  cp -a "$EXT_SRC" "$EXT_DST"
  # gjs.guide 规范：schema 编译在扩展自己的 schemas/ 里，getSettings() 优先用它
  glib-compile-schemas "$EXT_DST/schemas" && echo "   schema 已编译: $EXT_DST/schemas"
  # 旧 osd.conf 参数迁移到 GSettings（用 dconf，避免 CLI gsettings 找不到扩展私有 schema）
  CFG="$HOME/.config/deepseek-asr/osd.conf"
  if [ -f "$CFG" ]; then
    while IFS='=' read -r k v; do
      case "$k" in
        height|offset|divisor|gate|attack|release)
          dconf write "/org/gnome/shell/extensions/asr-osd/$k" "$v" 2>/dev/null && echo "   迁移 $k=$v"
          ;;
      esac
    done < <(grep -E '^[a-z_]+[[:space:]]*=' "$CFG" | tr -d ' ')
    mv "$CFG" "$CFG.migrated"
    echo "   已迁移到 GSettings，旧文件改名 osd.conf.migrated"
  fi
  python3 - <<'PY'
import ast
import subprocess

uuid = "asr-osd@local"
get = subprocess.run(["gsettings", "get", "org.gnome.shell", "enabled-extensions"],
                     capture_output=True, text=True)
lst = ast.literal_eval(get.stdout.strip())
if uuid in lst:
    print("   已在 enabled-extensions 中")
else:
    lst.append(uuid)
    val = "[" + ", ".join("'%s'" % x for x in lst) + "]"
    subprocess.run(["gsettings", "set", "org.gnome.shell", "enabled-extensions", val],
                   check=True)
    print("   已加入 enabled-extensions: " + uuid)
PY
  echo "   扩展装到 $EXT_DST"
  # lua 侧以 enabled 文件为总开关：先写 1，扩展加载/停用后会接管它
  mkdir -p /dev/shm/asr-voice
  printf '1' > /dev/shm/asr-voice/enabled
  echo "   已写 /dev/shm/asr-voice/enabled=1（重登后由扩展的开关接管）"
  echo "   ⚠ Wayland 下新建扩展必须注销重登才会被 shell 加载（gnome-extensions enable 会报不存在）"
else
  echo "   ⚠ 没找到 $EXT_SRC，跳过弹层"
fi

echo "== 5/6 重建 Rime =="
rime_deployer --build "$RIME" 2>&1 | grep -v "Error opening db 'essay'" || true

echo "== 6/6 重启 rime 引擎 =="
pid="$(pgrep -f 'ibus-engine-[r]ime' | head -1 || true)"
if [ -n "$pid" ]; then
  kill "$pid" || true
  sleep 2
fi
ibus engine rime >/dev/null 2>&1 || true
sleep 2
echo "   当前引擎: $(ibus engine 2>/dev/null || echo '?')"

cat <<'TIP'

装好了。用法：在任意输入框里按住 F9 说话，松开后 1~2 秒文字上屏。
失败排查：
  cat /dev/shm/asr_voice.log                       # lua 侧：按键/提交/失败原因
  tail -20 ~/.local/state/deepseek-asr/asr-voice.log   # helper 侧：底噪/时长/HTTP
回滚：bash uninstall.sh
TIP
