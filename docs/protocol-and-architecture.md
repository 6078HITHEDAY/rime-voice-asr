# 架构与跨进程通信协议

本文档描述 `rime-voice-asr` 各组件之间的数据流、运行时文件协议、配置存储及测试架构，便于排查问题与二次开发。

---

## 1. 总体数据流

```text
快捷键事件 ──▶ asr_voice.lua (IBus Rime 进程)
                   │  popen: asr-voice start --session / stop <sid> / cancel <sid>
                   ▼
               asr-voice (Python helper + 独立 _daemon 子进程)
                   ├── 采集音频: pw-cat --record --raw [--target <node>]
                   ├── 识别上传: HTTPS POST -> DeepSeek ASR
                   ├── 专词召回: SQLite (lexicon.db) 拼音索引查询
                   ├── AI 纠错 : HTTPS POST -> DeepSeek Flash (thinking disabled)
                   └── 写状态  : /dev/shm/asr-voice/state & level
                                     │ (Gio.FileMonitor + 异步读取)
                                     ▼
                          extension.js (GNOME Shell 胶囊浮层)
```

---

## 2. 运行时 IPC 协议（`/dev/shm/asr-voice/`）

运行时目录权限为 `0700`，位于内存盘，重启系统后自动清空。所有写入方均采用「先写临时文件再原子 `replace`」策略。

| 文件 | 写入方 | 读取方 | 格式说明 |
| --- | --- | --- | --- |
| `enabled` | `extension.js`、`install.sh` | `asr_voice.lua` | `"1"` 启用；`"0"` 禁用（按键直接透传） |
| `hotkey` | `extension.js`、`prefs/generalPage.js`、`install.sh` | `asr_voice.lua` | 触发键名：`F8`–`F12`、`Pause`、`Scroll_Lock` |
| `state` | `asr-voice` | `extension.js`、`asr_voice.lua` | 单行 `\t` 分隔状态机（见下表） |
| `level` | `asr-voice`（`run_daemon`） | `extension.js` | 最近 32 帧 dBFS 电平，逗号分隔，如 `-52.3,-31.0,-24.5` |
| `session.json` | `asr-voice` | `asr-voice`、`extension.js` | 符号链接指向当前活跃 `sessions/<sid>.json` |
| `sessions/<sid>.json` | `asr-voice` | `asr-voice` | `{id, pid, phase, started_mono, deadline, status, text}` |
| `last.out` | `asr-voice` | 人工排查 / 测试 | 首行 `ok` / `err: <原因>` / `cancelled`，次行起为正文 |
| `history.json` | `asr-voice`（`history.lock` 加锁） | `asr-voice`、`prefs/diagPage.js` | 最近 20 条识别记录（纯内存盘） |

### `state` 状态行格式

| `kind` | 字段格式 | 浮层行为 |
| --- | --- | --- |
| `recording` | `recording\t<start_unix_s>\t<sid>[\t<countdown_s>]` | 显示实时波形、已录秒数与可选静音倒计时（`Ns 后结束`） |
| `transcribing` | `transcribing\t<unix_s>\t<sid>` | 隐藏波形，显示三点脉动徽章与「正在识别…」 |
| `polishing` | `polishing\t<unix_s>\t<sid>` | 显示星芒徽章与「AI 纠错中…」 |
| `done` | `done\t<char_count>\t<serial_ns>\t<1\|0>` | 第 4 列 `1` 表示 AI 纠错生效（前缀 `✦`），显示 `1.5s` 后自动隐藏 |
| `error` | `error\t<reason>\t<serial_ns>` | 显示错误徽章与截断后的失败原因，`3.2s` 后自动隐藏 |
| `idle` | `idle` | 立即淡出隐藏并停止 30 FPS 轮询定时器 |

> 协议约束：修改任一字段顺序或格式时，必须同时检查写入方（`asr-voice` / `prefs/`）与消费方（`extension.js` / `asr_voice.lua`），并同步更新测试桩。

---

## 3. 持久目录与 XDG 规范

| 目录 | 环境变量 | 内容 |
| --- | --- | --- |
| 配置目录 | `XDG_CONFIG_HOME`（默认 `~/.config/deepseek-asr`） | `config`、`hotkey`、`audio_target`、`ending`、`silence_seconds`、`ai_polish`、`ai_style_hint`、`punctuation`、`vocabulary.json`、`dict_sources.json`、`wanxiang_mirror`、`history_enabled` |
| 数据目录 | `XDG_DATA_HOME`（默认 `~/.local/share/deepseek-asr`） | `dicts/`（`.dict.yaml` / `.txt` 原始词典）、`lexicon.db`（SQLite 拼音索引） |
| 状态目录 | `XDG_STATE_HOME`（默认 `~/.local/state/deepseek-asr`） | `asr-voice.log`（超过 512 KiB 自动轮转为 `.1`）、`stats.json`（含 `stats.lock` 并发锁） |
| 扩展设置 | GSettings（dconf） | `org.gnome.shell.extensions.asr-osd`（开关、快捷键、主题、位置、波形渲染参数） |

---

## 4. Rime Lua 状态机与防抖机制

[`asr_voice.lua`](../asr_voice.lua) 挂载于 Rime `engine/processors/@before 0`，使用模块级 `active` 表跨输入上下文保存会话状态：

1. **按下触发键**：仅匹配精确按键（或 `Lock+<Key>`），带 `Ctrl`/`Shift`/`Alt` 修饰键的组合直接返回 `kNoop` 透传；若处于 `active.down` 则吞掉重复按下事件。
2. **录音中按 `Esc` 取消**：立即执行 `asr-voice cancel <sid>`，保留 `active.down = true` 并置 `active.cancelled = true`；在用户实际松开触发键前，继续吞掉系统自动连发，待松开触发键时直接复位状态而不调用 `stop`。
3. **跨上下文松手**：允许用户在按下快捷键后切换焦点窗口再松手，利用模块级 `active.sid` 完成 `stop <sid>` 并调用当前 `env.engine:commit_text(text)`。
4. **XWayland 短按连发限流**：部分 XWayland 应用长按功能键会成对发出 `Press`/`Release`。当 1 秒内连续出现 3 次以上 `录音太短` 时，自动短暂限流，避免高频拉起 Python 子进程阻塞输入法。

---

## 5. 音频采集、识别与纠错降级策略

- **设备选择与回退**：`run_daemon()` 读取 `audio_target`。若配置了特定设备，先通过 `pw-dump` 校验设备是否在线；在线则传入 `pw-cat --target <node.name>`，离线则写入日志并自动回退系统默认输入设备。
- **自适应底噪与静音收尾**：前 `0.4s`（4 帧）采样估计 `noise_floor`，动态阈值 `thr = max(-45.0, min(-4.0, noise_floor + 10.0))`，确保高底噪环境下仍能区分人声与静默。静音持续达到 `silence_seconds`（1.0–8.0s）或未听到人声超过 `8.0s` 时自动结束录音。
- **识别与 AI 纠错降级**：
  - 全流程共享同一 `deadline`（松手后 `WAIT_SECONDS = 18s`）。
  - 启用 `light` / `polish` 纠错时，从 `vocabulary.json` 与 `lexicon.db`（分批 SQLite 查询覆盖全句 2–6 字窗口）召回专名。
  - 若 AI 请求超时、HTTP 异常或返回长度异常膨胀（`> max(1.8 * len + 20, 40)`），自动无感降级返回已做本地规则清洗的 ASR 原文。

---

## 6. 离线测试体系

所有核心逻辑均可在无 GNOME Shell、无 PipeWire 硬件及无网络的环境中通过 [`scripts/check.sh`](../scripts/check.sh) 离线验证：

- `tests/test_asr.py`：使用 `runpy` 与临时目录替身覆盖会话竞争、超短按、死进程快退、高底噪收尾、Ogg 探测、AI 纠错与降级、词库建库与长句召回、`pw-dump` 设备解析与回退、文件锁与 CLI 双模式输出。
- `tests/osd_logic_test.mjs`：模拟 `St` / `Clutter` / `Gio.File` 异步读写与 `Gio.FileMonitor`，验证浮层状态机、多屏定位、防淡出竞争、超时隐藏与 `disable()` 清理。
- `tests/prefs_key_test.mjs`：模拟 GTK4 / Libadwaita / `Secret` / `Gio.Subprocess`，验证 4 页签加载、密钥环读写、麦克风列表与断连保留、损坏词库防误覆盖、页签切换暂停动画及窗口关闭资源回收。
- `tests/lua_processor_test.lua`：模拟 Rime `key` / `env` 与 `/dev/shm/asr-voice/` 状态文件，验证修饰键透传、跨上下文松手、`Esc` 取消、XWayland 限流与诊断日志写入。
