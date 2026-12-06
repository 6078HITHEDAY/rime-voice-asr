import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import Secret from 'gi://Secret';

import {HOTKEY_OPTIONS} from '../theme.js';
import {
    SECRET_ATTRS,
    SECRET_LABEL,
    hasFallbackFileKey,
    isCancelledError,
    readConfig,
    runHelper,
    writeConfig,
    writeRuntime,
} from './common.js';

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

export function buildGeneralPage(settings, window, tracker) {
    const page = new Adw.PreferencesPage({
        title: '通用',
        icon_name: 'preferences-system-symbolic',
    });
    const cancellable = tracker.trackCancellable(new Gio.Cancellable());

    const mainGroup = new Adw.PreferencesGroup({
        title: '语音输入',
    });

    const currentKey = settings.get_string('hotkey') || readConfig('hotkey', 'F9').trim() || 'F9';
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
        settings.set_string('hotkey', chosen);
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
    micRow.add_suffix(refreshMicBtn);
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
                const nickCounts = new Map();
                for (const src of sources) {
                    const nick = (src.nick || '').trim();
                    if (nick)
                        nickCounts.set(nick, (nickCounts.get(nick) || 0) + 1);
                }
                const formatMicLabel = src => {
                    const desc = (src.description || '').trim();
                    const nick = (src.nick || '').trim();
                    const raw = desc || nick || src.name;
                    if (nick && nickCounts.get(nick) === 1 &&
                        (raw.length > 28 || (desc.endsWith(nick) && desc.length > nick.length + 1)))
                        return nick;
                    return raw;
                };
                const labels = ['跟随系统默认'];
                const values = [''];
                for (const src of sources) {
                    const baseLabel = formatMicLabel(src);
                    const isDef = Boolean(src.is_default || (info.default_source && src.name === info.default_source));
                    labels.push(isDef ? `${baseLabel}（默认）` : baseLabel);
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
