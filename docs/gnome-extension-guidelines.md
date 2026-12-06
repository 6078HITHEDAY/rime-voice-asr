# GNOME Shell 扩展开发与审核注意事项

本文档总结本项目扩展 [`extension/asr-osd@myflycat.github.com/`](../extension/asr-osd@myflycat.github.com) 所遵循的 GNOME Shell 45–51 规范，以及面向后续维护和潜在上架 `extensions.gnome.org`（EGO）的对照清单。

---

## 1. 生命周期与模块隔离

- **禁止在模块顶层产生副作用**：导入 `extension.js`、`prefs.js` 或其子模块时，不得实例化 `GI` 对象（如 `Secret.Schema`、`Gio.Settings`）、注册信号、启动定时器或修改 GNOME Shell UI。所有运行时对象必须在 `Extension.enable()` 或 `ExtensionPreferences.fillPreferencesWindow()` 内创建。
- **`disable()` 必须完整对称清理**：
  - 取消 `Gio.Cancellable`（先发出最终停用状态写盘与活动会话取消，再取消常驻读取用的 `this._cancellable`）。
  - 移除主循环定时器（`GLib.Source.remove`）和空闲回调（`this._placeIdleId`）。
  - 断开所有 GSettings 与 `Gio.FileMonitor` 信号，调用 `this._monitor.cancel()`。
  - 从 `Main.layoutManager` 移除并销毁 UI Actor，清空实例属性引用以便 GC 回收。
- **Shell 与首选项进程隔离**：`prefs.js` 运行在独立的 GTK4/Libadwaita 进程中，严禁导入 `St`、`Clutter`、`Meta`、`Shell` 或 `resource:///org/gnome/shell/...` 下的模块。

## 2. Shell 主线程 I/O 与子进程规范

- **避免同步文件读写**：在 GNOME Shell 主进程中，不得在热路径使用 `GLib.file_get_contents()` 或 `GLib.file_set_contents()`。本项目扩展已改用：
  - `Gio.File.load_contents_async()` + `load_contents_finish()` 读取 `/dev/shm/asr-voice/state`、`level` 与 `session.json`（配合 `_stateReading` / `_stateQueued` 合并并发请求）。
  - `Gio.File.replace_contents_bytes_async()` + `replace_contents_finish()` 异步写出 `enabled` 与 `hotkey`。
- **使用 `Gio.Subprocess` 替代旧式 `GLib.spawn_async`**：外部取消命令统一通过 `Gio.Subprocess.new([helper, 'cancel', id], Gio.SubprocessFlags.NONE)` 发起，避免悬空文件描述符和低层回调隐患。

## 3. 首选项（GTK4 / Libadwaita）规范与性能

- **模块化拆分**：`prefs.js` 按页签拆分为：
  - `prefs/common.js`（配置读写、异步 `runHelper`、生命周期追踪器 `createTracker`）
  - `prefs/generalPage.js`（总开关、快捷键、麦克风选择、结束方式、API Key 密钥环）
  - `prefs/appearancePage.js`（浮层主题与位置、实时预览与试麦、波形参数）
  - `prefs/textPage.js`（AI 纠错、标点、万象/外部词库、自定义词库与试写）
  - `prefs/diagPage.js`（最近识别记录、用量统计、环境自检）
- **资源与信号完整释放**：
  - `createTracker(window)` 在 `close-request` 时集中取消 `Cancellable`、终止子进程、移除定时器、清理 `Gtk.CssProvider`。
  - `appearancePage.js` 中绑定的 `settings` `'changed'`、`Adw.StyleManager` `'notify::dark'` 与 `window` `'notify::visible-page'` 信号均在 `tracker.onClose()` 中显式 `disconnect()`。
- **避免后台定时器空转**：`appearancePage.js` 的 33ms 预览动画定时器通过 `syncPreviewTimer()` 控制，仅在「外观与波形」页签可见且处于试麦或动态预览状态时运行；切换到其他页签或静态状态（`done` / `error`）时自动暂停。
- **禁止冗余防御性样板代码**：在确认目标环境为 GNOME 45+（GTK4 / Libadwaita）后，不再对必然存在的原生 API（如 `remove_all_transitions()`、`set_child()`、`GLib.Source.remove()`、`Gtk.CssProvider`）套用空 `try-catch`、GTK3 兼容分支或无意义的 `typeof` 探测。

## 4. GSettings Schema 规范

- Schema 文件位于 [`schemas/org.gnome.shell.extensions.asr-osd.gschema.xml`](../extension/asr-osd@myflycat.github.com/schemas/org.gnome.shell.extensions.asr-osd.gschema.xml)，并在 `metadata.json` 中通过 `"settings-schema"` 声明。
- 字符串枚举键（`hotkey`、`osd-theme`、`osd-position`）使用 `<choices>` 约束合法值，数值键使用 `<range>` 约束范围。
- 修改 schema 后必须通过严格校验并重新编译：
  ```bash
  glib-compile-schemas --strict --dry-run extension/asr-osd@myflycat.github.com/schemas
  ```
- 仓库 `.gitignore` 忽略 `gschemas.compiled`，由 `install.sh` 在安装目录执行编译。

## 5. GNOME 45–51 版本兼容要点

- **`St` 控件布局属性**：GNOME 48 起废弃 `St` 的 `vertical` 属性并在 GNOME 50 移除；若新增垂直 `St.BoxLayout`，必须使用 `orientation: Clutter.Orientation.VERTICAL`（当前浮层为水平胶囊，不受影响）。
- **动画 API**：当前使用 `actor.ease({...})` 兼容 GNOME 45–51；GNOME 50 新增 `easeAsync()`，若后续放弃 45–49 兼容可按需迁移。
- **避免过早声明未发布版本**：`metadata.json` 中 `"shell-version"` 当前包含 `"45"` 至 `"51"`（本机运行环境为 GNOME Shell 51.1）。若面向社区发布打包，应只保留实际测试通过的版本号。

## 6. 本项目与 EGO（extensions.gnome.org）上架标准的差异说明

本项目当前定位为**通过 GitHub + `install.sh` 分发的多组件桌面工具**（GNOME 扩展 + IBus Rime Lua + Python helper）。若未来计划单独向 EGO 提交审核，还需额外满足以下硬性要求：

| 项目 | 当前状态 | EGO 上架要求 |
| --- | --- | --- |
| `uuid` | 已使用 `asr-osd@myflycat.github.com` | 符合全局唯一域名格式要求 |
| `metadata.json` 的 `url` | 未设置 | 建议指向项目源码仓库 URL |
| 开源许可证 | 已添加根目录 `LICENSE`（`GPL-2.0-or-later`） | EGO 强制要求与 `GPL-2.0-or-later` 兼容 |
| 外部依赖架构 | 依赖 `~/.local/bin/asr-voice` 与 Rime Lua 补丁 | EGO 通常要求扩展本身可独立运行，不鼓励依赖外部未打包脚本及独立配置文件 |

---

## 参考文档

- [GJS Guide — Extension Review Guidelines](https://gjs.guide/extensions/review-guidelines/review-guidelines.html)
- [GJS Guide — Anatomy of an Extension](https://gjs.guide/extensions/overview/anatomy.html)
- [GJS Guide — Preferences (`ExtensionPreferences`)](https://gjs.guide/extensions/development/preferences.html)
- [GJS Guide — GNOME Shell 45–50 Porting Guides](https://gjs.guide/extensions/upgrading/gnome-shell-45.html)
