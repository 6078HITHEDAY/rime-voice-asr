import {HOTKEY_OPTIONS, resolveTheme} from './theme.js';
import {advance, draw, drawStatusBadge, waveWidth} from './wave.js';
// asr-osd@myflycat.github.com —— 语音输入胶囊浮层 + 快捷键总开关
//
// 输入：/dev/shm/asr-voice/state   单行 tab 分隔，由 asr-voice helper 写
//        recording<TAB>起始unix秒<TAB>sid[<TAB>静音倒计时秒]
//        transcribing<TAB>时间戳<TAB>sid
//        polishing<TAB>时间戳<TAB>sid
//        done<TAB>字数<TAB>serial[<TAB>1/0]
//        error<TAB>原因<TAB>serial / idle
//       /dev/shm/asr-voice/level   最近 32 帧 dBFS（逗号分隔）
// 输出：/dev/shm/asr-voice/enabled "1"/"0"，Rime 的 lua 处理器据此决定是否生效
//       /dev/shm/asr-voice/hotkey  触发快捷键名称（默认 F9）
//
// 参数走 GSettings（org.gnome.shell.extensions.asr-osd），改完即时生效。

import Cairo from 'cairo';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const RUNDIR = '/dev/shm/asr-voice';
const STATE_FILE = `${RUNDIR}/state`;
const LEVEL_FILE = `${RUNDIR}/level`;
const ENABLED_FILE = `${RUNDIR}/enabled`;
const HOTKEY_FILE = `${RUNDIR}/hotkey`;
const CONTEXT_FILE = `${RUNDIR}/context`;
const ADAPTIVE_FILE = `${RUNDIR}/adaptive`;
const LEARN_RIME_FILE = `${RUNDIR}/learn_rime`;

const ACTIVE_POLL_MS = 33;      // 活跃态 ~30 FPS 丝滑动画；空闲态自动停止定时器（0 轮询）
const BADGE_SIZE = 20;
const STALE_TIMEOUT = 25;       // 秒：helper 异常退出时防止"正在识别/纠错"常驻

export default class AsrOsd extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._cfg = this._readCfg();
        this._isDarkSystem = true;
        this._ifaceSettings = null;
        this._ifaceId = 0;

        try {
            this._ifaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
            this._isDarkSystem = this._ifaceSettings.get_string('color-scheme') !== 'prefer-light';
            this._ifaceId = this._ifaceSettings.connect('changed::color-scheme', () => {
                this._isDarkSystem = this._ifaceSettings.get_string('color-scheme') !== 'prefer-light';
                this._applyTheme();
            });
        } catch (_e) {
            this._ifaceSettings = null;
            this._ifaceId = 0;
        }

        this._palette = resolveTheme(this._cfg.osdTheme, this._isDarkSystem);

        this._wave = new St.DrawingArea({
            width: waveWidth(this._cfg.waveBars),
            height: this._cfg.height,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._wave.connect('repaint', () => this._drawWave());

        this._badge = new St.DrawingArea({
            width: BADGE_SIZE,
            height: BADGE_SIZE,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._badge.connect('repaint', () => this._drawBadge());

        this._label = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._subLabel = new St.Label({
            text: '',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });

        this._box = new St.BoxLayout({
            reactive: false,
            visible: false,
            opacity: 0,
        });
        this._box.add_child(this._wave);
        this._box.add_child(this._badge);
        this._box.add_child(this._label);
        this._box.add_child(this._subLabel);

        // 尺寸一变就重新居中（文字长度、波形高度都会影响宽度/高度）
        this._box.connect('notify::width', () => this._place());
        this._box.connect('notify::height', () => this._place());
        this._box.connect('destroy', () => {
            this._stopTimer();
            if (this._placeIdleId) {
                GLib.Source.remove(this._placeIdleId);
                this._placeIdleId = 0;
            }
            this._box = null;
            this._label = null;
            this._subLabel = null;
            this._wave = null;
            this._badge = null;
        });

        Main.layoutManager.addTopChrome(this._box, {
            affectsStruts: false,
            trackFullscreen: false,
        });

        this._decoder = new TextDecoder();
        this._encoder = new TextEncoder();
        this._cancellable = new Gio.Cancellable();
        this._stateFile = Gio.File.new_for_path(STATE_FILE);
        this._levelFile = Gio.File.new_for_path(LEVEL_FILE);
        this._enabledFile = Gio.File.new_for_path(ENABLED_FILE);
        this._hotkeyFile = Gio.File.new_for_path(HOTKEY_FILE);
        this._contextFile = Gio.File.new_for_path(CONTEXT_FILE);
        this._adaptiveFile = Gio.File.new_for_path(ADAPTIVE_FILE);
        this._learnRimeFile = Gio.File.new_for_path(LEARN_RIME_FILE);
        this._sessionFile = Gio.File.new_for_path(`${RUNDIR}/session.json`);
        this._state = {kind: 'idle', extra: '', serial: '', detail: '', flag: ''};
        this._stateReading = false;
        this._stateQueued = false;
        this._levelReading = false;
        this._levels = [];
        this._barSmooth = new Array(this._cfg.waveBars).fill(0);
        this._lastKey = 'idle';
        this._lastText = '';
        this._lastSubText = '';
        this._badgeKind = 'none';
        this._animPhase = 0;
        this._lastTickUs = GLib.get_monotonic_time();
        this._hideAt = 0;
        this._hiding = false;
        this._placeIdleId = 0;
        this._timer = 0;
        this._monitor = null;
        this._monitorId = 0;
        this._focusId = 0;
        this._lastAppId = null;
        this._pendingKey = null;
        this._pendingSince = 0;
        this._enabledValue = null;
        this._hotkeyValue = null;
        this._adaptiveValue = null;
        this._learnRimeValue = null;

        this._applyTheme();

        this._settingsId = this._settings.connect('changed', () => {
            const prevBars = this._cfg ? this._cfg.waveBars : 0;
            this._cfg = this._readCfg();
            if (this._cfg.waveBars !== prevBars)
                this._barSmooth = new Array(this._cfg.waveBars).fill(0);
            if (this._wave) {
                this._wave.set_size(waveWidth(this._cfg.waveBars), this._cfg.height);
                this._wave.queue_repaint();
            }
            this._applyTheme();
            this._writeEnabled();
            this._writeHotkey();
            this._writeAdaptiveFlags();
            this._place();
        });

        this._writeEnabled();
        this._writeHotkey();
        this._writeAdaptiveFlags();

        try {
            const dir = Gio.File.new_for_path(RUNDIR);
            this._monitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._monitorId = this._monitor.connect('changed', (_mon, file, otherFile) => {
                const name = file?.get_basename();
                const other = otherFile?.get_basename();
                if (name === 'state' || other === 'state')
                    this._refreshState(true);
                else if ((name === 'level' || other === 'level') && this._state?.kind === 'recording')
                    this._refreshLevels();
            });
        } catch (e) {
            console.error(e, 'asr-osd monitor_directory failed, falling back to polling');
            this._monitor = null;
            this._monitorId = 0;
            this._ensureTimer();
        }

        this._tick();
    }

    disable() {
        this._writeEnabled('0', true);
        this._writeAdaptiveFlags('0', '0', true);
        if (this._focusId && globalThis.global?.display) {
            globalThis.global.display.disconnect(this._focusId);
            this._focusId = 0;
        }
        this._lastAppId = null;
        this._clearContextFile(true);
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }

        this._stopTimer();
        if (this._monitor) {
            if (this._monitorId) {
                this._monitor.disconnect(this._monitorId);
                this._monitorId = 0;
            }
            this._monitor.cancel();
            this._monitor = null;
        }
        if (this._placeIdleId) {
            GLib.Source.remove(this._placeIdleId);
            this._placeIdleId = 0;
        }
        if (this._settingsId) {
            this._settings.disconnect(this._settingsId);
            this._settingsId = 0;
        }
        if (this._ifaceSettings && this._ifaceId) {
            this._ifaceSettings.disconnect(this._ifaceId);
            this._ifaceId = 0;
        }
        this._ifaceSettings = null;
        if (this._box) {
            Main.layoutManager.removeChrome(this._box);
            this._box.destroy();
            this._box = null;
        }
        this._label = null;
        this._subLabel = null;
        this._wave = null;
        this._badge = null;
        this._settings = null;
        this._decoder = null;
        this._encoder = null;
        this._stateFile = null;
        this._levelFile = null;
        this._enabledFile = null;
        this._hotkeyFile = null;
        this._contextFile = null;
        this._adaptiveFile = null;
        this._learnRimeFile = null;
        this._sessionFile = null;
        this._state = null;
        this._stateReading = false;
        this._stateQueued = false;
        this._levelReading = false;
        this._levels = null;
        this._barSmooth = null;
        this._cfg = null;
        this._palette = null;
        this._enabledValue = null;
        this._hotkeyValue = null;
        this._adaptiveValue = null;
        this._learnRimeValue = null;
        this._lastAppId = null;
        this._hiding = false;
        this._lastKey = null;
        this._lastText = '';
        this._lastSubText = '';
        this._badgeKind = 'none';
        this._hideAt = 0;
        this._pendingKey = null;
        this._pendingSince = 0;
    }

    _ensureTimer() {
        if (this._timer || !this._box)
            return;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ACTIVE_POLL_MS, () => {
            try {
                this._tick();
            } catch (e) {
                console.error(e, 'asr-osd tick failed');
            }
            return this._timer ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
        });
    }

    _stopTimer() {
        if (this._timer) {
            GLib.Source.remove(this._timer);
            this._timer = 0;
        }
    }

    // ---------------------------------------------------------------- 主题与样式

    _applyTheme() {
        if (!this._box || !this._cfg)
            return;
        const p = resolveTheme(this._cfg.osdTheme, this._isDarkSystem);
        this._palette = p;
        this._box.style =
            `background-color: ${p.bg};` +
            `border: 1px solid ${p.border};` +
            `border-radius: 999px;` +
            `box-shadow: ${p.shadow};` +
            `padding: 9px 18px;` +
            `spacing: 10px;`;
        this._label.style =
            `color: ${p.text};` +
            `font-size: 14px;` +
            `font-weight: 600;` +
            `font-feature-settings: "tnum";`;
        this._subLabel.style =
            `color: ${p.subText};` +
            `font-size: 13px;` +
            `font-weight: 400;`;
        if (this._wave?.visible)
            this._wave.queue_repaint();
        if (this._badge?.visible)
            this._badge.queue_repaint();
    }

    // ---------------------------------------------------------------- 开关与快捷键同步

    _writeTextAsync(file, text, cancellable, errContext) {
        if (!file || !this._encoder)
            return;
        GLib.mkdir_with_parents(RUNDIR, 0o700);
        const bytes = new GLib.Bytes(this._encoder.encode(String(text)));
        file.replace_contents_bytes_async(
            bytes,
            null,
            false,
            Gio.FileCreateFlags.REPLACE_DESTINATION,
            cancellable,
            (f, res) => {
                try {
                    f.replace_contents_finish(res);
                } catch (e) {
                    if (!cancellable?.is_cancelled())
                        console.error(e, errContext);
                }
            }
        );
    }

    _writeEnabled(value, onDisable = false) {
        const v = (value === undefined || value === null)
            ? (this._settings && this._settings.get_boolean('voice-enabled') ? '1' : '0')
            : String(value);
        if (v === this._enabledValue)
            return;

        this._enabledValue = v;
        this._writeTextAsync(
            this._enabledFile,
            v,
            onDisable ? null : this._cancellable,
            'asr-osd 写 enabled 失败'
        );
        if (v === '0' && this._sessionFile) {
            this._sessionFile.load_contents_async(null, (f, res) => {
                try {
                    const [ok, bytes] = f.load_contents_finish(res);
                    if (!ok)
                        return;
                    const {id, phase} = JSON.parse(new TextDecoder().decode(bytes));
                    const helper = `${GLib.get_home_dir()}/.local/bin/asr-voice`;
                    if (phase !== 'claimed' && /^[a-f0-9]{32}$/.test(id) &&
                        GLib.file_test(helper, GLib.FileTest.IS_EXECUTABLE))
                        Gio.Subprocess.new([helper, 'cancel', id], Gio.SubprocessFlags.NONE);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                        console.error(e, 'asr-osd 取消活跃会话失败');
                }
            });
        }
    }

    _writeHotkey() {
        const raw = this._cfg?.hotkey || 'F9';
        const hotkey = HOTKEY_OPTIONS.includes(raw) ? raw : 'F9';
        if (hotkey === this._hotkeyValue)
            return;
        this._hotkeyValue = hotkey;
        this._writeTextAsync(this._hotkeyFile, hotkey, this._cancellable, 'asr-osd 写 hotkey 失败');
    }

    _normalizeAppId(raw) {
        return String(raw || '')
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 48);
    }

    _clearContextFile(onDisable = false) {
        if (!this._contextFile)
            return;
        const cancellable = onDisable ? null : this._cancellable;
        this._contextFile.delete_async(GLib.PRIORITY_DEFAULT, cancellable, (f, res) => {
            try {
                f.delete_finish(res);
            } catch (e) {
                if (!cancellable?.is_cancelled() && !e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    console.error(e, 'asr-osd 清理 context 失败');
            }
        });
    }

    _updateFocusApp() {
        if (!this._cfg?.adaptiveLearning || !this._contextFile)
            return;
        const win = globalThis.global?.display?.get_focus_window?.();
        const raw = win?.get_wm_class?.() || win?.get_wm_class_instance?.() || '';
        const appId = this._normalizeAppId(raw);
        if (!appId || appId === this._lastAppId)
            return;
        this._lastAppId = appId;
        this._writeTextAsync(
            this._contextFile,
            `${appId}\t${Math.floor(Date.now() / 1000)}\n`,
            this._cancellable,
            'asr-osd 写 context 失败'
        );
    }

    _syncFocusMonitor() {
        const enabled = Boolean(this._cfg?.adaptiveLearning);
        const display = globalThis.global?.display;
        if (enabled) {
            if (!this._focusId && display) {
                this._focusId = display.connect('notify::focus-window', () => this._updateFocusApp());
                this._updateFocusApp();
            }
            return;
        }
        if (this._focusId && display) {
            display.disconnect(this._focusId);
            this._focusId = 0;
        }
        this._lastAppId = null;
        this._clearContextFile();
    }

    _writeAdaptiveFlags(adaptiveOverride, learnOverride, onDisable = false) {
        const adaptiveOn = adaptiveOverride !== undefined
            ? String(adaptiveOverride) === '1'
            : Boolean(this._cfg?.adaptiveLearning);
        const learnOn = learnOverride !== undefined
            ? String(learnOverride) === '1'
            : (adaptiveOn && Boolean(this._cfg?.adaptiveRimeLearn));
        const aVal = adaptiveOn ? '1' : '0';
        const lVal = learnOn ? '1' : '0';
        const cancellable = onDisable ? null : this._cancellable;

        if (aVal !== this._adaptiveValue) {
            this._adaptiveValue = aVal;
            this._writeTextAsync(this._adaptiveFile, aVal, cancellable, 'asr-osd 写 adaptive 失败');
        }
        if (lVal !== this._learnRimeValue) {
            this._learnRimeValue = lVal;
            this._writeTextAsync(this._learnRimeFile, lVal, cancellable, 'asr-osd 写 learn_rime 失败');
        }
        if (!onDisable)
            this._syncFocusMonitor();
    }

    // ---------------------------------------------------------------- 配置

    _readCfg() {
        const s = this._settings;
        if (!s) {
            return {
                hotkey: 'F9',
                osdTheme: 'gold-dark',
                osdPosition: 'bottom',
                osdOffset: 96,
                waveBars: 8,
                height: 34,
                offset: 48,
                divisor: 34,
                gate: -50,
                attack: 0.6,
                release: 0.22,
                adaptiveLearning: false,
                adaptiveRimeLearn: false,
            };
        }
        return {
            hotkey: s.get_string('hotkey') || 'F9',
            osdTheme: s.get_string('osd-theme') || 'gold-dark',
            osdPosition: s.get_string('osd-position') || 'bottom',
            osdOffset: Math.max(32, Math.min(260, s.get_int('osd-offset'))),
            waveBars: Math.max(6, Math.min(12, s.get_int('wave-bars'))),
            height: s.get_int('height'),
            offset: s.get_int('offset'),
            divisor: Math.max(12, s.get_int('divisor')),
            gate: s.get_int('gate'),
            attack: s.get_double('attack'),
            release: s.get_double('release'),
            adaptiveLearning: Boolean(s.get_boolean('adaptive-learning')),
            adaptiveRimeLearn: Boolean(s.get_boolean('adaptive-rime-learn')),
        };
    }

    // ---------------------------------------------------------------- 读取

    _decode(bytes) {
        if (!this._decoder)
            this._decoder = new TextDecoder();
        return this._decoder.decode(bytes);
    }

    _parseState(bytes) {
        const text = this._decode(bytes).trim();
        if (!text)
            return {kind: 'idle', extra: '', serial: '', detail: '', flag: ''};
        const parts = text.split('\t');
        return {
            kind: parts[0],
            extra: parts.length > 1 ? parts[1] : '',
            serial: parts.length > 2 ? parts[2] : '',
            detail: parts.length > 3 ? parts[3] : '',
            flag: parts.length > 4 ? parts[4] : '',
        };
    }

    _parseLevels(bytes) {
        const text = this._decode(bytes).trim();
        if (!text)
            return [];
        return text.split(',')
            .map(v => parseFloat(v))
            .filter(v => !Number.isNaN(v));
    }

    _refreshState(triggerApply = true) {
        if (!this._stateFile || !this._box)
            return;
        if (this._stateReading) {
            this._stateQueued = true;
            return;
        }
        this._stateReading = true;
        let sync = true;
        const cancellable = this._cancellable;
        this._stateFile.load_contents_async(cancellable, (f, res) => {
            this._stateReading = false;
            if (cancellable?.is_cancelled() || !this._box)
                return;
            try {
                const [ok, bytes] = f.load_contents_finish(res);
                this._state = ok
                    ? this._parseState(bytes)
                    : {kind: 'idle', extra: '', serial: '', detail: '', flag: ''};
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    console.error(e, 'asr-osd 读 state 失败');
                this._state = {kind: 'idle', extra: '', serial: '', detail: '', flag: ''};
            }
            if (this._state.kind === 'recording')
                this._refreshLevels();
            if (triggerApply || !sync)
                this._applyState();
            if (this._stateQueued) {
                this._stateQueued = false;
                this._refreshState(true);
            }
        });
        sync = false;
    }

    _refreshLevels() {
        if (!this._levelFile || !this._box || this._levelReading)
            return;
        this._levelReading = true;
        const cancellable = this._cancellable;
        this._levelFile.load_contents_async(cancellable, (f, res) => {
            this._levelReading = false;
            if (cancellable?.is_cancelled() || !this._box)
                return;
            try {
                const [ok, bytes] = f.load_contents_finish(res);
                this._levels = ok ? this._parseLevels(bytes) : [];
            } catch (_e) {
                this._levels = [];
            }
        });
    }

    // ---------------------------------------------------------------- 布局（跟随当前显示器）

    _place() {
        const mon = Main.layoutManager.currentMonitor || Main.layoutManager.primaryMonitor;
        if (!mon || !this._box || !this._cfg)
            return;

        const [minW, natW] = this._box.get_preferred_width(-1);
        const width = Math.min(Math.max(natW, minW), mon.width - 80);
        const [, natH] = this._box.get_preferred_height(width);

        const x = mon.x + Math.round((mon.width - width) / 2);
        const offset = this._cfg.osdOffset;
        const y = this._cfg.osdPosition === 'top'
            ? mon.y + offset
            : mon.y + mon.height - natH - offset;
        this._box.set_position(x, y);
    }

    // ---------------------------------------------------------------- 波形与状态徽章

    _drawWave() {
        if (!this._wave || !this._palette)
            return;
        const cr = this._wave.get_context();
        const [w, h] = this._wave.get_surface_size();

        cr.save();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.restore();

        draw(cr, w, h, this._barSmooth, this._palette.waveRgb);
    }

    _drawBadge() {
        if (!this._badge || !this._palette)
            return;
        const cr = this._badge.get_context();
        const [w, h] = this._badge.get_surface_size();

        cr.save();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.restore();

        if (this._badgeKind !== 'none')
            drawStatusBadge(cr, w, h, this._badgeKind, this._animPhase, this._palette);
    }

    // ---------------------------------------------------------------- 显示与动画

    _schedulePlace() {
        if (this._placeIdleId)
            return;
        this._placeIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._placeIdleId = 0;
            this._place();
            return GLib.SOURCE_REMOVE;
        });
    }

    _setTexts(text, subText) {
        if (text !== this._lastText) {
            this._lastText = text;
            this._label.set_text(text);
        }
        if (subText !== this._lastSubText) {
            this._lastSubText = subText;
            this._subLabel.set_text(subText);
            this._subLabel.visible = Boolean(subText);
        }
    }

    _show(text, subText = '') {
        if (!this._box)
            return;
        const wasVisible = this._box.visible && !this._hiding;
        this._hiding = false;
        this._box.remove_all_transitions();
        this._setTexts(text, subText);
        if (!wasVisible)
            this._box.translation_y = this._cfg?.osdPosition === 'top' ? -8 : 8;
        this._box.show();
        this._place();
        this._schedulePlace();
        this._box.ease({
            opacity: 255,
            translation_y: 0,
            duration: 140,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _hide() {
        if (!this._box || !this._box.visible || this._hiding)
            return;
        if (this._box.opacity === 0) {
            this._box.hide();
            return;
        }
        this._hiding = true;
        this._box.remove_all_transitions();
        this._box.ease({
            opacity: 0,
            translation_y: this._cfg?.osdPosition === 'top' ? -6 : 6,
            duration: 160,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._hiding && this._box) {
                    this._hiding = false;
                    this._box.translation_y = 0;
                    this._box.hide();
                }
            },
        });
    }

    _tick() {
        if (!this._box)
            return;
        this._refreshState(false);
        if (this._state?.kind === 'recording')
            this._refreshLevels();
        this._applyState();
    }

    _applyState() {
        if (!this._box || !this._state)
            return;

        const st = this._state;
        const nowUs = GLib.get_monotonic_time();
        const now = nowUs / 1000000;
        const dtSec = Math.min(0.25, Math.max(0.01, (nowUs - this._lastTickUs) / 1000000));
        this._lastTickUs = nowUs;
        this._animPhase += dtSec * 5.2;
        const cfg = this._cfg;

        if (st.kind !== 'transcribing' && st.kind !== 'polishing') {
            this._pendingKey = null;
            this._pendingSince = 0;
        }

        // 只有录音中显示波形
        if (st.kind === 'recording') {
            advance(this._levels, this._barSmooth, cfg, dtSec);
            if (!this._wave.visible)
                this._wave.show();
            this._wave.queue_repaint();
        } else if (this._wave.visible) {
            this._wave.hide();
        }

        let text = null;
        let subText = '';
        let key = null;
        let pinned = false;
        let hideDuration = 1.5;
        let nextBadge = 'none';

        switch (st.kind) {
        case 'recording': {
            const start = parseFloat(st.extra);
            const elapsed = Number.isNaN(start)
                ? 0
                : Math.max(0, Math.floor(Date.now() / 1000 - start));
            if (elapsed > 130)
                break;          // 残留状态兜底：helper 被 kill 时别永远显示"录音中"
            text = `录音中  ${elapsed}s`;
            subText = st.detail ? `${st.detail}s 后结束` : '';
            key = `recording:${st.serial || st.extra}`;
            pinned = true;
            break;
        }
        case 'transcribing':
        case 'polishing': {
            const start = parseFloat(st.extra);
            const pKey = `${st.kind}:${st.serial || st.extra}`;
            if (this._pendingKey !== pKey) {
                this._pendingKey = pKey;
                this._pendingSince = now;
            }
            if ((!Number.isNaN(start) && (Date.now() / 1000 - start) > STALE_TIMEOUT) ||
                (now - this._pendingSince > STALE_TIMEOUT))
                break;          // 残留状态兜底：helper 异常退出时别永远常驻
            text = st.kind === 'polishing' ? 'AI 纠错中…' : '正在识别…';
            key = pKey;
            pinned = true;
            nextBadge = st.kind;
            break;
        }
        case 'done': {
            const polished = st.flag === '1' || st.detail === '1';
            text = `${polished ? '✦ ' : ''}已上屏 ${st.extra} 字`;
            hideDuration = 1.5;
            key = `done:${st.serial}`;
            nextBadge = 'done';
            break;
        }
        case 'error':
            text = `识别失败：${st.extra}`;
            key = `error:${st.serial}`;
            hideDuration = 3.2;
            nextBadge = 'error';
            break;
        default:
            break;
        }

        if (nextBadge !== this._badgeKind) {
            this._badgeKind = nextBadge;
            this._badge.visible = nextBadge !== 'none';
            if (this._badge.visible)
                this._badge.queue_repaint();
        } else if (nextBadge === 'transcribing' || nextBadge === 'polishing') {
            this._badge.queue_repaint();
        }

        if (text === null) {
            if (st.kind === 'idle')
                this._lastKey = 'idle';
            this._hide();
            this._hideAt = 0;
            if (this._monitor)
                this._stopTimer();
            return;
        }

        if (key !== this._lastKey) {
            this._lastKey = key;
            this._show(text, subText);
            this._hideAt = pinned ? 0 : now + hideDuration;
            this._ensureTimer();
            return;
        }

        if (st.kind === 'recording' && (text !== this._lastText || subText !== this._lastSubText)) {
            this._setTexts(text, subText);
            this._place();       // 秒数或倒计时变化后重新居中
        }

        if (this._hideAt > 0 && now >= this._hideAt) {
            this._hide();
            this._hideAt = 0;
        }

        if (pinned || this._hideAt > 0)
            this._ensureTimer();
        else if (this._monitor)
            this._stopTimer();
    }
}
