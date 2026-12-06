import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {WAVE_PRESETS, resolveTheme} from '../theme.js';
import {advance, draw, drawStatusBadge, waveWidth} from '../wave.js';
import {makeSpinRow, readConfig} from './common.js';

const WAVE_KEYS = ['height', 'divisor', 'offset', 'gate', 'attack', 'release'];
const SAMPLE_LEVELS = [-68, -63, -58, -44, -38, -42, -35, -28, -21, -18, -25, -20, -32, -52, -64, -70];

export function buildAppearancePage(settings, window, tracker) {
    const page = new Adw.PreferencesPage({
        title: '外观与波形',
        icon_name: 'applications-graphics-symbolic',
    });

    const previewGroup = new Adw.PreferencesGroup({
        title: '浮层实时预览',
    });

    const micBtn = new Gtk.Button({label: '试麦', valign: Gtk.Align.CENTER, css_classes: ['suggested-action']});
    const resetBtn = new Gtk.Button({label: '恢复默认波形', valign: Gtk.Align.CENTER});
    const headerBox = new Gtk.Box({spacing: 8, valign: Gtk.Align.CENTER});
    headerBox.append(micBtn);
    headerBox.append(resetBtn);
    previewGroup.set_header_suffix(headerBox);

    let cssProvider = null;
    const display = window.get_display();
    if (display) {
        cssProvider = new Gtk.CssProvider();
        Gtk.StyleContext.add_provider_for_display(
            display, cssProvider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        );
        tracker.onClose(() => {
            if (cssProvider) {
                Gtk.StyleContext.remove_provider_for_display(display, cssProvider);
                cssProvider = null;
            }
        });
    }

    const stageBox = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 14,
        css_classes: ['asr-stage'],
    });

    const stateSwitcher = new Gtk.Box({
        spacing: 0,
        halign: Gtk.Align.CENTER,
        css_classes: ['linked'],
    });
    const previewStates = [
        {id: 'recording', label: '录音中'},
        {id: 'transcribing', label: '识别中'},
        {id: 'polishing', label: 'AI 纠错'},
        {id: 'done', label: '完成'},
        {id: 'error', label: '失败'},
    ];
    let previewKind = 'recording';
    const stateButtons = new Map();

    const pillBox = new Gtk.Box({
        spacing: 10,
        halign: Gtk.Align.CENTER,
        valign: Gtk.Align.CENTER,
        css_classes: ['asr-preview-pill'],
    });

    const barCount = () => Math.max(6, Math.min(12, settings.get_int('wave-bars') || 8));
    let bars = Array(barCount()).fill(0);

    const waveArea = new Gtk.DrawingArea({
        content_width: waveWidth(bars.length),
        content_height: settings.get_int('height') || 34,
        valign: Gtk.Align.CENTER,
    });
    const badgeArea = new Gtk.DrawingArea({
        content_width: 20,
        content_height: 20,
        valign: Gtk.Align.CENTER,
        visible: false,
    });
    const pillLabel = new Gtk.Label({
        label: '录音中  4s',
        css_classes: ['asr-pill-title'],
        valign: Gtk.Align.CENTER,
    });
    const pillSubLabel = new Gtk.Label({
        label: '',
        css_classes: ['asr-pill-sub'],
        valign: Gtk.Align.CENTER,
        visible: false,
    });
    pillBox.append(waveArea);
    pillBox.append(badgeArea);
    pillBox.append(pillLabel);
    pillBox.append(pillSubLabel);

    const statusLabel = new Gtk.Label({
        label: '',
        css_classes: ['asr-stage-status'],
        halign: Gtk.Align.CENTER,
        visible: false,
    });

    stageBox.append(stateSwitcher);
    stageBox.append(pillBox);
    stageBox.append(statusLabel);

    const previewRow = new Adw.PreferencesRow({activatable: false});
    previewRow.set_child(stageBox);
    previewGroup.add(previewRow);
    page.add(previewGroup);

    const styleManager = Adw.StyleManager.get_default();
    const isDarkSystem = () => styleManager.dark;

    function currentPalette() {
        const themeId = settings.get_string('osd-theme') || 'gold-dark';
        return resolveTheme(themeId, isDarkSystem());
    }

    function readWaveCfg() {
        return Object.fromEntries(WAVE_KEYS.map(k => [k, settings.get_value(k).deepUnpack()]));
    }

    let waveCfg = readWaveCfg();
    const settingsChangedId = settings.connect('changed', () => {
        waveCfg = readWaveCfg();
    });
    const styleManagerId = styleManager.connect('notify::dark', () => {
        applyPreviewTheme();
    });
    tracker.onClose(() => {
        settings.disconnect(settingsChangedId);
        styleManager.disconnect(styleManagerId);
    });

    function applyPreviewTheme() {
        const p = currentPalette();
        const darkBtnCss = p.id === 'system-light'
            ? ''
            : `
                .asr-stage .linked button:not(.suggested-action) {
                    background-color: rgba(255, 255, 255, 0.08);
                    color: rgba(255, 255, 255, 0.88);
                    border-color: rgba(255, 255, 255, 0.14);
                }
                .asr-stage .linked button:not(.suggested-action):hover {
                    background-color: rgba(255, 255, 255, 0.16);
                }
            `;
        if (cssProvider) {
            cssProvider.load_from_string(`
                .asr-stage {
                    background-color: ${p.stageBg};
                    border-radius: 12px;
                    padding: 18px 16px;
                }
                ${darkBtnCss}
                .asr-preview-pill {
                    background-color: ${p.bg};
                    border: 1px solid ${p.border};
                    border-radius: 999px;
                    box-shadow: ${p.shadow};
                    padding: 9px 18px;
                }
                .asr-pill-title {
                    color: ${p.text};
                    font-size: 14px;
                    font-weight: 600;
                }
                .asr-pill-sub {
                    color: ${p.subText};
                    font-size: 13px;
                }
                .asr-stage-status {
                    color: ${p.subText};
                    font-size: 12px;
                }
            `);
        }
        waveArea.visible = previewKind === 'recording';
        badgeArea.visible = previewKind !== 'recording';
        if (previewKind === 'recording') {
            pillLabel.label = '录音中  4s';
            pillSubLabel.label = '2s 后结束';
            pillSubLabel.visible = true;
        } else if (previewKind === 'transcribing') {
            pillLabel.label = '正在识别…';
            pillSubLabel.visible = false;
        } else if (previewKind === 'polishing') {
            pillLabel.label = 'AI 纠错中…';
            pillSubLabel.visible = false;
        } else if (previewKind === 'done') {
            pillLabel.label = '✦ 已上屏 12 字';
            pillSubLabel.visible = false;
        } else {
            pillLabel.label = '识别失败：网络超时';
            pillSubLabel.visible = false;
        }
        waveArea.queue_draw();
        badgeArea.queue_draw();
    }

    let animPhase = 0;
    let levels = [];
    let step = 0;
    let micProc = null;
    let micStream = null;
    let micCancellable = null;
    let tickCounter = 0;
    let previewTimerId = 0;

    function isPageVisible() {
        return window.visible_page === undefined || window.visible_page === page;
    }

    function shouldAnimate() {
        if (!isPageVisible())
            return false;
        if (micProc)
            return true;
        return previewKind === 'recording' || previewKind === 'transcribing' || previewKind === 'polishing';
    }

    function stepPreviewFrame() {
        animPhase += 0.17;
        if (!micProc && previewKind === 'recording' && tickCounter++ % 3 === 0) {
            levels.push(SAMPLE_LEVELS[step++ % SAMPLE_LEVELS.length]);
            levels = levels.slice(-16);
        }
        const targetCount = barCount();
        if (bars.length !== targetCount) {
            bars = Array(targetCount).fill(0);
            waveArea.content_width = waveWidth(targetCount);
        }
        if (previewKind === 'recording')
            advance(levels, bars, waveCfg, 0.033);
        const latestDb = levels.length ? levels[levels.length - 1] : -120;
        if (micProc && previewKind === 'recording') {
            statusLabel.label = `实时试麦 · ${latestDb.toFixed(1)} dBFS（${latestDb >= waveCfg.gate ? '超过噪声门' : '低于噪声门'}）`;
            statusLabel.visible = true;
        } else if (!micProc && statusLabel.visible && !statusLabel.label.includes('· 示例波形')) {
            statusLabel.visible = false;
        }
        if (previewKind === 'recording')
            waveArea.queue_draw();
        if (previewKind === 'transcribing' || previewKind === 'polishing')
            badgeArea.queue_draw();
        return GLib.SOURCE_CONTINUE;
    }

    function syncPreviewTimer() {
        const want = shouldAnimate();
        if (want && !previewTimerId) {
            previewTimerId = tracker.addTimeout(33, stepPreviewFrame);
        } else if (!want && previewTimerId) {
            tracker.removeSource(previewTimerId);
            previewTimerId = 0;
        }
    }

    const visiblePageId = window.connect('notify::visible-page', () => syncPreviewTimer());
    tracker.onClose(() => {
        window.disconnect(visiblePageId);
        previewTimerId = 0;
    });

    for (const item of previewStates) {
        const btn = new Gtk.Button({
            label: item.label,
            css_classes: item.id === previewKind ? ['suggested-action'] : [],
        });
        btn.connect('clicked', () => {
            previewKind = item.id;
            for (const [id, b] of stateButtons.entries())
                b.css_classes = id === previewKind ? ['suggested-action'] : [];
            applyPreviewTheme();
            syncPreviewTimer();
        });
        stateButtons.set(item.id, btn);
        stateSwitcher.append(btn);
    }

    waveArea.set_draw_func((_, cr, w, h) => {
        draw(cr, w, h, bars, currentPalette().waveRgb);
    });
    badgeArea.set_draw_func((_, cr, w, h) => {
        drawStatusBadge(cr, w, h, previewKind, animPhase, currentPalette());
    });

    function stopMic(message = '示例波形', updateUi = true) {
        const current = micProc;
        const stream = micStream;
        const cancellable = micCancellable;
        micProc = null;
        micStream = null;
        micCancellable = null;
        if (cancellable)
            cancellable.cancel();
        if (stream) {
            try { stream.close(null); } catch (_e) {}
        }
        if (current) {
            tracker.untrackProc(current);
            current.force_exit();
        }
        levels = [];
        bars.fill(0);
        if (updateUi) {
            micBtn.label = '试麦';
            micBtn.css_classes = ['suggested-action'];
            const hasErr = message && message !== '示例波形';
            statusLabel.label = hasErr ? message : '';
            statusLabel.visible = Boolean(hasErr);
            syncPreviewTimer();
        }
    }
    tracker.onClose(() => stopMic('示例波形', false));

    micBtn.connect('clicked', () => {
        if (micProc) {
            stopMic();
            return;
        }
        previewKind = 'recording';
        for (const [id, b] of stateButtons.entries())
            b.css_classes = id === 'recording' ? ['suggested-action'] : [];
        applyPreviewTheme();
        try {
            const cancellable = tracker.trackCancellable(new Gio.Cancellable());
            const target = readConfig('audio_target', '').trim();
            const argv = ['pw-cat', '--record', '--raw', '--rate', '16000', '--channels', '1', '--format', 's16'];
            if (target && target !== 'auto')
                argv.push('--target', target);
            argv.push('-');
            const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_PIPE);
            tracker.trackProc(proc);
            micProc = proc;
            const stream = new Gio.DataInputStream({base_stream: proc.get_stdout_pipe()});
            micStream = stream;
            micCancellable = cancellable;
            let sum = 0;
            let count = 0;
            let low = null;

            function readChunk() {
                stream.read_bytes_async(3200, GLib.PRIORITY_DEFAULT, cancellable, (src, res) => {
                    if (cancellable.is_cancelled() || proc !== micProc)
                        return;
                    try {
                        const bytes = src.read_bytes_finish(res).get_data();
                        if (!bytes?.length)
                            throw new Error('麦克风没有音频输入');
                        for (const byte of bytes) {
                            if (low === null) {
                                low = byte;
                                continue;
                            }
                            const value = ((byte << 24) >> 16) + low;
                            low = null;
                            sum += value * value;
                            if (++count === 1600) {
                                levels.push(sum > 0 ? 10 * Math.log10(sum / count / 32768 ** 2) : -120);
                                levels = levels.slice(-16);
                                sum = 0;
                                count = 0;
                            }
                        }
                        readChunk();
                    } catch (e) {
                        if (!cancellable.is_cancelled() && proc === micProc)
                            stopMic(e.message + ' · 示例波形');
                    }
                });
            }

            levels = [];
            micBtn.label = '停止试麦';
            micBtn.css_classes = ['destructive-action'];
            statusLabel.label = '实时试麦 · 读取中…';
            statusLabel.visible = true;
            syncPreviewTimer();
            readChunk();
        } catch (e) {
            stopMic(e.message + ' · 示例波形');
        }
    });

    // ---- 浮层外观组 ----
    const styleGroup = new Adw.PreferencesGroup({title: '浮层外观'});
    const themeIds = ['gold-dark', 'obsidian', 'system'];
    const themeRow = new Adw.ComboRow({
        title: '浮层主题',
        model: Gtk.StringList.new(['暗金胶囊', '极简深黑', '跟随系统明暗']),
        selected: Math.max(0, themeIds.indexOf(settings.get_string('osd-theme') || 'gold-dark')),
    });
    themeRow.connect('notify::selected', () => {
        settings.set_string('osd-theme', themeIds[themeRow.selected] || 'gold-dark');
        applyPreviewTheme();
    });
    styleGroup.add(themeRow);

    const posIds = ['bottom', 'top'];
    const posRow = new Adw.ComboRow({
        title: '显示位置',
        model: Gtk.StringList.new(['屏幕中下方', '屏幕中上方']),
        selected: Math.max(0, posIds.indexOf(settings.get_string('osd-position') || 'bottom')),
    });
    posRow.connect('notify::selected', () => {
        settings.set_string('osd-position', posIds[posRow.selected] || 'bottom');
    });
    styleGroup.add(posRow);

    const offsetRow = makeSpinRow('距边缘距离（px）', '', 32, 260, 8);
    settings.bind('osd-offset', offsetRow, 'value', Gio.SettingsBindFlags.DEFAULT);
    styleGroup.add(offsetRow);
    page.add(styleGroup);

    // ---- 波形调校组 ----
    const waveGroup = new Adw.PreferencesGroup({title: '波形调校'});
    const presetRow = new Adw.ActionRow({
        title: '快捷预设',
    });
    const presetBox = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
    for (const [id, label] of [['soft', '柔和'], ['balanced', '均衡'], ['sensitive', '灵敏']]) {
        const b = new Gtk.Button({label});
        b.connect('clicked', () => {
            const preset = WAVE_PRESETS[id];
            for (const [k, v] of Object.entries(preset)) {
                if (Number.isInteger(v))
                    settings.set_int(k, v);
                else
                    settings.set_double(k, v);
            }
            window.add_toast(new Adw.Toast({title: `已应用「${label}」波形预设`}));
        });
        presetBox.append(b);
    }
    presetRow.add_suffix(presetBox);
    waveGroup.add(presetRow);

    const advRow = new Adw.ExpanderRow({
        title: '高级波形参数',
        expanded: false,
    });
    const bindSpin = (key, title, subtitle, lower, upper, stepSize) => {
        const row = makeSpinRow(title, subtitle, lower, upper, stepSize);
        settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
        if (key === 'height') {
            row.connect('notify::value', () => {
                waveArea.content_height = settings.get_int('height');
            });
        }
        advRow.add_row(row);
    };
    bindSpin('wave-bars', '波形柱数量', '', 6, 12, 1);
    bindSpin('height', '高度（px）', '', 16, 60, 2);
    bindSpin('divisor', '灵敏度', '越小越敏感', 12, 80, 2);
    bindSpin('offset', '映射下限', 'dBFS', 20, 90, 2);
    bindSpin('gate', '噪声门', 'dBFS', -90, -10, 1);
    bindSpin('attack', '起音平滑', '越大越快', 0.05, 1.0, 0.05);
    bindSpin('release', '落音平滑', '越小越慢', 0.05, 1.0, 0.05);
    waveGroup.add(advRow);
    page.add(waveGroup);

    resetBtn.connect('clicked', () => {
        for (const k of [...WAVE_KEYS, 'wave-bars'])
            settings.reset(k);
        waveArea.content_height = settings.get_int('height');
        window.add_toast(new Adw.Toast({title: '已恢复默认波形参数'}));
    });

    applyPreviewTheme();
    syncPreviewTimer();
    return page;
}
