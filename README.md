# DeepSeek 语音输入 for IBus Rime

在 GNOME（Wayland / XWayland）与 IBus Rime 中使用可自定义快捷键（默认 `F9`）进行语音输入：按住说话，松开后通过 DeepSeek ASR 识别，并结合 **DeepSeek Flash（非思考模式）** 与**独立万象/Rime 专名词库拼音召回**完成低延迟自动纠错，直接通过 Rime 原生 `commit_text` 上屏。

## 核心特性

- **按住说话，原生上屏**：不切输入源、不碰剪贴板，支持自定义快捷键（`F8`–`F12`、`Pause`、`Scroll_Lock`，默认 `F9`），并支持静音自动收尾（1~8 秒可调）或松手结束。
- **DeepSeek Flash AI 自动纠错**：调用 `deepseek-flash`（显式关闭思考模式 `thinking: disabled`）进行同音错字修正、去口吃/语气词与断句优化，提供「关闭 / 轻度纠错 / 流畅润色」三档，超时或网络异常时自动无感降级回原文。
- **独立万象专名词库与拼音召回**：完全独立管理于 `${XDG_DATA_HOME:-~/.local/share}/deepseek-asr/`，支持在首选项一键同步开源 [万象拼音词库](https://github.com/amzxyz/rime-wanxiang-data) 或导入任意 `.dict.yaml` / `.txt`，本地 SQLite 毫秒级同音召回候选专词给 AI 参考。
- **胶囊式 GNOME OSD 浮层**：屏幕浮层支持 3 套主题（暗金胶囊 / 极简深黑 / 跟随系统明暗）、多显示器自动跟随、30 FPS 声波与矢量状态徽章（录音 / 识别 / AI 纠错 / 完成 / 失败），空闲时零轮询。
- **Libadwaita 4 页签首选项**：包含「通用」「外观与波形（1:1 浮层预览与实时试麦）」「文本与词库」「记录与诊断（内存盘历史记录 + 环境自检）」，API Key 通过 GNOME Keyring 加密保存。

## 环境要求

- GNOME Shell 45–51（Wayland / X11）与 IBus Rime（需已安装 `librime-lua`）
- PipeWire（`pw-cat`）
- Python 3（仅用标准库，无第三方包依赖）
- 可选：`secret-tool`（GNOME Keyring 密钥环）、`ffprobe`（Ogg Opus CLI 转写）

## 安装与卸载

```bash
git clone <repo-url>
cd rime-voice-asr
bash install.sh
```

`install.sh` 会自动探测当前启用的 Rime 方案并幂等写入 `lua_processor@*asr_voice` 补丁，安装 helper 到 `~/.local/bin/asr-voice`，并安装启用 GNOME 扩展 `asr-osd@local`（首次安装扩展后需注销重登 GNOME Wayland）。

打开首选项配置 API Key、快捷键、AI 纠错与词库：

```bash
gnome-extensions prefs asr-osd@local
```

卸载回滚：

```bash
bash uninstall.sh
```

## API Key 配置优先级

1. 系统密钥环（GNOME Keyring，通过首选项加密保存，推荐）
2. `${XDG_CONFIG_HOME:-~/.config}/deepseek-asr/config` 中的 `DEEPSEEK_API_KEY=...`
3. 环境变量 `DEEPSEEK_API_KEY`

## CLI 常用命令

```bash
asr-voice check [--api]          # 自检依赖、密钥来源、词库索引、Rime 状态（--api 实测 Flash 连通性）
asr-voice transcribe <audio>     # 测试单文件转写（支持 WAV / Ogg Opus / 16k s16 PCM）
asr-voice dict sync [mirror]     # 同步万象基础词库并构建本地拼音索引
asr-voice dict import <file>     # 导入自定义 .dict.yaml 或纯文本词表
asr-voice dict status            # 查看已加载词库与启用状态
asr-voice history [--clear]      # 查看或清空内存盘会话记录（/dev/shm/asr-voice/history.json）
asr-voice stats                  # 查看今日与累计识别次数、时长及参考费用
```

## 运行离线测试

```bash
python3 -m py_compile asr-voice
python3 -m unittest discover -s tests -v
node --test tests/osd_logic_test.mjs tests/prefs_key_test.mjs
luajit tests/lua_processor_test.lua
glib-compile-schemas --strict --dry-run extension/asr-osd@local/schemas
```

## 目录与配置说明

- 配置目录：`${XDG_CONFIG_HOME:-~/.config}/deepseek-asr/`（`punctuation`、`ai_polish`、`ai_style_hint`、`vocabulary.json`、`hotkey`、`ending`、`silence_seconds`、`history_enabled`）
- 数据目录：`${XDG_DATA_HOME:-~/.local/share}/deepseek-asr/`（`dicts/`、`lexicon.db`）
- 运行时（纯内存盘）：`/dev/shm/asr-voice/`（`state`、`level`、`enabled`、`hotkey`、`history.json`、`last.out`、`session.json`）
- 日志与统计：`~/.local/state/deepseek-asr/`（`asr-voice.log`、`stats.json`）
