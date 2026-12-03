# DeepSeek 语音输入 for Rime（ibus-rime + 小鹤双拼）

在 GNOME、IBus 和 Rime 中使用 F9 语音输入。安装与升级请运行 `bash install.sh`，并重新加载桌面扩展。

## 一句话

按住 F9 说话，松开 1~2 秒后文字直接上屏。走 DeepSeek 云端 ASR，不装本地模型，不切输入源，不碰剪贴板。

首选项支持填写 DeepSeek API Key 并通过系统密钥环（GNOME Keyring）加密保存（优先级高于本地配置文件）。「波形」区域可以用示例或实时试麦调整显示效果，并单独恢复波形默认值。「录音结束方式」可选静音 3 秒结束（默认）或松开 F9 结束。词库中的「词库试写」可以在保存前预览替换结果。

## 标点与专有名词

在「扩展管理器 → ASR Voice → 首选项」选择标点模式。以“打开设置，选好词库。”为例：

| 模式 | 上屏文字 |
| --- | --- |
| 完整标点（默认） | 打开设置，选好词库。 |
| 仅保留逗号 | 打开设置，选好词库 |
| 无标点 | 打开设置选好词库 |

中英文逗号均适用。小数、域名和词库标准写法内部的符号会保留。设置对下一次录音和 CLI 文件转写生效。

在「自定义词库」点「新增」，填写标准写法和误识别写法，点「保存」。例如标准写法填 `PipeWire`，误识别写法填 `派普维尔｜派普威尔`。再次听到这些写法时，本地会替换为 `PipeWire`。展开已有词条可修改，也可删除后保存。多个词条争用同一别名时，保存会提示冲突。

配置目录为 `${XDG_CONFIG_HOME:-~/.config}/deepseek-asr/`。`punctuation` 可填 `full`、`comma` 或 `none`。`vocabulary.json` 的示例如下：

```json
[{"term": "PipeWire", "aliases": ["派普维尔", "派普威尔"]}]
```

DeepSeek 的公开接口仅接收音频。词库在本机对转写结果做单次纠正，词库内容留在本机。可用 `./asr-voice transcribe 文件` 检查最终文字。文件转写支持 16 位 PCM WAV、Ogg Opus（需要 `ffprobe`）和 16 kHz 单声道 16 位小端裸 PCM。双声道文件由服务端识别左声道。[DeepSeek ASR 文档](https://api-docs.deepseek.com/zh-cn/guides/asr)

运行离线测试：

```sh
python3 -m unittest discover -s tests -v
node --test tests/osd_logic_test.mjs
```

## 架构

    按住 F9
      └─ Lua 调用 asr-voice start --session，保存本次录音的会话 ID
           └─ daemon: pw-cat --record --raw  16k/单声道/s16
                ├ 每 100ms 算一次 dBFS，开头 0.4s 估底噪，阈值 = clamp(底噪+12, -45, -28)
                ├ 说过话后连续静音 3s → 自动收尾（兜底忘记松手）
                ├ 110s 硬上限（API 限 120s）／一直没人声 8s 放弃
                └ POST https://api.deepseek.com/v1/tools/asr → 文本写入 /dev/shm/asr-voice/last.out

    松开 F9
      └─ Lua 调用 asr-voice stop <会话 ID>，等待或领取自动收尾的结果
           └─ 读取本次命令的成功输出 → env.engine:commit_text(text)          ← Rime 原生提交上屏

## 已验证（都是真实运行输出，不是推断）

- API 通：6 秒中文 TTS 音频 → 转写一字不差，往返 1.0s；9 秒音频 1.1s
- helper transcribe 自测：ok + 正确文本
- lua 探针实测：`os.execute` / `io.popen` 可用；后台 spawn `cost_s=0`；`commit_text` 实际上屏
- 松开事件可得：`key:repr()` 出现 `Release+F9` → 按住说话可行
- librime-lua 1.16.1 已装：引擎日志 `loading plugin 'lua'`，`error creating ... = 0`
- VAD：环境底噪 -53~-66 dBFS 判"无说话"；播报语音时判为人声并在静音 3s 后自动收尾
- 空闲状态 stop 返回 `err: 没有正在进行的录音`；2 秒环境音 → 接口回空文本 → `err: 没识别出文字`

## 踩过的坑（含验证方式）

1. **pw-record 写 stdout 是 AU 容器（`.snd` 文件头），不是裸 PCM**
   必须用 `pw-cat --record --raw ... -`。踩坑表现：VAD 算出假底噪 -17 dBFS、每帧都当人声。
   验证：`head -c 8 x.raw | xxd` 看到 `2e736e64`（".snd"）。
2. **Fedora 的 lua 支持是独立包 librime-lua**
   不装时所有 `lua_processor`/`lua_filter`/`lua_translator` 静默失败，日志 `engine.cc:312 error creating processor: 'lua_processor'`。
   顺带发现：薄荷配置里 super_preedit / corrector / 计算器 / 时间日期 / 农历 等十余个 lua 增强此前全是死的。
3. **补丁必须打在"当前实际启用的方案"上**
   当前是 `double_pinyin_flypy`（小鹤双拼），不是 `rime_mint`。打在错误的 custom.yaml 上完全无反应。
4. **输入法引擎进程的环境里没有 DEEPSEEK_API_KEY**（探针 `getenv present=false`）
   所以 helper 自己读 `~/.config/deepseek-asr/config`，回退 `~/.hermes/.env`。
5. **pkill -f 会自杀**：`pkill -f 'ibus-engine-rime'`、`pkill -f 'asr-voice _daemon'` 都会匹配到自己那条 shell 命令行，把自己杀掉（实测两次，退出码 -15）。
   要用 `pgrep -f 'ibus-engine-[r]ime'` 这种方括号写法，或 `pkill -x`。
6. **`ibus restart` 在 daemon 死透时会失败并把输入法搞挂**
   恢复：`ibus-daemon -drx --panel disable`（后台）→ `ibus engine rime`。

## 安装（用户操作）

    cd ~/project/rime-voice-asr
    bash install.sh          # 装 helper + lua + 打补丁 + 重建 + 重启引擎

装完在这个目录按 F9 试。回滚：

    bash uninstall.sh        # 删 lua + 清补丁 + 重建重启（helper 保留）

## 自测 / 排障

    cd ~/project/rime-voice-asr
    ./asr-voice transcribe 某个.wav    # 只测上传识别
    ./asr-voice start; 说话; ./asr-voice stop; cat /dev/shm/asr-voice/last.out
    cat /dev/shm/asr_voice.log                     # lua 侧：按键 / 提交 / 失败原因
    tail -20 ~/.local/state/deepseek-asr/asr-voice.log   # helper 侧：底噪 / 时长 / HTTP
    ls -t /tmp/rime.ibus.*.log.INFO.* | head -1 | xargs grep -i lua   # 引擎是否加载 lua

## 成本

0.39 元/小时音频（限时五折，刊例 0.78），精确到秒。一次 10 秒 ≈ 0.001 元。
每天说 20 分钟 ≈ 0.13 元。日志里有每次 duration_ms，可自己核算。

## 状态弹层（GNOME Shell 扩展 asr-osd@local）

屏幕中下方浮层，纯文字：`录音中 3s` → `正在转换…` → `识别完成 12 字` / `识别失败：原因`。
深底 #0d0d0d + 金色 #cd9b5a 字、圆角 12px，距屏幕底部 110px，宽高自适应，淡入淡出 120/160ms。

驱动方式：helper 写 `/dev/shm/asr-voice/state`，扩展每 120ms 读一次。**不需要任何触发动作**。

状态协议（单行，tab 分隔，第 3 段是 serial 时间戳，用来区分"同一结果"与"新一轮结果"）：

    recording<TAB>起始unix秒
    transcribing
    done<TAB>字数<TAB>serial
    error<TAB>原因<TAB>serial
    idle / 文件不存在 → 隐藏

显示策略：`recording`/`transcribing` 常显直到状态变化；`done` 显示 1.4 秒、`error` 显示 3 秒后自动淡出，
淡出后保留 key，避免状态文件里残留的 done 被反复弹出。

### 波形（录音中的 6 根对称柱）

    helper 每 100ms 把最近 32 帧的 dBFS 写进 /dev/shm/asr-voice/level（逗号分隔）
    扩展取最后 6 帧，画成 6 根以中心线上下对称的圆头竖柱：44×22px，放在"录音中"文字左边

- 柱高：`hh = max(BAR_WIDTH/2, clamp((dB+55)/50, 0, 1) × 8px)`，实际总高 = 2×hh
- 噪声门 `GATE_DB = -52`：低于它当静音，避免安静时柱子乱抖
- 非对称平滑：起音 `ATTACK = 0.55`（升得快）、落音 `RELEASE = 0.22`（降得慢），
  这是音频可视化的常规做法（快跟随冲击、慢收敛稳定态），纯等速 EMA 会显得"黏"
- 柱宽 3.5px、间距 4.5px，round line cap（两端圆头，像微信录音那种胶囊柱）
- 6 根 ≈ 最近 0.6 秒；最右是最新一帧
- 只在 `recording` 状态显示，其余状态收起

参考来源（做法一致）：微信录音动效用多根柱子的周期性高度变化模拟声波（感知设计，非真波形渲染）；
华为 AudioCapturer 官方实践是采样→dBFS→映射像素高度→逐帧左移；音乐可视化普遍强调噪声门 + attack/release 平滑。

### 调参：扩展首选项（GSettings）或直接改 dconf

参数都在 schema `org.gnome.shell.extensions.asr-osd` 里，改了即时生效：

- GUI：扩展管理器（Extensions）→ ASR Voice → 齿轮 → 首选项，里面有总开关、标点模式、词库和 6 个波形参数
- CLI（扩展私有 schema 需要指定路径）：

      EXT=~/.local/share/gnome-shell/extensions/asr-osd@local
      GSETTINGS_SCHEMA_DIR=$EXT/schemas gsettings set org.gnome.shell.extensions.asr-osd divisor 28
      # 或直接用 dconf（不需要 schema）
      dconf write /org/gnome/shell/extensions/asr-osd/divisor 28

  键：`voice-enabled`(b) / `height`(i) / `offset`(i) / `divisor`(i) / `gate`(i) / `attack`(d) / `release`(d)
  调大波动：抬 `height`、降 `divisor`；小声想更明显降 `offset`；安静时还抖就抬 `gate`。

### 插件化：一个开关管住浮层和 F9

    GNOME 扩展 asr-osd@local（metadata 里声明 settings-schema）
      ├─ enable()  建浮层 + 起定时器 + 写 /dev/shm/asr-voice/enabled = "1"
      └─ disable() 销毁浮层 + 移除定时器 + 写 enabled = "0"

    Rime lua（asr_voice.lua）
      └─ 每次 F9 先读 enabled 文件：不是 "1" 就 return kNoop → 按键透传给应用

所以在扩展管理器里关掉扩展（或首选项里关 `voice-enabled`），F9 立刻变回普通按键，浮层也不再出现；
重新打开就恢复。`install.sh` 会先写 enabled=1，避免"装好了但重登前 F9 失效"。

按 gjs.guide 的规范落地（这几条容易踩）：

- schema 必须编译在**扩展自己的 `schemas/` 目录**（`glib-compile-schemas <ext>/schemas`），
  `getSettings()` 会优先读它；编译到 `~/.local/share/glib-2.0/schemas` 不是扩展的标准做法
- 初始化阶段（模块顶层 / constructor）不建对象、不连信号、不加定时源，全部放 `enable()`；
  `disable()` 里销毁对象、断开连接、移除源（本扩展的 `_settings.connect` 有存 id 并 disconnect）
- `disable()` 里必须显式写 `enabled=0`：早期版本我用 `force` 参数写成了"按设置回读"，导致停用后又写回 "1"

### 为什么必须注销重登

GNOME 51 Wayland 下新建的扩展目录**不会**被运行时扫描：

- `gnome-extensions enable asr-osd@local` → `扩展"asr-osd@local"不存在`
- `gnome-extensions install --force x.zip` 也无济于事，`gnome-extensions list` 里仍没有

只有注销/重登（shell 重启扫描）后才会加载。install.sh 已把它写进
`org.gnome.shell enabled-extensions`，所以重登即自动启用，不用再手动 enable。

### GNOME 51 的两个 addChrome 坑（已在 2026-11-16 踩过并修）

从 shell 自带的 JS 里抠出真签名（比猜 API 快）：

    gresource extract /usr/lib64/gnome-shell/libshell-51.so /org/gnome/shell/ui/layout.js > /tmp/shell-layout.js

1. **参数只认两个**：`layout.js` 的 `defaultParams = {trackFullscreen, affectsStruts}`，
   其余键会在 `Params.parse` 里抛 `Unrecognized parameter "xxx"`，导致扩展 enable 直接 ERROR。
   （`affectsInputRegion` 是 GNOME 45~47 时代的写法，51 已删。）
2. **`addChrome` 是塞在窗口下面的**（`set_child_below_sibling(actor, global.top_window_group)`），
   弹层会被当前窗口盖住。要在窗口之上必须用 **`addTopChrome`**。
   排查残留状态：`gnome-extensions info asr-osd@local` 显示 `状态: ERROR` 就是 enable 抛异常，
   具体错误在 `journalctl --user -b -o cat | grep -i 'asr-osd'`。

### 真机验证记录（2026-11-16 通过）

    lua 侧:  press -> start          （长按 F9 会连发 press，helper 里 "already recording" 挡掉，不会开多个 daemon）
    helper:  record end reason=松手结束 duration=4.10s speech=True
    helper:  asr ok duration_ms=4096 chars=8
    lua 侧:  commit 24 chars         ← 上屏成功
    浮层:    录音中 Ns → 正在转换… → 已上屏 N 字（当时版本文案）

⚠ **不要用 portal 截图验证这个浮层**：`portal-shot full` 不包含 shell 自己的界面层
（`addTopChrome` 的 actor 不在截图里），截出来是空的。验证靠肉眼，或录屏。
（这是我第一次误判"弹层没出现"的原因，别再重复。）

### 残留状态兜底

helper 若被 kill 在录音中途，state 文件会停在 `recording`。扩展在 `recording` 超过 130 秒时按 idle 处理，
避免浮层永远显示"录音中"。（改完这种代码不用注销，下次登录自然生效。）

### 已被排除的替代方案（别再试）

- `org.gnome.Shell.ShowOSD`：`AccessDenied: ShowOSD is not allowed`（和截图接口一样只放行内部/portal）
- `notify-send`：只能顶部通知横幅，且无法持久显示"录音中"
- XWayland 自绘窗口：本机 libX11-devel + Xft 头文件 + gcc 都在，可行，但要在 C 里自己画文字/置顶，不如扩展干净

### 离线验证状态机（不用重登就能测）

`tests/osd_logic_test.mjs` 用 Node 打桩（假 GLib/St/Clutter/Main）跑 extension.js 的 _tick：

    node ~/project/rime-voice-asr/tests/osd_logic_test.mjs

输出每步的 text/visible/pos。改完扩展先跑这个，再重登，避免"重登一次发现不弹"。

## 已知限制

- 松开到上屏的 1~2 秒里 Rime 阻塞（一个进程服务所有应用，期间输入法无响应）
- 默认模式下说话中途停顿 3 秒会自动结束，可在首选项切换为松开 F9 结束
- 识别失败时浮层显示原因。快速点按产生的过短录音会静默跳过。
- 音频上行到 DeepSeek 云端（要离线就退回 VoCoType/FunASR 本地模型方案）
- 只给小鹤双拼打了补丁；换方案要再给对应 custom.yaml 加同一行

## 文件清单

    ~/project/rime-voice-asr/     ← 源码与脚本（本目录）
      asr-voice                      helper（Python 标准库，~350 行）
      asr_voice.lua                  lua 处理器（~85 行）
      extension/asr-osd@local/       状态弹层 GNOME 扩展（extension.js + metadata.json）
      tests/osd_logic_test.mjs       扩展状态机的离线测试（Node 打桩）
      install.sh / uninstall.sh
    ~/.local/bin/asr-voice           install.sh 复制过去的执行入口
    ~/.config/ibus/rime/lua/asr_voice.lua
    ~/.local/share/gnome-shell/extensions/asr-osd@local/   由 install.sh 复制
    ~/.config/deepseek-asr/config    可选：DEEPSEEK_API_KEY=...
    /dev/shm/asr-voice/              运行时（last.out / state / level / session.json / session.lock）
    ~/.local/state/deepseek-asr/asr-voice.log
