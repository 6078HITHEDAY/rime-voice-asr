#!/bin/bash
# 安装 DeepSeek ASR 语音输入到 Rime（ibus-rime）
# 幂等：重复跑不会重复插配置行，会自动探测当前启用的 Rime 方案
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
RIME="${IBUS_RIME_DIR:-$HOME/.config/ibus/rime}"
CFG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/deepseek-asr"
BIN="$HOME/.local/bin/asr-voice"

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"

echo "== 0/6 检查基础依赖 =="
command -v python3 >/dev/null 2>&1 || { echo "缺少 python3，请先安装 Python 3"; exit 1; }
command -v rime_deployer >/dev/null 2>&1 || { echo "缺少 rime_deployer，请先安装 ibus-rime"; exit 1; }
command -v pw-cat >/dev/null 2>&1 || echo "   ⚠ 未找到 pw-cat（请安装 pipewire-utils 以支持录音）"
command -v secret-tool >/dev/null 2>&1 || echo "   ⚠ 未找到 secret-tool（可选，安装 libsecret 后可用密钥环保存 API Key）"

echo "== 1/6 安装 helper =="
install -Dm755 "$SRC/asr-voice" "$BIN"
echo "   $BIN"

echo "== 2/6 安装 lua 处理器 =="
[ -d "$RIME" ] || { echo "找不到 Rime 配置目录: $RIME（请先部署一次 ibus-rime，或设置 IBUS_RIME_DIR）"; exit 1; }
mkdir -p "$RIME/lua"
install -Dm644 "$SRC/asr_voice.lua" "$RIME/lua/asr_voice.lua"
echo "   $RIME/lua/asr_voice.lua"

echo "== 3/6 自动探测并给 Rime 方案打补丁 =="
python3 - "$RIME" <<'PY'
import re
import shutil
import sys
from pathlib import Path

rime = Path(sys.argv[1])
schemas = []
seen = set()

def add_schema(name):
    name = (name or "").strip().strip('"').strip("'")
    if not name or name in seen or name in ("default", "ibus_rime", "squirrel", "weasel"):
        return
    seen.add(name)
    schemas.append(name)

user_yaml = rime / "user.yaml"
if user_yaml.is_file():
    m = re.search(r"(?m)^\s*previously_selected_schema:\s*([^\s#]+)", user_yaml.read_text(encoding="utf-8", errors="ignore"))
    if m:
        add_schema(m.group(1))

default_custom = rime / "default.custom.yaml"
if default_custom.is_file():
    for m in re.finditer(r"(?m)^\s*-\s*schema:\s*([^\s#]+)", default_custom.read_text(encoding="utf-8", errors="ignore")):
        add_schema(m.group(1))

for cf in sorted(rime.glob("*.custom.yaml")):
    add_schema(cf.name[:-12])

if not schemas:
    print("   ⚠ 未探测到任何已启用方案，请确认 Rime 配置目录或手动在 <schema>.custom.yaml 添加 lua_processor@*asr_voice")
    raise SystemExit(0)

patch_block = '  # 语音输入（DeepSeek ASR）\n  "engine/processors/@before 0": lua_processor@*asr_voice\n'

for name in schemas:
    cf = rime / f"{name}.custom.yaml"
    if not cf.exists():
        cf.write_text("patch:\n" + patch_block, encoding="utf-8")
        print(f"   已创建并打补丁: {cf}")
        continue
    bak = rime / f"{name}.custom.yaml.bak-asr"
    if not bak.exists():
        shutil.copy2(cf, bak)
    text = cf.read_text(encoding="utf-8")
    if "asr_voice" in text:
        print(f"   已有 asr_voice 补丁，跳过: {cf}")
        continue
    lines = text.splitlines(True)
    out = []
    inserted = False
    for line in lines:
        out.append(line)
        if not inserted and line.strip() == "patch:":
            out.append(patch_block + "\n")
            inserted = True
    if not inserted:
        if out and not out[-1].endswith("\n"):
            out[-1] += "\n"
        out.append("\npatch:\n" + patch_block)
    cf.write_text("".join(out), encoding="utf-8")
    print(f"   已打补丁: {cf}")
PY

echo "== 4/6 安装 GNOME 扩展（浮层 + 快捷键总开关）=="
EXT_UUID="asr-osd@myflycat.github.com"
LEGACY_UUID="asr-osd@local"
EXT_SRC="$SRC/extension/$EXT_UUID"
EXT_DST="$HOME/.local/share/gnome-shell/extensions/$EXT_UUID"
LEGACY_DST="$HOME/.local/share/gnome-shell/extensions/$LEGACY_UUID"
if [ -d "$EXT_SRC" ]; then
  mkdir -p "$HOME/.local/share/gnome-shell/extensions"
  if [ -d "$LEGACY_DST" ]; then
    rm -rf "$LEGACY_DST"
    echo "   已清理旧版扩展目录: $LEGACY_DST"
  fi
  rm -rf "$EXT_DST"
  cp -a "$EXT_SRC" "$EXT_DST"
  # gjs.guide 规范：schema 编译在扩展自己的 schemas/ 里，getSettings() 优先用它
  if command -v glib-compile-schemas >/dev/null 2>&1; then
    glib-compile-schemas "$EXT_DST/schemas" && echo "   schema 已编译: $EXT_DST/schemas"
  else
    echo "   ⚠ 未找到 glib-compile-schemas，请安装 glib2 开发工具后重新运行"
  fi
  # 旧 osd.conf 参数迁移到 GSettings
  CFG="$CFG_DIR/osd.conf"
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

uuid = "asr-osd@myflycat.github.com"
legacy_uuid = "asr-osd@local"
get = subprocess.run(["gsettings", "get", "org.gnome.shell", "enabled-extensions"],
                     capture_output=True, text=True)
try:
    lst = ast.literal_eval(get.stdout.strip())
except Exception:
    lst = []
new_lst = [x for x in lst if x != legacy_uuid]
if uuid not in new_lst:
    new_lst.append(uuid)
if new_lst != lst:
    val = "[" + ", ".join("'%s'" % x for x in new_lst) + "]"
    subprocess.run(["gsettings", "set", "org.gnome.shell", "enabled-extensions", val],
                   check=True)
    if legacy_uuid in lst:
        print("   已从 enabled-extensions 移除旧版: " + legacy_uuid)
    if uuid not in lst:
        print("   已加入 enabled-extensions: " + uuid)
else:
    print("   已在 enabled-extensions 中")
PY
  echo "   扩展装到 $EXT_DST"
  mkdir -p /dev/shm/asr-voice
  chmod 700 /dev/shm/asr-voice
  printf '1' > /dev/shm/asr-voice/enabled
  if [ -f "$CFG_DIR/hotkey" ]; then
    tr -d '[:space:]' < "$CFG_DIR/hotkey" > /dev/shm/asr-voice/hotkey
  else
    printf 'F9' > /dev/shm/asr-voice/hotkey
  fi
  echo "   已同步运行时开关与快捷键（重登后由扩展接管）"
  echo "   ⚠ Wayland 下新建扩展必须注销重登才会被 shell 加载"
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

装好了。用法：在任意输入框里按住快捷键（默认 F9）说话，松开后文字自动纠错上屏；录音中按 Esc 可取消。
首选项配置：gnome-extensions prefs asr-osd@myflycat.github.com（或在扩展管理器打开 ASR Voice 首选项）
失败排查：
  asr-voice check                                  # 诊断依赖、密钥与 Rime 接入
  asr-voice devices                                # 查看可用 PipeWire 麦克风设备
  cat /dev/shm/asr_voice.log                       # lua 侧：按键/取消/提交/失败原因
  tail -20 "${XDG_STATE_HOME:-$HOME/.local/state}/deepseek-asr/asr-voice.log"   # helper 侧：底噪/时长/HTTP
回滚：bash uninstall.sh
TIP
