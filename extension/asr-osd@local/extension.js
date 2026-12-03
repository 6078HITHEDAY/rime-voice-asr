import {advance, draw, WAVE_BARS} from './wave.js';
// asr-osd@local —— 语音输入浮层 + 总开关
//
// 输入：/dev/shm/asr-voice/state   单行 tab 分隔，由 asr-voice helper 写
//        recording<TAB>起始unix秒 / transcribing / done<TAB>字数<TAB>serial
//        error<TAB>原因<TAB>serial / idle
//       /dev/shm/asr-voice/level   最近 32 帧 dBFS（逗号分隔）
// 输出：/dev/shm/asr-voice/enabled "1"/"0"，Rime 的 lua 处理器据此决定 F9 是否生效
//
// 参数走 GSettings（org.gnome.shell.extensions.asr-osd），可在扩展管理器的齿轮里改，即时生效。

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

const POLL_MS = 120;
const BOTTOM_OFFSET = 110;      // 距屏幕底部的像素
const WAVE_W = 44;              // 6 根柱子占的宽度

const HIDE_AFTER = {done: 1.4, error: 3.0};   // 秒
const TRANSCRIBING_TIMEOUT = 25;              // 秒：helper 异常退出时防止"正在转换…"常驻

const BOX_STYLE =
    'background-color: rgba(13, 13, 13, 0.94);' +
    'border: 1px solid rgba(205, 155, 90, 0.45);' +
    'border-radius: 12px;' +
    'padding: 9px 20px;';

const LABEL_STYLE =
    'color: #cd9b5a;' +
    'font-size: 15px;' +
    'font-weight: 500;' +
    'margin-left: 10px;';

export default class AsrOsd extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._cfg = this._readCfg();

        this._label = new St.Label({
            text: '',
            style: LABEL_STYLE,
            y_align: Clutter.ActorAlign.CENTER,
        });

        // 波形（6 根对称柱）在文字左边
        this._wave = new St.DrawingArea({
            width: WAVE_W,
            height: this._cfg.height,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._wave.connect('repaint', () => this._drawWave());

        this._box = new St.BoxLayout({
            style: BOX_STYLE,
            reactive: false,
            visible: false,
            opacity: 0,
        });
        this._box.add_child(this._wave);
        this._box.add_child(this._label);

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
            this._wave = null;
        });

        Main.layoutManager.addTopChrome(this._box, {
            affectsStruts: false,
            trackFullscreen: false,
        });

        this._decoder = new TextDecoder();
        this._levels = [];
        this._barSmooth = new Array(WAVE_BARS).fill(0);
        this._lastKey = 'idle';
        this._lastText = '';
        this._hideAt = 0;
        this._hiding = false;
        this._placeIdleId = 0;
        this._timer = 0;
        this._monitor = null;
        this._monitorId = 0;
        this._transcribingKey = null;
        this._transcribingSince = 0;

        this._settingsId = this._settings.connect('changed', () => {
            this._cfg = this._readCfg();
            if (this._wave) {
                this._wave.set_size(WAVE_W, this._cfg.height);
                this._wave.queue_repaint();
            }
            this._writeEnabled();
            this._place();
        });

        this._writeEnabled();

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
        if (this._box) {
            Main.layoutManager.removeChrome(this._box);
            this._box.destroy();
            this._box = null;
        }
        this._label = null;
        this._wave = null;
        this._settings = null;
        this._decoder = null;
        this._levels = null;
        this._barSmooth = null;
        this._cfg = null;
        this._enabledValue = null;
        this._hiding = false;
        this._lastKey = null;
        this._lastText = '';
        this._hideAt = 0;
        this._transcribingKey = null;
        this._transcribingSince = 0;
    }

    _ensureTimer() {
        if (this._timer || !this._box)
            return;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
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

    // ---------------------------------------------------------------- 开关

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

    // ---------------------------------------------------------------- 配置

    _readCfg() {
        const s = this._settings;
        if (!s)
            return {height: 34, offset: 48, divisor: 34, gate: -50, attack: 0.6, release: 0.22};
        return {
            height: s.get_int('height'),
            offset: s.get_int('offset'),
            divisor: Math.max(12, s.get_int('divisor')),
            gate: s.get_int('gate'),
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
                return {kind: 'idle', extra: '', serial: ''};
            const text = this._decode(data).trim();
            if (!text)
                return {kind: 'idle', extra: '', serial: ''};
            const parts = text.split('\t');
            return {
                kind: parts[0],
                extra: parts.length > 1 ? parts[1] : '',
                serial: parts.length > 2 ? parts[2] : '',
            };
        } catch (e) {
            return {kind: 'idle', extra: '', serial: ''};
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
        } catch (e) {
            return [];
        }
    }

    // ---------------------------------------------------------------- 布局

    _place() {
        const mon = Main.layoutManager.primaryMonitor;
        if (!mon || !this._box)
            return;

        const [minW, natW] = this._box.get_preferred_width(-1);
        const width = Math.min(Math.max(natW, minW), mon.width - 80);
        const [, natH] = this._box.get_preferred_height(width);

        const x = mon.x + Math.round((mon.width - width) / 2);
        const y = mon.y + mon.height - natH - BOTTOM_OFFSET;
        this._box.set_position(x, y);
    }

    // ---------------------------------------------------------------- 波形

    _drawWave() {
        if (!this._wave)
            return;
        const cr = this._wave.get_context();
        const [w, h] = this._wave.get_surface_size();

        cr.save();
        cr.setOperator(Cairo.Operator.CLEAR);
        cr.paint();
        cr.restore();

        draw(cr, w, h, this._barSmooth);
    }

    // ---------------------------------------------------------------- 显示

    _schedulePlace() {
        if (this._placeIdleId)
            return;
        // 文字换行宽后 allocation 才更新，下一帧再摆一次确保水平居中
        this._placeIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._placeIdleId = 0;
            this._place();
            return GLib.SOURCE_REMOVE;
        });
    }

    _show(text) {
        if (!this._box)
            return;
        this._hiding = false;
        if (typeof this._box.remove_all_transitions === 'function')
            this._box.remove_all_transitions();
        this._lastText = text;
        this._label.set_text(text);
        this._box.show();
        this._place();
        this._schedulePlace();
        this._box.ease({
            opacity: 255,
            duration: 120,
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
            duration: 160,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._hiding && this._box) {
                    this._hiding = false;
                    this._box.hide();
                }
            },
        });
    }

    _tick() {
        if (!this._box)
            return;

        const st = this._readState();
        const now = GLib.get_monotonic_time() / 1000000;
        const cfg = this._cfg;

        if (st.kind !== 'transcribing') {
            this._transcribingKey = null;
            this._transcribingSince = 0;
        }

        // 只有录音中显示波形，其余状态收起
        if (st.kind === 'recording') {
            this._levels = this._readLevels();
            advance(this._levels, this._barSmooth, cfg);
            if (!this._wave.visible)
                this._wave.show();
            this._wave.queue_repaint();
        } else if (this._wave.visible) {
            this._wave.hide();
        }

        let text = null;
        let key = null;
        let pinned = false;     // true = 常显直到状态变化

        switch (st.kind) {
        case 'recording': {
            const start = parseFloat(st.extra);
            const elapsed = Number.isNaN(start)
                ? 0
                : Math.max(0, Math.floor(Date.now() / 1000 - start));
            if (elapsed > 130)
                break;          // 残留状态兜底：helper 被 kill 时别永远显示"录音中"
            text = `录音中  ${elapsed}s`;
            key = `recording:${st.serial || st.extra}`;
            pinned = true;
            break;
        }
        case 'transcribing': {
            const start = parseFloat(st.extra);
            const tKey = `transcribing:${st.serial || st.extra}`;
            if (this._transcribingKey !== tKey) {
                this._transcribingKey = tKey;
                this._transcribingSince = now;
            }
            if ((!Number.isNaN(start) && (Date.now() / 1000 - start) > TRANSCRIBING_TIMEOUT) ||
                (now - this._transcribingSince > TRANSCRIBING_TIMEOUT))
                break;          // 残留状态兜底：helper 异常退出时别永远显示"正在转换…"
            text = '正在转换…';
            key = tKey;
            pinned = true;
            break;
        }
        case 'done':
            text = `识别完成 ${st.extra} 字`;
            key = `done:${st.serial}`;
            break;
        case 'error':
            text = `识别失败：${st.extra}`;
            key = `error:${st.serial}`;
            break;
        default:
            break;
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
            this._show(text);
            this._hideAt = pinned ? 0 : now + HIDE_AFTER[st.kind];
            this._ensureTimer();
            return;
        }

        if (st.kind === 'recording' && text !== this._lastText) {
            this._lastText = text;
            this._label.set_text(text);
            this._place();       // 秒数变宽也不跑偏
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
