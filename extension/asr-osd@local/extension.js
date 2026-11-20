// asr-osd@local —— 语音输入浮层 + 总开关
//
// 输入：/dev/shm/asr-voice/state   单行 tab 分隔，由 asr-voice helper 写
//        recording<TAB>起始unix秒 / transcribing / done<TAB>字数<TAB>serial
//        error<TAB>原因<TAB>serial / idle
//       /dev/shm/asr-voice/level   最近 32 帧 dBFS（逗号分隔）
// 输出：/dev/shm/asr-voice/enabled "1"/"0"，Rime 的 lua 处理器据此决定 F9 是否生效
//
// 参数走 GSettings（org.gnome.shell.extensions.asr-osd），可在扩展管理器的齿轮里改，即时生效。

import Clutter from 'gi://Clutter';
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
const WAVE_BARS = 6;
const BAR_WIDTH = 3.5;
const BAR_GAP = 4.5;
const CLEAR_OP = 0;             // cairo CLEAR
const HIDE_AFTER = {done: 1.4, error: 3.0};   // 秒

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

        Main.layoutManager.addTopChrome(this._box, {
            affectsStruts: false,
            trackFullscreen: false,
        });

        this._levels = [];
        this._barSmooth = new Array(WAVE_BARS).fill(0);
        this._lastKey = 'idle';
        this._hideAt = 0;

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

        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_MS, () => {
            try {
                this._tick();
            } catch (e) {
                logError(e, 'asr-osd tick failed');
            }
            return GLib.SOURCE_CONTINUE;
        });
    }

    disable() {
        this._writeEnabled('0');

        if (this._timer) {
            GLib.source_remove(this._timer);
            this._timer = 0;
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
                    const {id, phase} = JSON.parse(new TextDecoder().decode(bytes));
                    if (phase !== 'claimed' && /^[a-f0-9]{32}$/.test(id))
                        GLib.spawn_async(null, [`${GLib.get_home_dir()}/.local/bin/asr-voice`, 'cancel', id], null, 0, null);
                }
            }
        } catch (e) {
            logError(e, 'asr-osd 写 enabled 失败');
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

    _readState() {
        try {
            const [ok, data] = GLib.file_get_contents(STATE_FILE);
            if (!ok)
                return {kind: 'idle', extra: '', serial: ''};
            const text = new TextDecoder().decode(data).trim();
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
            const text = new TextDecoder().decode(data).trim();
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

    _targetBars(cfg) {
        const vals = this._levels || [];
        const out = [];
        for (let i = 0; i < WAVE_BARS; i++) {
            const idx = vals.length - WAVE_BARS + i;    // 最右 = 最新一帧
            const db = idx >= 0 ? vals[idx] : -120;
            const gated = db < cfg.gate ? -120 : db;
            out.push(Math.min(1, Math.max(0, (gated + cfg.offset) / cfg.divisor)));
        }
        return out;
    }

    _drawWave() {
        if (!this._wave)
            return;
        const cr = this._wave.get_context();
        const [w, h] = this._wave.get_surface_size();

        cr.save();
        cr.setOperator(CLEAR_OP);
        cr.paint();
        cr.restore();

        const half = (h - 6) / 2;
        const totalW = WAVE_BARS * BAR_WIDTH + (WAVE_BARS - 1) * BAR_GAP;
        const x0 = (w - totalW) / 2 + BAR_WIDTH / 2;

        cr.setLineCap(1);     // ROUND
        cr.setLineJoin(1);
        cr.setLineWidth(BAR_WIDTH);
        cr.setSourceRGBA(205 / 255, 155 / 255, 90 / 255, 0.95);

        for (let i = 0; i < WAVE_BARS; i++) {
            const ratio = this._barSmooth[i] || 0;
            const hh = Math.max(BAR_WIDTH / 2, ratio * half);
            const x = x0 + i * (BAR_WIDTH + BAR_GAP);
            cr.moveTo(x, h / 2 - hh);
            cr.lineTo(x, h / 2 + hh);
            cr.stroke();
        }
    }

    // ---------------------------------------------------------------- 显示

    _show(text) {
        if (!this._box)
            return;
        this._label.set_text(text);
        this._box.show();
        this._place();
        // 文字换行宽后 allocation 才更新，下一帧再摆一次确保水平居中
        GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._place();
            return GLib.SOURCE_REMOVE;
        });
        this._box.ease({
            opacity: 255,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _hide() {
        if (!this._box || !this._box.visible)
            return;
        this._box.ease({
            opacity: 0,
            duration: 160,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onComplete: () => {
                if (this._box)
                    this._box.hide();
            },
        });
    }

    _tick() {
        if (!this._box)
            return;

        const st = this._readState();
        const now = GLib.get_monotonic_time() / 1000000;
        const cfg = this._cfg;

        // 只有录音中显示波形，其余状态收起
        if (st.kind === 'recording') {
            this._levels = this._readLevels();
            const targets = this._targetBars(cfg);
            for (let i = 0; i < WAVE_BARS; i++) {
                const cur = this._barSmooth[i];
                const t = targets[i];
                const a = t > cur ? cfg.attack : cfg.release;   // 起音快、落音慢
                this._barSmooth[i] = cur + (t - cur) * a;
            }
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
            key = `recording:${st.extra}`;
            pinned = true;
            break;
        }
        case 'transcribing':
            text = '正在转换…';
            key = 'transcribing';
            pinned = true;
            break;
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
            // 未知状态只隐藏，不动 _lastKey（否则残留的 done 会反复弹）
            this._hide();
            this._hideAt = 0;
            return;
        }

        if (key !== this._lastKey) {
            this._lastKey = key;
            this._show(text);
            this._hideAt = pinned ? 0 : now + HIDE_AFTER[st.kind];
            return;
        }

        if (st.kind === 'recording') {
            this._label.set_text(text);
            this._place();       // 秒数变宽也不跑偏
        }

        if (this._hideAt > 0 && now >= this._hideAt) {
            this._hide();
            this._hideAt = 0;
        }
    }
}
