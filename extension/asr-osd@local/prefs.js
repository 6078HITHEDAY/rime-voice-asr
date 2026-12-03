import {advance, draw, WAVE_BARS} from './wave.js';
// asr-osd@local 的偏好设置（GNOME 扩展管理器 → 齿轮图标打开）
// 所有参数即时生效，不需要注销重登

import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import Secret from 'gi://Secret';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const SECRET_ATTRS = {service: 'deepseek-asr', account: 'api-key'};
const SECRET_LABEL = 'DeepSeek ASR API Key';

function getConfigDir() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), 'deepseek-asr']);
}

function hasFallbackFileKey() {
    const paths = [
        GLib.build_filenamev([getConfigDir(), 'config']),
        GLib.build_filenamev([GLib.get_home_dir(), '.hermes', '.env']),
    ];
    for (const path of paths) {
        if (!GLib.file_test(path, GLib.FileTest.EXISTS))
            continue;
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
            continue;
        }
    }
    return false;
}

function addApiKeySettings(page, window) {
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
        description: '正在读取系统密钥环…',
    });
    const actions = new Gtk.Box({spacing: 8});
    const saveBtn = new Gtk.Button({label: '保存', sensitive: false});
    const clearBtn = new Gtk.Button({label: '清除', sensitive: false});
    actions.append(saveBtn);
    actions.append(clearBtn);
    group.set_header_suffix(actions);

    const entry = new Adw.PasswordEntryRow({title: 'API Key'});
    group.add(entry);
    page.add(group);

    const cancellable = new Gio.Cancellable();
    let hasSavedKey = false;
    let busy = false;

    const emptyDescription = () => (hasFallbackFileKey()
        ? '密钥环未保存（当前回退使用本地配置文件；在此保存后将优先使用加密密钥环）。'
        : '未设置。填写后将通过系统密钥环（GNOME Keyring）加密保存，不落明文。');
    const savedDescription = '已通过系统密钥环（GNOME Keyring）加密保存，优先级高于本地配置文件。';
    const isCancelled = e => cancellable.is_cancelled() ||
        (typeof e?.matches === 'function' && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED));

    function setBusy(state) {
        busy = state;
        saveBtn.sensitive = !state;
        clearBtn.sensitive = !state && hasSavedKey;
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
                    if (isCancelled(e))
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
                if (isCancelled(e))
                    return;
                window.add_toast(new Adw.Toast({title: '清除失败：' + e.message}));
            } finally {
                if (!cancellable.is_cancelled())
                    setBusy(false);
            }
        });
    }

    saveBtn.connect('clicked', saveKey);
    clearBtn.connect('clicked', clearKey);
    entry.connect('entry-activated', saveKey);
    window.connect('close-request', () => {
        cancellable.cancel();
        return false;
    });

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
            if (isCancelled(e))
                return;
            hasSavedKey = false;
            group.description = '无法访问系统密钥环：' + e.message;
        } finally {
            if (!cancellable.is_cancelled())
                setBusy(false);
        }
    });
}

function readConfig(name, fallback) {
    const path = GLib.build_filenamev([getConfigDir(), name]);
    if (!GLib.file_test(path, GLib.FileTest.EXISTS))
        return fallback;
    return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
}

function writeConfig(name, contents) {
    const dir = getConfigDir();
    GLib.mkdir_with_parents(dir, 0o700);
    GLib.file_set_contents(GLib.build_filenamev([dir, name]), contents);
}

function addTextSettings(page, window) {
    const group = new Adw.PreferencesGroup({title: '识别文本'});
    const modes = ['full', 'comma', 'none'];
    const mode = new Adw.ComboRow({
        title: '标点模式',
        model: Gtk.StringList.new(['完整标点', '仅保留逗号', '无标点']),
        selected: Math.max(0, modes.indexOf(readConfig('punctuation', 'full').trim())),
    });
    mode.connect('notify::selected', () => {
        try {
            writeConfig('punctuation', modes[mode.selected]);
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });
    group.add(mode);
    page.add(group);

    const vocab = new Adw.PreferencesGroup({
        title: '自定义词库',
        description: '填入标准写法和常被听错的写法。保存后从下一次录音开始生效。',
    });
    page.add(vocab);
    const rows = [];
    const sample = new Adw.EntryRow({title: '词库试写'});
    const result = new Gtk.Label({wrap: true, selectable: true});
    const previewCancellable = new Gio.Cancellable();
    let previewProc = null;
    let pending = 0;
    let revision = 0;
    function stopPreviewProc() {
        const current = previewProc;
        previewProc = null;
        if (current)
            current.force_exit();
    }
    window.connect('close-request', () => {
        if (pending) {
            GLib.Source.remove(pending);
            pending = 0;
        }
        previewCancellable.cancel();
        stopPreviewProc();
        return false;
    });
    function preview() {
        const version = ++revision;
        if (pending) {
            GLib.Source.remove(pending);
            pending = 0;
        }
        stopPreviewProc();
        result.label = '';
        if (!sample.text) return;
        pending = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 180, () => {
            pending = 0;
            if (previewCancellable.is_cancelled())
                return GLib.SOURCE_REMOVE;
            try {
                const aliases = Object.create(null);
                for (const {name, variants} of rows) {
                    const term = name.text.trim();
                    if (!term) throw new Error('请填写标准写法');
                    for (const key of [term, ...variants.text.split('｜').map(x => x.trim()).filter(Boolean)]) {
                        if (aliases[key] && aliases[key] !== term) throw new Error('词条冲突：' + key);
                        aliases[key] = term;
                    }
                }
                const helper = GLib.build_filenamev([GLib.get_home_dir(), '.local/bin/asr-voice']);
                if (!GLib.file_test(helper, GLib.FileTest.IS_EXECUTABLE))
                    throw new Error('找不到可执行文件 ' + helper);
                const proc = Gio.Subprocess.new([helper, 'preview-text'],
                    Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
                previewProc = proc;
                proc.communicate_utf8_async(
                    JSON.stringify({text: sample.text, mode: modes[mode.selected], aliases}),
                    previewCancellable,
                    (p, res) => {
                        if (previewProc === p)
                            previewProc = null;
                        if (previewCancellable.is_cancelled() || version !== revision)
                            return;
                        try {
                            const [, output] = p.communicate_utf8_finish(res);
                            result.label = p.get_successful() ? output.trimEnd() : '试写失败';
                        } catch (e) {
                            if (!previewCancellable.is_cancelled())
                                result.label = e.message;
                        }
                    }
                );
            } catch (e) { result.label = e.message; }
            return GLib.SOURCE_REMOVE;
        });
    }
    sample.connect('notify::text', preview);
    mode.connect('notify::selected', preview);
    vocab.add(sample);
    vocab.add(result);
    function addEntry(term = '', aliases = []) {
        const row = new Adw.ExpanderRow({title: term || '新词条', expanded: !term});
        const name = new Adw.EntryRow({title: '标准写法', text: term});
        const variants = new Adw.EntryRow({title: '误识别写法（多个用 ｜ 分隔）', text: aliases.join('｜')});
        row.add_row(name);
        row.add_row(variants);
        const remove = new Gtk.Button({icon_name: 'user-trash-symbolic', valign: Gtk.Align.CENTER,
            tooltip_text: '删除词条'});
        row.add_suffix(remove);
        const entry = {name, variants};
        rows.push(entry);
        remove.connect('clicked', () => {
            rows.splice(rows.indexOf(entry), 1);
            vocab.remove(row);
            preview();
        });
        name.connect('notify::text', () => { row.title = name.text || '新词条'; });
        name.connect('notify::text', preview);
        variants.connect('notify::text', preview);
        vocab.add(row);
        preview();
    }
    try {
        const data = JSON.parse(readConfig('vocabulary.json', '[]'));
        if (!Array.isArray(data) || !data.every(e => typeof e?.term === 'string'
            && e.term.trim() && Array.isArray(e.aliases) && e.aliases.every(s => typeof s === 'string' && s.trim())))
            throw new Error('词库格式错误');
        for (const entry of data)
            addEntry(entry.term, entry.aliases);
    } catch (e) {
        vocab.description = '词库读取失败，请检查 ' + getConfigDir() + '/vocabulary.json：' + e.message;
        return;
    }
    const actions = new Gtk.Box({spacing: 8});
    const add = new Gtk.Button({label: '新增'});
    const save = new Gtk.Button({label: '保存'});
    actions.append(add);
    actions.append(save);
    vocab.set_header_suffix(actions);
    add.connect('clicked', () => addEntry());
    save.connect('clicked', () => {
        try {
            const owners = new Map();
            const entries = rows.map(({name, variants}) => {
                const term = name.text.trim();
                if (!term)
                    throw new Error('请填写标准写法');
                const aliases = variants.text.split('｜').map(s => s.trim()).filter(Boolean);
                for (const key of [term, ...aliases]) {
                    if (owners.has(key) && owners.get(key) !== term)
                        throw new Error('词条冲突：' + key);
                    owners.set(key, term);
                }
                return {term, aliases};
            });
            writeConfig('vocabulary.json', JSON.stringify(entries, null, 2));
            window.add_toast(new Adw.Toast({title: '词库已保存'}));
        } catch (e) {
            window.add_toast(new Adw.Toast({title: String(e.message)}));
        }
    });
}

export default class AsrOsdPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage();

        // ---- 总开关 ----
        const mainGroup = new Adw.PreferencesGroup({
            title: '语音输入',
            description: '停用本扩展或在下面关闭，按 F9 都不会再录音，F9 会透传给当前应用。',
        });
        const voiceRow = new Adw.SwitchRow({
            title: 'F9 语音输入',
            subtitle: '按住 F9 说话，松开上屏',
        });
        settings.bind('voice-enabled', voiceRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        mainGroup.add(voiceRow);
        const ending = new Adw.ComboRow({title: '录音结束方式',
            model: Gtk.StringList.new(['静音 3 秒结束', '松开 F9 结束']),
            selected: readConfig('ending', '').trim() === 'release' ? 1 : 0});
        ending.connect('notify::selected', () => {
            try {
                writeConfig('ending', ending.selected ? 'release' : 'silence');
            } catch (e) {
                window.add_toast(new Adw.Toast({title: String(e.message)}));
            }
        });
        mainGroup.add(ending);
        page.add(mainGroup);
        addApiKeySettings(page, window);
        addTextSettings(page, window);

        // ---- 波形 ----
        const waveGroup = new Adw.PreferencesGroup({
            title: '波形',
            description: '改完立刻见效。柱子高度以中心线上下对称。',
        });

        const area = new Gtk.DrawingArea({content_height: 68});
        const mic = new Gtk.Button({label: '试麦'});
        const reset = new Gtk.Button({label: '恢复默认波形'});
        const controls = new Gtk.Box({spacing: 8});
        controls.append(mic);
        controls.append(reset);
        const status = new Gtk.Label({label: '示例波形'});
        waveGroup.add(area);
        waveGroup.add(status);
        waveGroup.add(controls);
        const keys = ['height', 'divisor', 'offset', 'gate', 'attack', 'release'];
        reset.connect('clicked', () => keys.forEach(key => settings.reset(key)));
        const bars = Array(WAVE_BARS).fill(0);
        let levels = [], step = 0, process = null, micStream = null, micCancellable = null;
        area.set_draw_func((_, cr, w, h) => {
            const height = settings.get_int('height');
            cr.translate(0, (h - height) / 2);
            draw(cr, w, height, bars);
        });
        function stop(message = '示例波形', updateUi = true) {
            const current = process;
            const stream = micStream;
            const cancellable = micCancellable;
            process = null;
            micStream = null;
            micCancellable = null;
            if (cancellable) cancellable.cancel();
            if (stream) {
                try { stream.close(null); } catch (_e) {}
            }
            if (current) current.force_exit();
            levels = [];
            bars.fill(0);
            if (updateUi) {
                mic.label = '试麦';
                status.label = message;
            }
        }
        mic.connect('clicked', () => {
            if (process) { stop(); return; }
            try {
                const cancellable = new Gio.Cancellable();
                process = Gio.Subprocess.new(['pw-cat', '--record', '--raw', '--rate', '16000', '--channels', '1', '--format', 's16', '-'], Gio.SubprocessFlags.STDOUT_PIPE);
                const current = process;
                const stream = new Gio.DataInputStream({base_stream: current.get_stdout_pipe()});
                micStream = stream;
                micCancellable = cancellable;
                let sum = 0, count = 0, low = null;
                function read() {
                    stream.read_bytes_async(3200, GLib.PRIORITY_DEFAULT, cancellable, (src, res) => {
                        if (cancellable.is_cancelled() || current !== process) return;
                        try {
                            const bytes = src.read_bytes_finish(res).get_data();
                            if (!bytes?.length) throw new Error('麦克风没有音频输入');
                            for (const byte of bytes) {
                                if (low === null) { low = byte; continue; }
                                const value = ((byte << 24) >> 16) + low;
                                low = null;
                                sum += value * value;
                                if (++count === 1600) {
                                    levels.push(sum > 0 ? 10 * Math.log10(sum / count / 32768 ** 2) : -120);
                                    levels = levels.slice(-WAVE_BARS);
                                    sum = count = 0;
                                }
                            }
                            read();
                        } catch (e) {
                            if (!cancellable.is_cancelled() && current === process)
                                stop(e.message + ' · 示例波形');
                        }
                    });
                }
                levels = [];
                mic.label = '停止试麦';
                status.label = '实时麦克风';
                read();
            } catch (e) { stop(e.message + ' · 示例波形'); }
        });
        const sampleLevels = [-68, -63, -60, -44, -40, -42, -38, -31, -22, -18, -27, -20, -32, -58, -65, -70];
        let timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            if (!process) {
                levels.push(sampleLevels[step++ % sampleLevels.length]);
                levels = levels.slice(-WAVE_BARS);
            }
            const cfg = Object.fromEntries(keys.map(k => [k, settings.get_value(k).deepUnpack()]));
            advance(levels, bars, cfg);
            area.queue_draw();
            return GLib.SOURCE_CONTINUE;
        });
        window.connect('close-request', () => {
            stop('示例波形', false);
            if (timer) {
                GLib.Source.remove(timer);
                timer = 0;
            }
            window._settings = null;
            return false;
        });

        const spin = (key, title, subtitle, lower, upper, step) => {
            const row = new Adw.SpinRow({
                title,
                subtitle,
                digits: step < 1 ? 2 : 0,
                adjustment: new Gtk.Adjustment({
                    lower,
                    upper,
                    step_increment: step,
                    page_increment: step * 5,
                }),
            });
            settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
            waveGroup.add(row);
            return row;
        };

        spin('height', '高度', '波形的总高度（像素），越大波动越夸张', 16, 60, 2);
        spin('divisor', '灵敏度', '映射跨度（dB），越小越敏感', 12, 80, 2);
        spin('offset', '映射下限', '该电平以下算静音起点（dBFS）', 20, 90, 2);
        spin('gate', '噪声门', '低于该电平直接当静音（dBFS）', -90, -10, 1);
        spin('attack', '起音平滑', '越大上升越快（0.05~1）', 0.05, 1.0, 0.05);
        spin('release', '落音平滑', '越小回落越慢（0.05~1）', 0.05, 1.0, 0.05);

        page.add(waveGroup);
        window.add(page);

        window._settings = settings;   // 防止被 GC
    }
}
