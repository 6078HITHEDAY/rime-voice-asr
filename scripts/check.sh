#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "==> 1/6 Python 语法检查"
python3 -m py_compile asr-voice

echo "==> 2/6 Shell 语法检查"
bash -n install.sh uninstall.sh scripts/check.sh

echo "==> 3/6 GSettings schema 严格校验"
glib-compile-schemas --strict --dry-run extension/asr-osd@myflycat.github.com/schemas

echo "==> 4/6 Python 单元测试"
python3 -m unittest discover -s tests -v

echo "==> 5/6 GNOME 扩展与首选项离线测试"
node --test tests/osd_logic_test.mjs tests/prefs_key_test.mjs

echo "==> 6/6 Rime Lua 处理器测试"
luajit tests/lua_processor_test.lua

echo "ALL CHECKS PASSED"
