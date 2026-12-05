# Repository Guidelines

## 项目概览

本项目为 GNOME 上的 IBus Rime 提供按住说话的语音输入。默认按住 `F9` 录音，松开后由 Rime 将 DeepSeek ASR 的识别结果直接提交到当前输入框。可选的 DeepSeek Flash 纠错会参考本地词库。

## 架构与数据流

1. `asr_voice.lua` 检查总开关和快捷键，按下时调用 `asr-voice start --session`，保存返回的会话 ID（SID）。模块级 `active` 让按下和松开发生在不同 Rime 上下文时仍能配对。
2. Python helper 为每次录音启动独立的 `_daemon` 子进程，用 `pw-cat` 采音。松手或静音收尾后，`transcribe()` 上传音频。启用纠错时，从 SQLite 拼音索引召回专名，并在同一截止时间内调用 Flash。纠错失败时保留已清理的 ASR 原文。
3. 松手时 Lua 用 `stop <sid>` 领取结果。标准输出首行为 `ok`、后续为正文时，Lua 再次检查开关并调用 `env.engine:commit_text(text)`。保持每个 SID 的结果只能领取一次，旧会话完成时不能覆盖新会话的浮层。
4. GNOME 扩展通过 `/dev/shm/asr-voice/` 与另外两端通信。helper 写 `state`（制表符分隔）和 `level`（逗号分隔的 dBFS），扩展读取并绘制浮层，反向写 `enabled` 和 `hotkey` 供 Lua 读取。修改字段时同步检查读写两端。

## 主要目录

- 根目录直接存放 Python、Lua 入口及部署脚本。`extension/asr-osd@myflycat.github.com/` 是可直接安装的 GNOME 扩展，`tests/` 存放三种语言的离线测试。
- 持久配置位于 `${XDG_CONFIG_HOME:-~/.config}/deepseek-asr/`。词库源文件与索引分别位于 `${XDG_DATA_HOME:-~/.local/share}/deepseek-asr/` 下的 `dicts/` 和 `lexicon.db`。排查按键和提交问题看 `/dev/shm/asr_voice.log`，排查录音和网络问题看 `~/.local/state/deepseek-asr/asr-voice.log`。

## 开发命令

从仓库根目录运行。项目没有统一的构建或 lint 脚本，可分别检查 Python、Bash 语法和 GSettings schema。

```bash
python3 -m py_compile asr-voice
bash -n install.sh && bash -n uninstall.sh
glib-compile-schemas --strict --dry-run extension/asr-osd@myflycat.github.com/schemas
python3 asr-voice check                    # 本机环境自检
python3 asr-voice transcribe sample.wav    # 实际转写，需要 API Key 和网络
```

桌面联调时运行 `bash install.sh`。它复制 helper 到 `~/.local/bin/asr-voice`，给 Rime 方案打补丁、重建并重启引擎，在扩展安装目录编译 schema。Wayland 首次安装扩展后需注销重登。用 `gnome-extensions prefs asr-osd@myflycat.github.com` 配置密钥与快捷键。`bash uninstall.sh` 保留 helper，且仅清理默认 Rime 目录，安装时若指定了 `IBUS_RIME_DIR` 则需另行处理该目录。

## 代码约定与常用模式

- Python 用四空格缩进、`snake_case` 函数名和 `cmd_*` 子命令处理函数。会话读改写沿用 `locked()` 的 `flock`，`save()` 先写临时文件再原子替换。诊断信息走 `log()`，避免干扰 Lua 解析标准输出。
- GJS 用四空格缩进和 `camelCase`。首选项通过 `runHelper()` 异步调用子进程，用 `createTracker(window)` 统一在关闭时取消请求、终止进程、移除定时器。浮层只在活动时刷新，空闲时停止轮询。
- Lua 用两空格缩进。只消费触发键，其余按键返回 `kNoop`。修改快捷键列表时核对 `asr_voice.lua` 的 `VALID_HOTKEYS` 和 `theme.js` 的 `HOTKEY_OPTIONS`。
- 依赖沿用显式参数传递，例如词库函数接受 `db_path`、`dicts_dir`，识别流程传递 `deadline`。测试可直接替换路径、网络调用和命令，无需引入依赖注入框架。

## 重要文件

- `asr-voice` 是无 `.py` 后缀的可执行 Python 文件。CLI 分派从 `main()` 看，录音看 `run_daemon()`，会话结果的发布和领取看 `finish()`、`cmd_stop()`。
- 扩展内 `extension.js` 管理 Shell 浮层，`prefs.js` 管理 Libadwaita 首选项。浮层和预览共用 `theme.js`、`wave.js`。设置类型、默认值与范围以 `schemas/org.gnome.shell.extensions.asr-osd.gschema.xml` 为准，扩展 UUID 和兼容版本见 `metadata.json`。

## 运行环境与工具

桌面端使用 GNOME Shell 45–51、GJS、IBus Rime（含 `librime-lua`）、PipeWire 的 `pw-cat` 及 Python 3 标准库。无需安装 pip 或 npm 包。Node.js 用于运行扩展的离线测试，Lua 测试使用 LuaJIT。密钥读取顺序为系统密钥环（`secret-tool`）、配置目录中的 `config` 文件、环境变量 `DEEPSEEK_API_KEY`。

## 测试与质量保障

```bash
python3 -m unittest discover -s tests -v
node --test tests/osd_logic_test.mjs tests/prefs_key_test.mjs
luajit tests/lua_processor_test.lua
```

仓库未设覆盖率门槛。按改动补行为用例：`test_asr.py` 用 `runpy`、临时目录和替身覆盖会话竞争、网络降级及词库召回；两份 `.mjs` 用 GNOME API 替身验证浮层和首选项；Lua 用例模拟长按连发、跨上下文松手与取消。改动跨进程协议时，同时跑生产端和消费端的测试。桌面联调时在真实输入框按住再松开快捷键，确认只上屏一次且浮层回到空闲。
