<div align="center">

<img src="assets/icon.png" alt="rime-voice-asr" width="128" height="128" />

# rime-voice-asr

**为 GNOME 上的 IBus Rime 提供按住说话的语音输入**

按住快捷键说话，松开后由 DeepSeek ASR 识别，经可选的 DeepSeek Flash 纠错，<br>
再由 Rime 原生 `commit_text` 直接写进当前输入框。

![GNOME Shell](https://img.shields.io/badge/GNOME_Shell-45--51-4A86CF?logo=gnome&logoColor=white)
![IBus Rime](https://img.shields.io/badge/IBus_Rime-librime--lua-2C2C2C)
![Python](https://img.shields.io/badge/Python-3_标准库-3776AB?logo=python&logoColor=white)
![PipeWire](https://img.shields.io/badge/Audio-PipeWire-5A3EAE)
![Platform](https://img.shields.io/badge/Platform-Linux_(Wayland_%7C_X11)-FCC624?logo=linux&logoColor=black)

[功能](#功能) · [工作原理](#工作原理) · [安装](#安装) · [使用](#使用) · [配置](#配置) · [命令行](#命令行) · [排障](#常见问题) · [开发](#开发)

</div>

---

## 功能

- **按住说话，直接上屏**：通过 Rime 提交文字，不切换输入源，也不经过剪贴板。快捷键可选 `F8`–`F12`、`Pause`、`Scroll_Lock`，默认 `F9`。
- **两种结束方式**：静音自动结束（等待时间 1–8 秒可调），或松开快捷键结束。录音中按 `Esc` 取消。
- **AI 纠错（可选）**：调用 `deepseek-flash`，并显式关闭思考模式。可修正同音错字、去掉口吃和语气词、调整断句。提供「关闭 / 轻度纠错 / 流畅润色」三档。超时或出错时保留 ASR 原文。
- **专名词库召回**：可一键同步[万象拼音词库](https://github.com/amzxyz/rime-wanxiang-data)，也可导入任意 `.dict.yaml` / `.txt`。程序在本地 SQLite 拼音索引中查找同音专名，作为纠错参考提供给模型。
- **自定义词库**：维护「标准写法 ↔ 误识别写法」映射，识别后在本地替换，不依赖 AI。
- **麦克风选择**：可指定 PipeWire 输入设备。所选设备断开时，自动改用系统默认设备。
- **状态浮层**：胶囊样式的 GNOME Shell 浮层，提供 3 套主题、实时声波、状态图标和静音倒计时，跟随当前显示器。空闲时不轮询。
- **图形化首选项**：基于 Libadwaita，共 4 个页签：通用、外观与波形（含 1:1 预览和试麦）、文本与词库、记录与诊断。API Key 加密保存在 GNOME Keyring。
- **零第三方依赖**：helper 只使用 Python 3 标准库，无需 pip 或 npm。

## 工作原理

```mermaid
sequenceDiagram
    participant U as 用户
    participant L as asr_voice.lua<br/>(Rime 处理器)
    participant H as asr-voice<br/>(Python helper)
    participant D as DeepSeek API
    participant E as GNOME 扩展<br/>(浮层)

    U->>L: 按下 F9
    L->>H: start --session
    H-->>L: 会话 ID
    H->>E: /dev/shm/asr-voice/state, level
    Note over H: pw-cat 录音
    U->>L: 松开 F9
    L->>H: stop <sid>
    H->>D: ASR 转写
    opt 启用 AI 纠错
        H->>H: SQLite 拼音召回专名
        H->>D: deepseek-flash 纠错
    end
    H-->>L: ok + 文本
    L->>U: commit_text 上屏
    H->>E: done / error
```

系统由三个组件组成，彼此通过 `/dev/shm/asr-voice/` 下的运行时文件通信：

| 组件 | 文件 | 职责 |
| --- | --- | --- |
| Rime 处理器 | [`asr_voice.lua`](asr_voice.lua) | 监听快捷键，管理会话，提交文字 |
| Helper | [`asr-voice`](asr-voice) | 录音、静音检测、调用 ASR 和纠错接口、管理词库 |
| GNOME 扩展 | [`extension/asr-osd@myflycat.github.com/`](extension/asr-osd@myflycat.github.com) | 绘制浮层，提供首选项，维护总开关和快捷键 |

## 环境要求

| 依赖 | 说明 |
| --- | --- |
| GNOME Shell 45–51 | Wayland 或 X11 |
| IBus Rime | 需要 `librime-lua` 插件 |
| PipeWire | 提供 `pw-cat`（录音）和 `pw-dump`（列出设备） |
| Python 3 | 只用标准库 |
| DeepSeek API Key | 在 [DeepSeek 开放平台](https://platform.deepseek.com/) 申请 |
| `secret-tool`（可选） | 由 libsecret 提供，用于把 API Key 存进 GNOME Keyring |
| `ffprobe`（可选） | 仅命令行转写 Ogg Opus 文件时需要 |

## 安装

```bash
git clone <repo-url> rime-voice-asr
cd rime-voice-asr
bash install.sh
```

`install.sh` 是幂等的，会依次完成以下工作：

1. 检查依赖，把 helper 安装到 `~/.local/bin/asr-voice`。
2. 把 `asr_voice.lua` 复制到 Rime 的 `lua/` 目录。
3. 找出当前启用的 Rime 方案，在对应的 `<schema>.custom.yaml` 中写入 `lua_processor@*asr_voice` 补丁。首次修改前会备份为 `.bak-asr`。
4. 安装并启用 GNOME 扩展 `asr-osd@myflycat.github.com`，编译 GSettings schema。
5. 重新部署 Rime，并重启 `ibus-engine-rime`。

> [!IMPORTANT]
> Wayland 下首次安装扩展后，需要**注销并重新登录**，GNOME Shell 才会加载新扩展。

如果 Rime 配置不在默认的 `~/.config/ibus/rime`，请通过环境变量指定：

```bash
IBUS_RIME_DIR=/path/to/rime bash install.sh
```

### 配置 API Key

打开首选项，在「通用」页签中填写并保存 API Key：

```bash
gnome-extensions prefs asr-osd@myflycat.github.com
```

程序按以下顺序读取 API Key：

1. 系统密钥环（GNOME Keyring，首选项保存的位置，推荐）
2. `${XDG_CONFIG_HOME:-~/.config}/deepseek-asr/config` 中的 `DEEPSEEK_API_KEY=sk-...`
3. 环境变量 `DEEPSEEK_API_KEY`

### 卸载

```bash
bash uninstall.sh   # 自定义目录同样支持 IBUS_RIME_DIR=...
```

卸载脚本会移除 Lua 处理器、Rime 补丁和 GNOME 扩展，但保留 helper 和用户数据。完成后，脚本会打印彻底清理所需的命令。

## 使用

1. 在任意输入框中，按住 `F9`（或你设置的快捷键）。
2. 开始说话，浮层会显示声波和计时。
3. 松开快捷键，或停止说话等待静音倒计时结束。
4. 浮层依次显示「正在识别」和「AI 纠错中」，完成后文字自动上屏。

录音中按 `Esc` 可取消本次录音，不会上屏任何内容。

## 配置

大部分选项都能在首选项窗口中修改：

| 页签 | 内容 |
| --- | --- |
| 通用 | 总开关、快捷键、录音麦克风、结束方式与静音等待时间、API Key（含连接测试） |
| 外观与波形 | 浮层主题与位置、波形预设和高级参数、实时预览与试麦 |
| 文本与词库 | AI 纠错模式与风格提示、标点模式、万象词库同步与导入、自定义词库与试写 |
| 记录与诊断 | 本次登录的识别记录、用量统计、环境自检 |

### 文件位置

| 用途 | 路径 |
| --- | --- |
| 配置 | `${XDG_CONFIG_HOME:-~/.config}/deepseek-asr/` |
| 词库与索引 | `${XDG_DATA_HOME:-~/.local/share}/deepseek-asr/`（`dicts/`、`lexicon.db`） |
| 日志与统计 | `${XDG_STATE_HOME:-~/.local/state}/deepseek-asr/`（`asr-voice.log`、`stats.json`） |
| 运行时状态 | `/dev/shm/asr-voice/`（内存盘，重启后清空） |
| Lua 侧日志 | `/dev/shm/asr_voice.log` |

<details>
<summary>配置目录中的文件说明</summary>

| 文件 | 取值 |
| --- | --- |
| `config` | `DEEPSEEK_API_KEY=...`（未使用密钥环时的备用方式） |
| `hotkey` | `F8` `F9` `F10` `F11` `F12` `Pause` `Scroll_Lock` |
| `audio_target` | PipeWire `node.name`，留空表示跟随系统默认 |
| `ending` | `silence`（静音结束）或 `release`（松手结束） |
| `silence_seconds` | `1.0`–`8.0` |
| `ai_polish` | `off` / `light` / `polish` |
| `ai_style_hint` | 自由文本，最多 200 字 |
| `punctuation` | `full` / `comma` / `none` |
| `vocabulary.json` | `[{"term": "PipeWire", "aliases": ["派普"]}]` |
| `history_enabled` | `1` / `0` |
| `wanxiang_mirror` | 下载加速前缀，例如 `https://ghproxy.net/` |

</details>

## 命令行

helper 也可以直接在终端使用。在终端中运行时输出易读的报告；输出被重定向时，或加上 `--json` 时，输出 JSON。

```text
asr-voice check [--api] [--json]   环境自检；--api 会实际测试 Flash 连通性
asr-voice devices [--json]         列出 PipeWire 音频输入设备
asr-voice transcribe <file>        转写单个文件（WAV / Ogg Opus / 16k s16 PCM）
asr-voice dict status              查看词库状态
asr-voice dict sync [mirror]       同步万象词库并重建拼音索引
asr-voice dict import <file>       导入 .dict.yaml 或 .txt 词表
asr-voice dict toggle <name> 0|1   启用或停用某个词典
asr-voice dict clear               清空外部词库
asr-voice history [--clear]        查看或清空识别记录
asr-voice stats                    查看今日与累计用量
```

## 常见问题

<details>
<summary><b>安装后按快捷键没有反应，也没有浮层</b></summary>

- Wayland 下首次安装扩展后，必须注销并重新登录。
- 运行 `gnome-extensions info asr-osd@myflycat.github.com`，确认扩展已启用；再到首选项中确认「启用语音输入」已打开。
- 运行 `asr-voice check`，确认 Rime Lua 处理器已安装、已打补丁，且 `ibus-engine-rime` 正在运行。

</details>

<details>
<summary><b>提示「没听到说话」或声波很弱</b></summary>

- 在「通用 → 录音麦克风」中确认使用的设备，然后到「外观与波形」中点击「试麦」，查看实时 dBFS。
- 运行 `asr-voice devices` 查看可用设备。所选设备断开时，程序会自动改用系统默认设备，并写入日志。

</details>

<details>
<summary><b>识别失败或 AI 纠错没有生效</b></summary>

- 运行 `asr-voice check --api`，确认 API Key 来源和网络连通性。
- AI 纠错超时或出错时，会自动保留 ASR 原文，并在 helper 日志中记录原因。

</details>

<details>
<summary><b>到哪里查看日志</b></summary>

```bash
cat /dev/shm/asr_voice.log                                          # 按键、取消、提交、限流
tail -50 "${XDG_STATE_HOME:-$HOME/.local/state}/deepseek-asr/asr-voice.log"   # 录音、底噪、HTTP、回退
```

XWayland 下长按可能产生连续的按键重复。短时间内多次出现「录音太短」时，Lua 处理器会暂时限流，避免输入法卡住。

</details>

## 开发

### 项目结构

```text
.
├── asr-voice                      # Python helper（可执行，无 .py 后缀）
├── asr_voice.lua                  # Rime lua_processor
├── docs/
│   ├── gnome-extension-guidelines.md  # GNOME 扩展开发、审核规范与注意事项
│   └── protocol-and-architecture.md   # 跨进程通信协议、状态机与测试架构
├── extension/asr-osd@myflycat.github.com/
│   ├── extension.js               # Shell 浮层与总开关
│   ├── prefs.js                   # Libadwaita 首选项入口
│   ├── prefs/                     # 分页首选项模块（通用 / 外观 / 文本词库 / 诊断）
│   ├── theme.js / wave.js         # 浮层与预览共用的主题和波形绘制
│   ├── metadata.json
│   └── schemas/                   # GSettings schema
├── tests/
│   ├── test_asr.py                # helper：会话竞争、网络降级、词库召回、设备选择
│   ├── osd_logic_test.mjs         # 浮层状态机（GNOME API 替身）
│   ├── prefs_key_test.mjs         # 首选项与密钥环（GNOME API 替身）
│   └── lua_processor_test.lua     # 长按连发、跨上下文松手、Esc 取消
├── scripts/check.sh               # 一键离线检查
├── install.sh
└── uninstall.sh
```

更多技术细节可参考：[架构与跨进程通信协议](docs/protocol-and-architecture.md) · [GNOME 扩展规范与注意事项](docs/gnome-extension-guidelines.md)。

### 运行测试

离线测试需要 Python 3、Node.js、LuaJIT 和 `glib-compile-schemas`：

```bash
bash scripts/check.sh
```

该脚本依次运行 Python 和 Bash 语法检查、GSettings schema 严格校验，以及三种语言的单元测试。修改跨进程协议（`state`、`level`、`enabled`、`hotkey`）时，请同时检查写入端和读取端，并运行双方的测试。

### 桌面联调

```bash
bash install.sh
gnome-extensions prefs asr-osd@myflycat.github.com
```

在真实输入框中按住快捷键再松开，确认文字只上屏一次，且浮层回到空闲状态。

## 致谢

- [DeepSeek](https://www.deepseek.com/)：语音识别与纠错模型
- [RIME / librime](https://github.com/rime/librime)、[librime-lua](https://github.com/hchunhui/librime-lua)
- [万象拼音](https://github.com/amzxyz/rime-wanxiang)：词库数据
