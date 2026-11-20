// asr-osd@local 的偏好设置（GNOME 扩展管理器 → 齿轮图标打开）
// 所有参数即时生效，不需要注销重登

import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const configDir = GLib.build_filenamev([GLib.get_user_config_dir(), 'deepseek-asr']);

function readConfig(name, fallback) {
    const path = GLib.build_filenamev([configDir, name]);
    if (!GLib.file_test(path, GLib.FileTest.EXISTS))
        return fallback;
    return new TextDecoder().decode(GLib.file_get_contents(path)[1]);
}

function writeConfig(name, contents) {
    GLib.mkdir_with_parents(configDir, 0o700);
    GLib.file_set_contents(GLib.build_filenamev([configDir, name]), contents);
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
        });
        name.connect('notify::text', () => { row.title = name.text || '新词条'; });
        vocab.add(row);
    }
    try {
        const data = JSON.parse(readConfig('vocabulary.json', '[]'));
        if (!Array.isArray(data) || !data.every(e => typeof e?.term === 'string'
            && e.term.trim() && Array.isArray(e.aliases) && e.aliases.every(s => typeof s === 'string' && s.trim())))
            throw new Error('词库格式错误');
        for (const entry of data)
            addEntry(entry.term, entry.aliases);
    } catch (e) {
        vocab.description = '词库读取失败，请检查 ' + configDir + '/vocabulary.json：' + e.message;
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
        page.add(mainGroup);
        addTextSettings(page, window);

        // ---- 波形 ----
        const waveGroup = new Adw.PreferencesGroup({
            title: '波形',
            description: '改完立刻见效。柱子高度以中心线上下对称。',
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
