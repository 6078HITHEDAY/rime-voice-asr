import {
    HOTKEY_OPTIONS,
    WAVE_PRESETS,
    parseAliases,
    resolveTheme,
} from './theme.js';
import {advance, draw, drawStatusBadge, waveWidth} from './wave.js';
// asr-osd@local 的偏好设置（Libadwaita 多页签界面）
// 严格遵守 GNOME 扩展规范：模块顶层不实例化 GI 对象，关闭窗口时释放全部定时器与子进程。

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Secret from 'gi://Secret';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const SECRET_ATTRS = {service: 'deepseek-asr', account: 'api-key'};
const SECRET_LABEL = 'DeepSeek ASR API Key';
const RUNDIR = '/dev/shm/asr-voice';

function getConfigDir() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), 'deepseek-asr']);
}

function getHelperPath() {
    return GLib.build_filenamev([GLib.get_home_dir(), '.local/bin/asr-voice']);
}

function readConfig(name, fallback) {
    const path = GLib.build_filenamev([getConfigDir(), name]);
    if (!GLib.file_test(path, GLib.FileTest.EXISTS))
        return fallback;
    try {
        return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
    } catch (_e) {
        return fallback;
    }
}

function writeConfig(name, contents) {
    const dir = getConfigDir();
    GLib.mkdir_with_parents(dir, 0o700);
    GLib.file_set_contents(GLib.build_filenamev([dir, name]), String(contents));
}

function writeRuntime(name, contents) {
    try {
        GLib.mkdir_with_parents(RUNDIR, 0o700);
        GLib.file_set_contents(GLib.build_filenamev([RUNDIR, name]), String(contents));
    } catch (_e) {
        // 运行时目录不可写时忽略，配置目录仍会生效
    }
}

function hasFallbackFileKey() {
    const path = GLib.build_filenamev([getConfigDir(), 'config']);
    if (!GLib.file_test(path, GLib.FileTest.EXISTS))
        return false;
    try {
        const text = new TextDecoder().decode(GLib.file_get_contents(path)[1]);
        for (const raw of text.split(/\r?\n/)) {
            const line = raw.trim();
            if (!line || line.startsWith('#') || !line.includes('='))
                continue;
            const idx = line.indexOf('=');
            const k = line.slice(0, idx).trim();
            const v = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
            if ((k === 'DEEPSEEK_API_KEY' || k === 'api_key') && v && v !== '***')
                return true;
        }
    } catch (_e) {
        return false;
    }
    return false;
}

function copyText(window, text, message = '已复制到剪贴板') {
    const cb = window.get_display?.()?.get_clipboard?.();
    if (cb && typeof cb.set === 'function') {
        cb.set(String(text || ''));
        window.add_toast(new Adw.Toast({title: message}));
    }
}

function createTracker(window) {
    const sources = new Set();
    const procs = new Set();
    const cancellables = new Set();
    const closeHandlers = [];
    let closed = false;

    window.connect('close-request', () => {
        closed = true;
        for (const fn of closeHandlers) {
            try { fn(); } catch (_e) {}
        }
        for (const c of cancellables) {
            try { c.cancel(); } catch (_e) {}
        }
        cancellables.clear();
        for (const p of procs) {
            try { p.force_exit(); } catch (_e) {}
        }
        procs.clear();
        for (const id of sources) {
            try { GLib.Source.remove(id); } catch (_e) {}
        }
        sources.clear();
        window._settings = null;
        return false;
    });

    return {
        isClosed: () => closed,
        onClose(fn) { closeHandlers.push(fn); },
        trackCancellable(c) { cancellables.add(c); return c; },
        addTimeout(ms, cb) {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                const keep = cb();
                if (!keep)
                    sources.delete(id);
                return keep;
            });
            sources.add(id);
            return id;
        },
        removeSource(id) {
            if (id) {
                sources.delete(id);
                GLib.Source.remove(id);
            }
        },
        trackProc(p) { procs.add(p); return p; },
        untrackProc(p) { procs.delete(p); },
    };
}

function runHelper(args, stdinText, tracker, cancellable, onDone) {
    const helper = getHelperPath();
    if (!GLib.file_test(helper, GLib.FileTest.IS_EXECUTABLE)) {
        onDone(new Error('找不到可执行文件 ' + helper), null);
        return null;
    }
    const flags = (stdinText !== null ? Gio.SubprocessFlags.STDIN_PIPE : 0) |
        Gio.SubprocessFlags.STDOUT_PIPE |
        (Gio.SubprocessFlags.STDERR_PIPE ?? 0);
    const proc = Gio.Subprocess.new([helper, ...args], flags);
    tracker.trackProc(proc);
    proc.communicate_utf8_async(stdinText, cancellable, (p, res) => {
        tracker.untrackProc(p);
        if (cancellable.is_cancelled() || tracker.isClosed())
            return;
        try {
            const [, stdout, stderr] = p.communicate_utf8_finish(res);
            onDone(null, {ok: p.get_successful(), stdout: stdout || '', stderr: stderr || ''});
        } catch (e) {
            if (!cancellable.is_cancelled())
                onDone(e, null);
        }
    });
    return proc;
}

function isCancelledError(cancellable, e) {
    return cancellable.is_cancelled() ||
        (typeof e?.matches === 'function' && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));
}

function makeSpinRow(title, subtitle, lower, upper, step) {
    const props = {
        title,
        digits: step < 1 ? 2 : 0,
        adjustment: new Gtk.Adjustment({
            lower,
            upper,
            step_increment: step,
            page_increment: step * 5,
        }),
    };
    if (subtitle)
        props.subtitle = subtitle;
    return new Adw.SpinRow(props);
}

// ---------------------------------------------------------------- 页签 1：通用

function addApiKeyGroup(page, window, tracker) {
    const secretSchema = new Secret.Schema(
        'org.freedesktop.Secret.Generic',
        Secret.SchemaFlags.DONT_MATCH_NAME,
        {
            service: Secret.SchemaAttributeType.STRING,
            account: Secret.SchemaAttributeType.STRING,
        }
    );
    const group = new Adw.PreferencesGroup({
        title: 'DeepSeek API Key',
        description: '读取中…',
    });

    const actions = new Gtk.Box({spacing: 8, valign: Gtk.Align.CENTER});
    const saveBtn = new Gtk.Button({label: '保存', sensitive: false, css_classes: ['suggested-action']});
    const clearBtn = new Gtk.Button({label: '清除', sensitive: false, css_classes: ['destructive-action']});
    const testBtn = new Gtk.Button({label: '测试连接', sensitive: true});
    actions.append(saveBtn);
    actions.append(clearBtn);
    actions.append(testBtn);
    group.set_header_suffix(actions);

    const entry = new Adw.PasswordEntryRow({title: 'API Key'});
    group.add(entry);
    page.add(group);

    const cancellable = tracker.trackCancellable(new Gio.Cancellable());
    let hasSavedKey = false;
    let busy = false;

    const emptyDescription = () => (hasFallbackFileKey()
        ? '当前使用本地配置文件'
        : '未设置');
    const savedDescription = '已保存在系统密钥环';

    function setBusy(state) {
        busy = state;
        saveBtn.sensitive = !state;
        clearBtn.sensitive = !state && hasSavedKey;
        testBtn.sensitive = !state;
    }

    function saveKey() {
        if (busy)
            return;
        const value = entry.text.trim();
        if (!value || value === '***') {
            window.add_toast(new Adw.Toast({title: '请填写有效的 DeepSeek API Key'}));
            return;
        }
        setBusy(true);
        Secret.password_store(
            secretSchema, SECRET_ATTRS, Secret.COLLECTION_DEFAULT, SECRET_LABEL,
            value, cancellable, (_src, res) => {
                try {
                    Secret.password_store_finish(res);
                    if (cancellable.is_cancelled())
                        return;
                    entry.text = value;
                    hasSavedKey = true;
                    group.description = savedDescription;
                    window.add_toast(new Adw.Toast({title: 'API Key 已加密保存到系统密钥环'}));
                } catch (e) {
                    if (isCancelledError(cancellable, e))
                        return;
                    window.add_toast(new Adw.Toast({title: '保存失败：' + e.message}));
                } finally {
                    if (!cancellable.is_cancelled())
                        setBusy(false);
                }
            }
        );
    }

    function clearKey() {
        if (busy || !hasSavedKey)
            return;
        setBusy(true);
        Secret.password_clear(secretSchema, SECRET_ATTRS, cancellable, (_src, res) => {
            try {
                Secret.password_clear_finish(res);
                if (cancellable.is_cancelled())
                    return;
                entry.text = '';
                hasSavedKey = false;
                group.description = emptyDescription();
                window.add_toast(new Adw.Toast({title: '已从系统密钥环清除 API Key'}));
            } catch (e) {
                if (isCancelledError(cancellable, e))
                    return;
                window.add_toast(new Adw.Toast({title: '清除失败：' + e.message}));
            } finally {
                if (!cancellable.is_cancelled())
                    setBusy(false);
            }
        });
    }

    function testConnection() {
        if (busy)
            return;
        setBusy(true);
        testBtn.label = '测试中…';
        runHelper(['check', '--api', '--json'], null, tracker, cancellable, (err, res) => {
            testBtn.label = '测试连接';
            setBusy(false);
            if (err) {
                window.add_toast(new Adw.Toast({title: err.message}));
                return;
            }
            try {
                const info = JSON.parse(res.stdout);
                const api = info.api_test || {};
                if (api.ok) {
                    window.add_toast(new Adw.Toast({
                        title: `连接正常（${api.model}，${api.latency_ms} ms）`,
                    }));
                } else {
                    window.add_toast(new Adw.Toast({
                        title: '连接失败：' + (api.error || '未知错误'),
                    }));
                }
            } catch (_e) {
                window.add_toast(new Adw.Toast({title: '测试返回格式异常'}));
            }
        });
    }

    saveBtn.connect('clicked', saveKey);
    clearBtn.connect('clicked', clearKey);
    testBtn.connect('clicked', testConnection);
    entry.connect('entry-activated', saveKey);

    setBusy(true);
    Secret.password_lookup(secretSchema, SECRET_ATTRS, cancellable, (_src, res) => {
        try {
            const secret = Secret.password_lookup_finish(res);
            if (cancellable.is_cancelled())
                return;
            if (secret && secret.trim()) {
                entry.text = secret.trim();
                hasSavedKey = true;
                group.description = savedDescription;
            } else {
                hasSavedKey = false;
                group.description = emptyDescription();
            }
        } catch (e) {
            if (isCancelledError(cancellable, e))
                return;
            hasSavedKey = false;
            group.description = '无法访问系统密钥环：' + e.message;
        } finally {
            if (!cancellable.is_cancelled())
                setBusy(false);
        }
    });
}

function buildGeneralPage(settings, window, tracker) {
    const page = new Adw.PreferencesPage({
        title: '通用',
        icon_name: 'preferences-system-symbolic',
    });
    const cancellable = tracker.trackCancellable(new Gio.Cancellable());

    const mainGroup = new Adw.PreferencesGroup({
        title: '语音输入',
    });

    const currentKey = settings.get_string?.('hotkey') || readConfig('hotkey', 'F9').trim() || 'F9';
    const voiceRow = new Adw.SwitchRow({
        title: '启用语音输入',
    });
    settings.bind('voice-enabled', voiceRow, 'active', Gio.SettingsBindFlags.DEFAULT);
    mainGroup.add(voiceRow);

    const hotkeyRow = new Adw.ComboRow({
        title: '触发快捷键',
        model: Gtk.StringList.new(HOTKEY_OPTIONS),
        selected: Math.max(0, HOTKEY_OPTIONS.indexOf(currentKey)),
    });
    hotkeyRow.connect('notify::selected', () => {
        const chosen = HOTKEY_OPTIONS[hotkeyRow.selected] || 'F9';
        settings.set_string?.('hotkey', chosen);
        try {
            writeConfig('hotkey', chosen);
            writeRuntime('hotkey', chosen);
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });
    mainGroup.add(hotkeyRow);

    const savedMic = readConfig('audio_target', '').trim();
    let micValues = [savedMic && savedMic !== 'auto' ? savedMic : ''];
    let populatingMic = false;
    const micRow = new Adw.ComboRow({
        title: '录音麦克风',
        subtitle: '默认跟随系统输入设备',
        model: Gtk.StringList.new([
            micValues[0] ? `已保存（${micValues[0]}）` : '跟随系统默认',
        ]),
        selected: 0,
    });
    const refreshMicBtn = new Gtk.Button({
        icon_name: 'view-refresh-symbolic',
        valign: Gtk.Align.CENTER,
        tooltip_text: '刷新麦克风列表',
    });
    micRow.add_suffix?.(refreshMicBtn);
    micRow.connect('notify::selected', () => {
        if (populatingMic)
            return;
        const chosen = micValues[micRow.selected] ?? '';
        try {
            writeConfig('audio_target', chosen);
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });

    function loadMicDevices(notifyUser = false) {
        refreshMicBtn.sensitive = false;
        runHelper(['devices', '--json'], null, tracker, cancellable, (err, res) => {
            refreshMicBtn.sensitive = true;
            if (err || !res?.ok) {
                if (notifyUser)
                    window.add_toast(new Adw.Toast({title: '读取麦克风列表失败：' + (err?.message || '未知错误')}));
                return;
            }
            try {
                const info = JSON.parse(res.stdout);
                const sources = Array.isArray(info.sources) ? info.sources : [];
                const rawSaved = info.selected || readConfig('audio_target', '').trim();
                const saved = rawSaved === 'auto' ? '' : rawSaved;
                const def = sources.find(s => s.is_default || s.name === info.default_source);
                const labels = [def ? `跟随系统默认（${def.nick || def.description}）` : '跟随系统默认'];
                const values = [''];
                for (const src of sources) {
                    labels.push(src.description || src.nick || src.name);
                    values.push(src.name);
                }
                if (saved && !values.includes(saved)) {
                    labels.push(`已断开（${saved}）`);
                    values.push(saved);
                }
                populatingMic = true;
                try {
                    micValues = values;
                    micRow.model = Gtk.StringList.new(labels);
                    micRow.selected = Math.max(0, values.indexOf(saved));
                } finally {
                    populatingMic = false;
                }
                if (notifyUser)
                    window.add_toast(new Adw.Toast({title: `已检测到 ${sources.length} 个音频输入设备`}));
            } catch (_e) {
                if (notifyUser)
                    window.add_toast(new Adw.Toast({title: '麦克风列表解析失败'}));
            }
        });
    }

    refreshMicBtn.connect('clicked', () => loadMicDevices(true));
    mainGroup.add(micRow);
    loadMicDevices(false);

    const ending = new Adw.ComboRow({
        title: '录音结束方式',
        model: Gtk.StringList.new(['静音自动结束', '松开快捷键结束']),
        selected: readConfig('ending', '').trim() === 'release' ? 1 : 0,
    });
    const silenceVal = parseFloat(readConfig('silence_seconds', '3.0').trim());
    const silenceRow = new Adw.SpinRow({
        title: '静音收尾等待（秒）',
        digits: 1,
        sensitive: ending.selected === 0,
        adjustment: new Gtk.Adjustment({
            lower: 1.0,
            upper: 8.0,
            step_increment: 0.5,
            page_increment: 1.0,
            value: Number.isFinite(silenceVal) ? Math.max(1.0, Math.min(8.0, silenceVal)) : 3.0,
        }),
    });
    silenceRow.connect('notify::value', () => {
        try {
            writeConfig('silence_seconds', silenceRow.value.toFixed(1));
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });
    ending.connect('notify::selected', () => {
        silenceRow.sensitive = ending.selected === 0;
        try {
            writeConfig('ending', ending.selected ? 'release' : 'silence');
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });
    mainGroup.add(ending);
    mainGroup.add(silenceRow);
    page.add(mainGroup);

    addApiKeyGroup(page, window, tracker);
    return page;
}

// ---------------------------------------------------------------- 页签 2：外观与波形

function buildAppearancePage(settings, window, tracker) {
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

    // 预览舞台样式（通过 Gtk.CssProvider 动态刷新，关闭窗口时清理）
    let cssProvider = null;
    const display = window.get_display?.();
    if (display && typeof Gtk.CssProvider === 'function') {
        cssProvider = new Gtk.CssProvider();
        Gtk.StyleContext?.add_provider_for_display?.(
            display, cssProvider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION
        );
        tracker.onClose(() => {
            if (cssProvider && Gtk.StyleContext?.remove_provider_for_display)
                Gtk.StyleContext.remove_provider_for_display(display, cssProvider);
            cssProvider = null;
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
    if (typeof previewRow.set_child === 'function')
        previewRow.set_child(stageBox);
    else
        previewRow.add(stageBox);
    previewGroup.add(previewRow);
    page.add(previewGroup);

    const isDarkSystem = () => {
        try {
            return Adw.StyleManager.get_default().dark;
        } catch (_e) {
            return true;
        }
    };

    function currentPalette() {
        const themeId = settings.get_string?.('osd-theme') || 'gold-dark';
        return resolveTheme(themeId, isDarkSystem());
    }

    function applyPreviewTheme() {
        const p = currentPalette();
        if (cssProvider && typeof cssProvider.load_from_string === 'function') {
            cssProvider.load_from_string(`
                .asr-stage {
                    background-color: ${p.stageBg};
                    border-radius: 12px;
                    padding: 18px 16px;
                }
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
        });
        stateButtons.set(item.id, btn);
        stateSwitcher.append(btn);
    }

    let animPhase = 0;
    let levels = [];
    let step = 0;
    let micProc = null;
    let micStream = null;
    let micCancellable = null;

    waveArea.set_draw_func((_, cr, w, h) => {
        draw(cr, w, h, bars, currentPalette().waveRgb);
    });
    badgeArea.set_draw_func?.((_, cr, w, h) => {
        drawStatusBadge(cr, w, h, previewKind, animPhase, currentPalette());
    });

    function stopMic(message = '示例波形', updateUi = true) {
        const current = micProc;
        const stream = micStream;
        const cancellable = micCancellable;
        micProc = null;
        micStream = null;
        micCancellable = null;
        if (cancellable) cancellable.cancel();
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
            readChunk();
        } catch (e) {
            stopMic(e.message + ' · 示例波形');
        }
    });

    const sampleLevels = [-68, -63, -58, -44, -38, -42, -35, -28, -21, -18, -25, -20, -32, -52, -64, -70];
    const waveKeys = ['height', 'divisor', 'offset', 'gate', 'attack', 'release'];
    let tickCounter = 0;
    tracker.addTimeout(33, () => {
        animPhase += 0.17;
        if (!micProc && tickCounter++ % 3 === 0) {
            levels.push(sampleLevels[step++ % sampleLevels.length]);
            levels = levels.slice(-16);
        }
        const targetCount = barCount();
        if (bars.length !== targetCount) {
            bars = Array(targetCount).fill(0);
            waveArea.content_width = waveWidth(targetCount);
        }
        const cfg = Object.fromEntries(waveKeys.map(k => [k, settings.get_value(k).deepUnpack()]));
        advance(levels, bars, cfg, 0.033);
        const latestDb = levels.length ? levels[levels.length - 1] : -120;
        if (micProc && previewKind === 'recording') {
            statusLabel.label = `实时试麦 · ${latestDb.toFixed(1)} dBFS（${latestDb >= cfg.gate ? '超过噪声门' : '低于噪声门'}）`;
            statusLabel.visible = true;
        } else if (!micProc && statusLabel.visible && !statusLabel.label.includes('· 示例波形')) {
            statusLabel.visible = false;
        }
        waveArea.queue_draw();
        if (previewKind === 'transcribing' || previewKind === 'polishing')
            badgeArea.queue_draw();
        return GLib.SOURCE_CONTINUE;
    });

    // ---- 浮层外观组 ----
    const styleGroup = new Adw.PreferencesGroup({title: '浮层外观'});
    const themeIds = ['gold-dark', 'obsidian', 'system'];
    const themeRow = new Adw.ComboRow({
        title: '浮层主题',
        model: Gtk.StringList.new(['暗金胶囊', '极简深黑', '跟随系统明暗']),
        selected: Math.max(0, themeIds.indexOf(settings.get_string?.('osd-theme') || 'gold-dark')),
    });
    themeRow.connect('notify::selected', () => {
        settings.set_string?.('osd-theme', themeIds[themeRow.selected] || 'gold-dark');
        applyPreviewTheme();
    });
    styleGroup.add(themeRow);

    const posIds = ['bottom', 'top'];
    const posRow = new Adw.ComboRow({
        title: '显示位置',
        model: Gtk.StringList.new(['屏幕中下方', '屏幕中上方']),
        selected: Math.max(0, posIds.indexOf(settings.get_string?.('osd-position') || 'bottom')),
    });
    posRow.connect('notify::selected', () => {
        settings.set_string?.('osd-position', posIds[posRow.selected] || 'bottom');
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
                if (typeof settings.set_int === 'function' && Number.isInteger(v))
                    settings.set_int(k, v);
                else if (typeof settings.set_double === 'function')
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
        for (const k of [...waveKeys, 'wave-bars'])
            settings.reset(k);
        waveArea.content_height = settings.get_int('height');
        window.add_toast(new Adw.Toast({title: '已恢复默认波形参数'}));
    });

    applyPreviewTheme();
    return page;
}

// ---------------------------------------------------------------- 页签 3：文本与词库

function buildTextPage(_settings, window, tracker) {
    const page = new Adw.PreferencesPage({
        title: '文本与词库',
        icon_name: 'insert-text-symbolic',
    });
    const cancellable = tracker.trackCancellable(new Gio.Cancellable());

    // ---- AI 自动纠错组 ----
    const aiGroup = new Adw.PreferencesGroup({
        title: 'AI 自动纠错（DeepSeek Flash）',
    });
    const aiModes = ['off', 'light', 'polish'];
    const curAi = readConfig('ai_polish', 'light').trim();
    const aiRow = new Adw.ComboRow({
        title: '纠错模式',
        model: Gtk.StringList.new(['关闭', '轻度纠错（推荐）', '流畅润色']),
        selected: Math.max(0, aiModes.indexOf(aiModes.includes(curAi) ? curAi : 'light')),
    });
    aiRow.connect('notify::selected', () => {
        const chosen = aiModes[aiRow.selected] || 'light';
        try {
            writeConfig('ai_polish', chosen);
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });
    aiGroup.add(aiRow);

    const hintRow = new Adw.EntryRow({
        title: '风格补充提示（可选）',
        text: readConfig('ai_style_hint', '').trim(),
        show_apply_button: true,
    });
    const saveHint = () => {
        try {
            writeConfig('ai_style_hint', hintRow.text.replace(/[\r\n]+/g, ' ').trim());
            window.add_toast(new Adw.Toast({title: 'AI 风格提示已保存'}));
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    };
    hintRow.connect('apply', saveHint);
    hintRow.connect('entry-activated', saveHint);
    aiGroup.add(hintRow);
    page.add(aiGroup);

    // ---- 标点模式组 ----
    const puncGroup = new Adw.PreferencesGroup({title: '标点处理'});
    const modes = ['full', 'comma', 'none'];
    const modeRow = new Adw.ComboRow({
        title: '标点模式',
        model: Gtk.StringList.new(['完整标点', '仅保留逗号', '无标点']),
        selected: Math.max(0, modes.indexOf(readConfig('punctuation', 'full').trim())),
    });
    puncGroup.add(modeRow);
    page.add(puncGroup);

    // ---- 万象与外部专名词库组 ----
    const dictGroup = new Adw.PreferencesGroup({
        title: '万象与外部专名词库',
    });
    const syncBtn = new Gtk.Button({label: '同步万象词库', valign: Gtk.Align.CENTER});
    const importBtn = new Gtk.Button({label: '导入词典', valign: Gtk.Align.CENTER});
    const clearDictBtn = new Gtk.Button({label: '清空', valign: Gtk.Align.CENTER, css_classes: ['destructive-action']});
    const dictActions = new Gtk.Box({spacing: 8, valign: Gtk.Align.CENTER});
    dictActions.append(syncBtn);
    dictActions.append(importBtn);
    dictActions.append(clearDictBtn);
    dictGroup.set_header_suffix(dictActions);

    const mirrorRow = new Adw.EntryRow({
        title: '下载加速前缀（可选，如 https://ghproxy.net/）',
        text: readConfig('wanxiang_mirror', '').trim(),
        show_apply_button: true,
    });
    const saveMirror = () => {
        try {
            writeConfig('wanxiang_mirror', mirrorRow.text.trim());
            window.add_toast(new Adw.Toast({title: '下载镜像配置已保存'}));
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    };
    mirrorRow.connect('apply', saveMirror);
    mirrorRow.connect('entry-activated', saveMirror);
    dictGroup.add(mirrorRow);

    const dictSummaryRow = new Adw.ActionRow({
        title: '词库索引状态',
        subtitle: '正在读取…',
    });
    dictGroup.add(dictSummaryRow);
    const sourceRows = [];

    function renderDictStatus(info) {
        for (const r of sourceRows)
            dictGroup.remove(r);
        sourceRows.length = 0;

        if (!info || !info.installed) {
            dictSummaryRow.subtitle = '尚未安装外部专名词库（仅使用个人自定义词库 + AI 纠错）';
            clearDictBtn.sensitive = false;
            return;
        }
        clearDictBtn.sensitive = true;
        dictSummaryRow.subtitle = `单字拼音 ${info.char_count} 个 · 已启用专词 ${info.enabled_terms} / ${info.total_terms} 条`;
        for (const src of info.sources || []) {
            const row = new Adw.SwitchRow({
                title: src.label || src.name,
                subtitle: `${Number(src.count || 0).toLocaleString()} 条`,
                active: Boolean(src.enabled),
            });
            row.connect('notify::active', () => {
                runHelper(
                    ['dict', 'toggle', src.name, row.active ? '1' : '0'],
                    null, tracker, cancellable,
                    (err, res) => {
                        if (err || !res?.ok) {
                            window.add_toast(new Adw.Toast({title: '切换词典失败'}));
                            return;
                        }
                        try {
                            const updated = JSON.parse(res.stdout);
                            dictSummaryRow.subtitle = `单字拼音 ${updated.char_count} 个 · 已启用专词 ${updated.enabled_terms} / ${updated.total_terms} 条`;
                        } catch (_e) {}
                    }
                );
            });
            sourceRows.push(row);
            dictGroup.add(row);
        }
    }

    function refreshDictStatus() {
        runHelper(['dict', 'status'], null, tracker, cancellable, (err, res) => {
            if (err || !res?.ok) {
                dictSummaryRow.subtitle = '尚未初始化（保存并安装 helper 后可用）';
                return;
            }
            try {
                renderDictStatus(JSON.parse(res.stdout));
            } catch (_e) {
                dictSummaryRow.subtitle = '词库状态解析失败';
            }
        });
    }

    syncBtn.connect('clicked', () => {
        syncBtn.sensitive = false;
        syncBtn.label = '同步中…';
        try { writeConfig('wanxiang_mirror', mirrorRow.text.trim()); } catch (_e) {}
        runHelper(['dict', 'sync', mirrorRow.text.trim()], null, tracker, cancellable, (err, res) => {
            syncBtn.sensitive = true;
            syncBtn.label = '同步万象词库';
            if (err || !res?.ok) {
                let msg = err?.message || res?.stdout || '同步失败';
                try { msg = JSON.parse(res.stdout).error || msg; } catch (_e) {}
                window.add_toast(new Adw.Toast({title: '同步失败：' + msg}));
                return;
            }
            try {
                renderDictStatus(JSON.parse(res.stdout));
                window.add_toast(new Adw.Toast({title: '万象词库同步并建立拼音索引完成'}));
            } catch (_e) {}
        });
    });

    importBtn.connect('clicked', () => {
        if (typeof Gtk.FileDialog !== 'function') {
            window.add_toast(new Adw.Toast({title: '当前环境不支持文件选择器，请用 CLI：asr-voice dict import <文件>'}));
            return;
        }
        const dlg = new Gtk.FileDialog({title: '选择 Rime .dict.yaml 或 .txt 词典'});
        dlg.open(window, cancellable, (d, res) => {
            try {
                const file = d.open_finish(res);
                const path = file?.get_path?.();
                if (!path)
                    return;
                importBtn.sensitive = false;
                runHelper(['dict', 'import', path], null, tracker, cancellable, (err, out) => {
                    importBtn.sensitive = true;
                    if (err || !out?.ok) {
                        let msg = err?.message || out?.stdout || '导入失败';
                        try { msg = JSON.parse(out.stdout).error || msg; } catch (_e) {}
                        window.add_toast(new Adw.Toast({title: '导入失败：' + msg}));
                        return;
                    }
                    renderDictStatus(JSON.parse(out.stdout));
                    window.add_toast(new Adw.Toast({title: '词典导入并重建索引成功'}));
                });
            } catch (_e) {}
        });
    });

    clearDictBtn.connect('clicked', () => {
        runHelper(['dict', 'clear'], null, tracker, cancellable, (_err, res) => {
            if (res?.ok) {
                renderDictStatus(JSON.parse(res.stdout));
                window.add_toast(new Adw.Toast({title: '已清空外部专名词库'}));
            }
        });
    });

    page.add(dictGroup);

    // ---- 自定义词库组 ----
    const vocab = new Adw.PreferencesGroup({
        title: '自定义词库',
    });
    page.add(vocab);

    const rows = [];
    let dirty = false;
    let vocabLoadFailed = false;
    const addBtn = new Gtk.Button({label: '新增', valign: Gtk.Align.CENTER});
    const saveBtn = new Gtk.Button({label: '保存', valign: Gtk.Align.CENTER});
    const vocabActions = new Gtk.Box({spacing: 8, valign: Gtk.Align.CENTER});
    vocabActions.append(addBtn);
    vocabActions.append(saveBtn);
    vocab.set_header_suffix(vocabActions);

    function setDirty(state) {
        dirty = state;
        saveBtn.css_classes = state ? ['suggested-action'] : [];
        saveBtn.sensitive = !vocabLoadFailed || state;
        if (state)
            vocab.description = '有未保存的修改';
        else if (!vocabLoadFailed)
            vocab.description = '';
    }

    const sample = new Adw.EntryRow({title: '词库试写'});
    const aiPreviewBtn = new Gtk.Button({label: 'AI 试写', valign: Gtk.Align.CENTER});
    sample.add_suffix?.(aiPreviewBtn);
    const previewResult = new Adw.ActionRow({
        title: '试写预览',
        subtitle: '',
        visible: false,
    });

    let previewProc = null;
    let pending = 0;
    let revision = 0;
    function stopPreviewProc() {
        const current = previewProc;
        previewProc = null;
        if (current) {
            tracker.untrackProc(current);
            current.force_exit();
        }
    }
    tracker.onClose(() => {
        if (pending) {
            tracker.removeSource(pending);
            pending = 0;
        }
        stopPreviewProc();
    });

    function collectAliasesMap() {
        const aliases = Object.create(null);
        for (const {name, variants} of rows) {
            const term = name.text.trim();
            if (!term)
                throw new Error('请填写标准写法');
            for (const key of [term, ...parseAliases(variants.text)]) {
                if (aliases[key] && aliases[key] !== term)
                    throw new Error('词条冲突：' + key);
                aliases[key] = term;
            }
        }
        return aliases;
    }

    function preview() {
        const version = ++revision;
        if (pending) {
            tracker.removeSource(pending);
            pending = 0;
        }
        stopPreviewProc();
        if (!sample.text) {
            previewResult.visible = false;
            previewResult.subtitle = '';
            return;
        }
        previewResult.visible = true;
        pending = tracker.addTimeout(180, () => {
            pending = 0;
            if (cancellable.is_cancelled())
                return GLib.SOURCE_REMOVE;
            try {
                const aliases = collectAliasesMap();
                const helper = getHelperPath();
                if (!GLib.file_test(helper, GLib.FileTest.IS_EXECUTABLE))
                    throw new Error('找不到可执行文件 ' + helper);
                const proc = Gio.Subprocess.new(
                    [helper, 'preview-text'],
                    Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE
                );
                tracker.trackProc(proc);
                previewProc = proc;
                proc.communicate_utf8_async(
                    JSON.stringify({text: sample.text, mode: modes[modeRow.selected], aliases}),
                    cancellable,
                    (p, res) => {
                        tracker.untrackProc(p);
                        if (previewProc === p)
                            previewProc = null;
                        if (cancellable.is_cancelled() || version !== revision)
                            return;
                        try {
                            const [, output] = p.communicate_utf8_finish(res);
                            previewResult.subtitle = p.get_successful()
                                ? ('本地规则：' + output.trimEnd())
                                : '试写失败';
                        } catch (e) {
                            if (!cancellable.is_cancelled())
                                previewResult.subtitle = e.message;
                        }
                    }
                );
            } catch (e) {
                previewResult.subtitle = e.message;
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    aiPreviewBtn.connect('clicked', () => {
        if (!sample.text.trim()) {
            window.add_toast(new Adw.Toast({title: '请先在“词库试写”中输入测试文本'}));
            return;
        }
        try {
            const aliases = collectAliasesMap();
            aiPreviewBtn.sensitive = false;
            aiPreviewBtn.label = '纠错中…';
            previewResult.visible = true;
            runHelper(
                ['preview-polish'],
                JSON.stringify({
                    text: sample.text,
                    mode: modes[modeRow.selected],
                    aliases,
                    ai_mode: aiModes[aiRow.selected],
                    style_hint: hintRow.text.trim(),
                }),
                tracker, cancellable,
                (err, res) => {
                    aiPreviewBtn.sensitive = true;
                    aiPreviewBtn.label = 'AI 试写';
                    if (err || !res?.ok) {
                        previewResult.subtitle = 'AI 试写失败：' + (err?.message || '未知错误');
                        return;
                    }
                    try {
                        const out = JSON.parse(res.stdout);
                        const recalled = (out.recalled_terms || []).length
                            ? ` · 召回专词：${out.recalled_terms.join('、')}`
                            : '';
                        if (out.used_ai) {
                            previewResult.subtitle = `AI 纠错（${out.latency_ms} ms）：${out.polished}${recalled}`;
                        } else {
                            previewResult.subtitle = `本地规则：${out.raw_cleaned}${out.error ? '（AI 跳过：' + out.error + '）' : ''}${recalled}`;
                        }
                    } catch (_e) {
                        previewResult.subtitle = '试写解析失败';
                    }
                }
            );
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });

    sample.connect('notify::text', preview);
    modeRow.connect('notify::selected', () => {
        const chosen = modes[modeRow.selected];
        try {
            writeConfig('punctuation', chosen);
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
        preview();
    });

    vocab.add(sample);
    vocab.add(previewResult);

    // 词条搜索过滤
    let searchQuery = '';
    if (typeof Gtk.SearchEntry === 'function') {
        const searchEntry = new Gtk.SearchEntry({
            placeholder_text: '搜索自定义词条…',
            hexpand: true,
        });
        const searchRow = new Adw.PreferencesRow({activatable: false});
        if (typeof searchRow.set_child === 'function')
            searchRow.set_child(searchEntry);
        else
            searchRow.add(searchEntry);
        searchEntry.connect('search-changed', () => {
            searchQuery = searchEntry.text.trim().toLowerCase();
            for (const entry of rows) {
                const hay = (entry.name.text + ' ' + entry.variants.text).toLowerCase();
                entry.row.visible = !searchQuery || hay.includes(searchQuery);
            }
        });
        vocab.add(searchRow);
    }

    function addEntry(term = '', aliases = [], markDirty = false) {
        const row = new Adw.ExpanderRow({title: term || '新词条', expanded: !term});
        const name = new Adw.EntryRow({title: '标准写法', text: term});
        const variants = new Adw.EntryRow({
            title: '误识别写法（可选，支持 | ｜ , ，分隔）',
            text: aliases.join('｜'),
        });
        row.add_row(name);
        row.add_row(variants);
        const remove = new Gtk.Button({
            icon_name: 'user-trash-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: '删除词条',
        });
        row.add_suffix(remove);
        const entry = {row, name, variants};
        rows.push(entry);

        remove.connect('clicked', () => {
            rows.splice(rows.indexOf(entry), 1);
            vocab.remove(row);
            setDirty(true);
            preview();
        });
        name.connect('notify::text', () => {
            row.title = name.text || '新词条';
            setDirty(true);
            preview();
        });
        variants.connect('notify::text', () => {
            setDirty(true);
            preview();
        });
        vocab.add(row);
        if (markDirty)
            setDirty(true);
        preview();
    }

    try {
        const data = JSON.parse(readConfig('vocabulary.json', '[]'));
        if (!Array.isArray(data) || !data.every(e => typeof e?.term === 'string'
            && e.term.trim() && Array.isArray(e.aliases) && e.aliases.every(s => typeof s === 'string' && s.trim())))
            throw new Error('词库格式错误');
        for (const entry of data)
            addEntry(entry.term, entry.aliases, false);
        setDirty(false);
    } catch (e) {
        vocabLoadFailed = true;
        saveBtn.sensitive = false;
        vocab.description = `词库读取失败（修正 ${getConfigDir()}/vocabulary.json 或新增词条后保存可恢复）：${e.message}`;
    }

    addBtn.connect('clicked', () => addEntry('', [], true));
    saveBtn.connect('clicked', () => {
        try {
            const owners = new Map();
            const entries = rows.map(({name, variants}) => {
                const term = name.text.trim();
                if (!term)
                    throw new Error('请填写标准写法');
                const aliases = parseAliases(variants.text);
                for (const key of [term, ...aliases]) {
                    if (owners.has(key) && owners.get(key) !== term)
                        throw new Error('词条冲突：' + key);
                    owners.set(key, term);
                }
                variants.text = aliases.join('｜');
                return {term, aliases};
            });
            writeConfig('vocabulary.json', JSON.stringify(entries, null, 2));
            vocabLoadFailed = false;
            setDirty(false);
            window.add_toast(new Adw.Toast({title: '词库已保存'}));
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });

    refreshDictStatus();
    return page;
}

// ---------------------------------------------------------------- 页签 4：记录与诊断

function buildHistoryDiagPage(_settings, window, tracker) {
    const page = new Adw.PreferencesPage({
        title: '记录与诊断',
        icon_name: 'utilities-system-monitor-symbolic',
    });
    const cancellable = tracker.trackCancellable(new Gio.Cancellable());

    // ---- 最近识别记录 ----
    const histGroup = new Adw.PreferencesGroup({
        title: '最近识别记录',
    });
    const refreshHistBtn = new Gtk.Button({label: '刷新', valign: Gtk.Align.CENTER});
    const clearHistBtn = new Gtk.Button({label: '清空', valign: Gtk.Align.CENTER, css_classes: ['destructive-action']});
    const histActions = new Gtk.Box({spacing: 8, valign: Gtk.Align.CENTER});
    histActions.append(refreshHistBtn);
    histActions.append(clearHistBtn);
    histGroup.set_header_suffix(histActions);

    const histSwitch = new Adw.SwitchRow({
        title: '记录本次会话识别结果',
        active: readConfig('history_enabled', '1').trim() !== '0',
    });
    histSwitch.connect('notify::active', () => {
        try {
            writeConfig('history_enabled', histSwitch.active ? '1' : '0');
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });
    histGroup.add(histSwitch);

    const histListBox = new Gtk.ListBox({
        selection_mode: Gtk.SelectionMode.NONE,
        css_classes: ['boxed-list'],
        margin_top: 12,
    });
    histGroup.add(histListBox);

    const histRows = [];
    function renderHistory(items) {
        for (const r of histRows)
            histListBox.remove(r);
        histRows.length = 0;

        if (!items.length) {
            const emptyRow = new Adw.ActionRow({
                title: '暂无识别记录',
            });
            histRows.push(emptyRow);
            histListBox.append(emptyRow);
            return;
        }
        for (const item of items) {
            const parts = [item.time || '', `${item.chars || 0} 字`];
            if (item.duration_ms)
                parts.push(`${(item.duration_ms / 1000).toFixed(1)}s 音频`);
            if (item.polished && item.raw_text)
                parts.push(`原文：${item.raw_text}`);
            const row = new Adw.ActionRow({
                title: item.text || '',
                subtitle: parts.filter(Boolean).join(' · '),
            });
            const copyBtn = new Gtk.Button({
                icon_name: 'edit-copy-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: '复制结果',
            });
            copyBtn.connect('clicked', () => copyText(window, item.text));
            row.add_suffix(copyBtn);
            histRows.push(row);
            histListBox.append(row);
        }
    }

    function loadHistory() {
        runHelper(['history'], null, tracker, cancellable, (_err, res) => {
            if (!res?.ok) {
                renderHistory([]);
                return;
            }
            try {
                renderHistory(JSON.parse(res.stdout));
            } catch (_e) {
                renderHistory([]);
            }
        });
    }

    refreshHistBtn.connect('clicked', loadHistory);
    clearHistBtn.connect('clicked', () => {
        runHelper(['history', '--clear'], null, tracker, cancellable, (_err, res) => {
            if (res?.ok) {
                renderHistory([]);
                window.add_toast(new Adw.Toast({title: '已清空本次会话识别记录'}));
            }
        });
    });
    page.add(histGroup);

    // ---- 用量统计与环境自检 ----
    const diagGroup = new Adw.PreferencesGroup({
        title: '用量统计与环境自检',
    });
    const runCheckBtn = new Gtk.Button({label: '运行环境检查', valign: Gtk.Align.CENTER, css_classes: ['suggested-action']});
    diagGroup.set_header_suffix(runCheckBtn);

    const statsRow = new Adw.ActionRow({
        title: '识别用量统计',
        subtitle: '正在读取…',
    });
    diagGroup.add(statsRow);

    const diagListBox = new Gtk.ListBox({
        selection_mode: Gtk.SelectionMode.NONE,
        css_classes: ['boxed-list'],
        margin_top: 12,
        visible: false,
    });
    diagGroup.add(diagListBox);

    const checkRows = [];
    function renderCheck(report) {
        for (const r of checkRows)
            diagListBox.remove(r);
        checkRows.length = 0;

        const keyLabels = {
            keyring: '系统密钥环（GNOME Keyring）',
            config: '本地配置文件',
            env: '环境变量 DEEPSEEK_API_KEY',
            none: '未配置',
        };
        const items = [
            ['录音组件（PipeWire pw-cat）', report.pw_cat ? '正常' : '未找到 pw-cat（请安装 pipewire-utils）'],
            ['API Key 来源', keyLabels[report.key_source] || '未知'],
            ['密钥环工具（secret-tool）', report.secret_tool ? '可用' : '未找到 secret-tool（请安装 libsecret）'],
            ['Rime Lua 处理器与补丁', report.rime_lua_installed
                ? `已安装（已打补丁方案：${(report.rime_patched_schemas || []).join(', ') || '无'}）`
                : '未安装，请运行 install.sh'],
            ['IBus Rime 进程', report.rime_running ? '运行中' : '未检测到活跃 ibus-engine-rime 进程'],
            ['个人词库与万象索引', `${report.vocabulary_count || 0} 条个人词 · 外部专词 ${(report.lexicon?.enabled_terms) || 0} 条`],
        ];
        for (const [title, subtitle] of items) {
            const row = new Adw.ActionRow({title, subtitle});
            checkRows.push(row);
            diagListBox.append(row);
        }
        diagListBox.visible = checkRows.length > 0;
    }

    function loadStatsAndCheck() {
        runHelper(['stats'], null, tracker, cancellable, (_err, res) => {
            if (res?.ok) {
                try {
                    const s = JSON.parse(res.stdout);
                    const todayMin = (s.today_ms / 60000).toFixed(1);
                    const totalMin = (s.total_ms / 60000).toFixed(1);
                    statsRow.subtitle = `今日 ${s.today_count} 次（${todayMin} 分钟）· 累计 ${s.total_count} 次（${totalMin} 分钟，约 ¥${s.estimated_cost_rmb}）`;
                } catch (_e) {
                    statsRow.subtitle = '统计读取失败';
                }
            } else {
                statsRow.subtitle = '暂无统计数据';
            }
        });
        runHelper(['check', '--json'], null, tracker, cancellable, (_err, res) => {
            if (res?.ok) {
                try {
                    renderCheck(JSON.parse(res.stdout));
                } catch (_e) {}
            }
        });
    }

    runCheckBtn.connect('clicked', () => {
        runCheckBtn.sensitive = false;
        runCheckBtn.label = '检查中…';
        runHelper(['check', '--json'], null, tracker, cancellable, (_err, res) => {
            runCheckBtn.sensitive = true;
            runCheckBtn.label = '运行环境检查';
            if (res?.ok) {
                try {
                    renderCheck(JSON.parse(res.stdout));
                    window.add_toast(new Adw.Toast({title: '环境自检完成'}));
                } catch (_e) {}
            }
        });
    });

    page.add(diagGroup);
    loadHistory();
    loadStatsAndCheck();
    return page;
}

export default class AsrOsdPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window._settings = settings;   // 防止被 GC

        window.set_default_size?.(680, 740);
        if ('search_enabled' in window)
            window.search_enabled = true;

        const tracker = createTracker(window);

        window.add(buildGeneralPage(settings, window, tracker));
        window.add(buildAppearancePage(settings, window, tracker));
        window.add(buildTextPage(settings, window, tracker));
        window.add(buildHistoryDiagPage(settings, window, tracker));
    }
}
