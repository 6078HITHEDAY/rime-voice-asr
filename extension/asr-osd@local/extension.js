import {HOTKEY_OPTIONS, resolveTheme} from './theme.js';
import {advance, draw, drawStatusBadge, waveWidth} from './wave.js';
// asr-osd@local —— 语音输入胶囊浮层 + 快捷键总开关
//
// 输入：/dev/shm/asr-voice/state   单行 tab 分隔，由 asr-voice helper 写
//        recording<TAB>起始unix秒<TAB>sid[<TAB>静音倒计时秒]
//        transcribing<TAB>时间戳<TAB>sid
//        polishing<TAB>时间戳<TAB>sid
//        done<TAB>字数<TAB>serial[<TAB>摘要[<TAB>1/0]]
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
        this._pendingKey = null;
        this._pendingSince = 0;
        this._enabledValue = null;
        this._hotkeyValue = null;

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
            this._place();
        });

        this._writeEnabled();
        this._writeHotkey();

        try {
            const dir = Gio.File.new_for_path(RUNDIR);
            this._monitor = dir.monitor_directory(Gio.FileMonitorFlags.NONE, null);
            this._monitorId = this._monitor.connect('changed', (_mon, file, otherFile) => {
                const name = file?.get_basename();
                const other = otherFile?.get_basename();
                if (name === 'state' || other === 'state') {
                    try {
                        this._tick();
                    } catch (e) {
                        console.error(e, 'asr-osd monitor tick failed');
                    }
                }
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
        this._writeEnabled('0');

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
        this._levels = null;
        this._barSmooth = null;
        this._cfg = null;
        this._palette = null;
        this._enabledValue = null;
        this._hotkeyValue = null;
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

    _writeEnabled(value) {
        const v = (value === undefined || value === null)
            ? (this._settings && this._settings.get_boolean('voice-enabled') ? '1' : '0')
            : String(value);
        if (v === this._enabledValue)
            return;

        try {
            GLib.mkdir_with_parents(RUNDIR, 0o700);
            GLib.file_set_contents(ENABLED_FILE, v);
            this._enabledValue = v;
            if (v === '0' && GLib.file_test(`${RUNDIR}/session.json`, GLib.FileTest.EXISTS)) {
                const [ok, bytes] = GLib.file_get_contents(`${RUNDIR}/session.json`);
                if (ok) {
                    const {id, phase} = JSON.parse(this._decode(bytes));
                    const helper = `${GLib.get_home_dir()}/.local/bin/asr-voice`;
                    if (phase !== 'claimed' && /^[a-f0-9]{32}$/.test(id) &&
                        GLib.file_test(helper, GLib.FileTest.IS_EXECUTABLE))
                        GLib.spawn_async(null, [helper, 'cancel', id], null, 0, null);
                }
            }
        } catch (e) {
            console.error(e, 'asr-osd 写 enabled 失败');
        }
    }

    _writeHotkey() {
        const raw = this._cfg?.hotkey || 'F9';
        const hotkey = HOTKEY_OPTIONS.includes(raw) ? raw : 'F9';
        if (hotkey === this._hotkeyValue)
            return;
        try {
            GLib.mkdir_with_parents(RUNDIR, 0o700);
            GLib.file_set_contents(HOTKEY_FILE, hotkey);
            this._hotkeyValue = hotkey;
        } catch (e) {
            console.error(e, 'asr-osd 写 hotkey 失败');
        }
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
            };
        }
        const getStr = (k, def) => (typeof s.get_string === 'function' ? s.get_string(k) : def);
        const getInt = (k, def) => {
            const val = s.get_int(k);
            return val === undefined ? def : val;
        };
        return {
            hotkey: getStr('hotkey', 'F9') || 'F9',
            osdTheme: getStr('osd-theme', 'gold-dark') || 'gold-dark',
            osdPosition: getStr('osd-position', 'bottom') || 'bottom',
            osdOffset: Math.max(24, Math.min(300, getInt('osd-offset', 96))),
            waveBars: Math.max(6, Math.min(12, getInt('wave-bars', 8))),
            height: getInt('height', 34),
            offset: getInt('offset', 48),
            divisor: Math.max(12, getInt('divisor', 34)),
            gate: getInt('gate', -50),
            attack: s.get_double('attack'),
            release: s.get_double('release'),
        };
    }

    // ---------------------------------------------------------------- 读取

    _decode(bytes) {
        if (!this._decoder)
            this._decoder = new TextDecoder();
        return this._decoder.decode(bytes);
    }

    _readState() {
        try {
            const [ok, data] = GLib.file_get_contents(STATE_FILE);
            if (!ok)
                return {kind: 'idle', extra: '', serial: '', detail: '', flag: ''};
            const text = this._decode(data).trim();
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
        } catch (_e) {
            return {kind: 'idle', extra: '', serial: '', detail: '', flag: ''};
        }
    }

    _readLevels() {
        try {
            const [ok, data] = GLib.file_get_contents(LEVEL_FILE);
            if (!ok)
                return [];
            const text = this._decode(data).trim();
            if (!text)
                return [];
            return text.split(',')
                .map(v => parseFloat(v))
                .filter(v => !Number.isNaN(v));
        } catch (_e) {
            return [];
        }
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
        if (typeof this._box.remove_all_transitions === 'function')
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
        if (typeof this._box.remove_all_transitions === 'function')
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

        const st = this._readState();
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
            this._levels = this._readLevels();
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
