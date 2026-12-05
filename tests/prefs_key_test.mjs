import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

// 离线测试桩：验证 prefs.js 的 4 页签结构、密钥环读写、快捷键同步、AI 纠错与词库、生命周期清理
const writtenFiles = {};
const existingFiles = {};
let keyringValue = null;
const secretCalls = [];
let schemaInitCount = 0;
let nextSourceId = 1;
const activeSources = new Set();

const Cairo = {Operator: {CLEAR: 0}, LineCap: {ROUND: 1}, LineJoin: {ROUND: 1}};

const GLib = {
    PRIORITY_DEFAULT: 0,
    SOURCE_CONTINUE: true,
    SOURCE_REMOVE: false,
    FileTest: {EXISTS: 1, IS_EXECUTABLE: 2},
    get_user_config_dir() { return '/tmp/test-config'; },
    get_home_dir() { return '/tmp/test-home'; },
    build_filenamev(parts) { return parts.join('/'); },
    file_test(path) { return Object.hasOwn(existingFiles, path); },
    file_get_contents(path) { return [true, new TextEncoder().encode(existingFiles[path])]; },
    mkdir_with_parents() { return 0; },
    file_set_contents(path, contents) { writtenFiles[path] = contents; return true; },
    timeout_add() {
        const id = nextSourceId++;
        activeSources.add(id);
        return id;
    },
    Source: {
        remove(id) { activeSources.delete(id); },
    },
};

class Cancellable {
    constructor() { this._cancelled = false; }
    cancel() { this._cancelled = true; }
    is_cancelled() { return this._cancelled; }
}

const Gio = {
    Cancellable,
    IOErrorEnum: {CANCELLED: 19},
    SettingsBindFlags: {DEFAULT: 0},
    SubprocessFlags: {STDIN_PIPE: 1, STDOUT_PIPE: 2, STDERR_PIPE: 4},
};

const Secret = {
    COLLECTION_DEFAULT: 'default',
    SchemaFlags: {NONE: 0, DONT_MATCH_NAME: 2},
    SchemaAttributeType: {STRING: 0},
    Schema: class {
        constructor(name, flags, attrs) {
            schemaInitCount++;
            this.name = name;
            this.flags = flags;
            this.attrs = attrs;
        }
    },
    password_lookup(schema, attrs, cancellable, cb) {
        secretCalls.push({op: 'lookup', schema, attrs, cancellable});
        cb(null, {value: keyringValue});
    },
    password_lookup_finish(res) { return res.value; },
    password_store(schema, attrs, collection, label, password, cancellable, cb) {
        secretCalls.push({op: 'store', schema, attrs, collection, label, password, cancellable});
        keyringValue = password;
        cb(null, {ok: true});
    },
    password_store_finish(res) { return res.ok; },
    password_clear(schema, attrs, cancellable, cb) {
        secretCalls.push({op: 'clear', schema, attrs, cancellable});
        keyringValue = null;
        cb(null, {ok: true});
    },
    password_clear_finish(res) { return res.ok; },
};

class Widget {
    constructor(props = {}) { Object.assign(this, props); this._h = {}; this.children = []; }
    connect(sig, cb) { (this._h[sig] ||= []).push(cb); }
    emit(sig, ...args) { for (const cb of this._h[sig] || []) cb(this, ...args); }
    add(child) { this.children.push(child); }
    append(child) { this.children.push(child); }
    remove(child) {
        const idx = this.children.indexOf(child);
        if (idx !== -1) this.children.splice(idx, 1);
    }
    set_child(child) { this.child = child; this.children = [child]; }
    add_row(child) { this.children.push(child); }
    add_suffix(child) { (this.suffixes ||= []).push(child); this.suffix = child; }
    set_header_suffix(w) { this.headerSuffix = w; }
    set_draw_func(fn) { this.drawFunc = fn; }
    queue_draw() {}
}

const Gtk = {
    Align: {CENTER: 2},
    Orientation: {VERTICAL: 1},
    SelectionMode: {NONE: 0},
    STYLE_PROVIDER_PRIORITY_APPLICATION: 600,
    Box: class extends Widget {},
    Button: class extends Widget {},
    Label: class extends Widget {},
    ListBox: class extends Widget {},
    DrawingArea: class extends Widget {},
    Adjustment: class extends Widget {},
    SearchEntry: class extends Widget { constructor(p = {}) { super({text: '', ...p}); } },
    StringList: {new(items) { return items; }},
};
const Gdk = {};

const Adw = {
    PreferencesPage: class extends Widget {},
    PreferencesGroup: class extends Widget {},
    PreferencesRow: class extends Widget {},
    ActionRow: class extends Widget {},
    SwitchRow: class extends Widget {},
    ComboRow: class extends Widget {},
    EntryRow: class extends Widget { constructor(p = {}) { super({text: '', ...p}); } },
    PasswordEntryRow: class extends Widget { constructor(p = {}) { super({text: '', ...p}); } },
    ExpanderRow: class extends Widget {},
    SpinRow: class extends Widget {},
    Toast: class { constructor(p = {}) { Object.assign(this, p); } },
};

const settingsStore = {
    hotkey: 'F9',
    'osd-theme': 'gold-dark',
    'osd-position': 'bottom',
    'osd-offset': 96,
    'wave-bars': 8,
    height: 34,
    divisor: 34,
    offset: 48,
    gate: -50,
    attack: 0.6,
    release: 0.22,
};

class ExtensionPreferences {
    getSettings() {
        return {
            bind() {},
            reset() {},
            get_int: k => settingsStore[k] ?? 34,
            get_boolean: k => settingsStore[k] ?? true,
            get_string: k => settingsStore[k] ?? '',
            set_string: (k, v) => { settingsStore[k] = v; },
            set_int: (k, v) => { settingsStore[k] = v; },
            set_double: (k, v) => { settingsStore[k] = v; },
            get_value: k => ({deepUnpack: () => settingsStore[k] ?? 34}),
        };
    }
}

const stripImports = src => src.replace(/^import\b[\s\S]*?;\s*$/gm, '');
const themeSrc = readFileSync(new URL('../extension/asr-osd@local/theme.js', import.meta.url), 'utf8').replaceAll('export ', '');
const waveSrc = stripImports(readFileSync(new URL('../extension/asr-osd@local/wave.js', import.meta.url), 'utf8')).replaceAll('export ', '');
const prefsSrc = stripImports(readFileSync(new URL('../extension/asr-osd@local/prefs.js', import.meta.url), 'utf8')).replace('export default class', 'class');
const AsrOsdPreferences = eval(themeSrc + '\n' + waveSrc + '\n' + prefsSrc + '\nAsrOsdPreferences');

// 0. 审核规则：模块导入阶段不得创建 Secret.Schema 等 GI 对象
assert.equal(schemaInitCount, 0, '模块顶层不应实例化 Secret.Schema');

function openPrefs() {
    const toasts = [];
    const window = new Widget();
    window.add_toast = t => toasts.push(t.title);
    window.pages = [];
    window.add = p => window.pages.push(p);
    const prefs = new AsrOsdPreferences();
    prefs.fillPreferencesWindow(window);
    assert.equal(window.pages.length, 4, '应包含 4 个功能页签');
    const [generalPage, appearPage, textPage, diagPage] = window.pages;
    const keyGroup = generalPage.children.find(g => g.title === 'DeepSeek API Key');
    assert.ok(keyGroup, '应包含 DeepSeek API Key 配置组');
    const [saveBtn, clearBtn, testBtn] = keyGroup.headerSuffix.children;
    const entry = keyGroup.children[0];
    assert.ok(entry instanceof Adw.PasswordEntryRow, '应使用 PasswordEntryRow 掩码输入');
    return {window, toasts, generalPage, appearPage, textPage, diagPage, keyGroup, saveBtn, clearBtn, testBtn, entry};
}

// 1. 初始无密钥：lookup 被调用，清除按钮禁用
let ui = openPrefs();
assert.equal(secretCalls[0].op, 'lookup');
assert.deepEqual(secretCalls[0].attrs, {service: 'deepseek-asr', account: 'api-key'});
assert.equal(ui.saveBtn.sensitive, true);
assert.equal(ui.clearBtn.sensitive, false);
assert.match(ui.keyGroup.description, /未设置/);

// 2. 空值或 *** 拒绝保存
ui.entry.text = '   ';
ui.saveBtn.emit('clicked');
assert.equal(ui.toasts.at(-1), '请填写有效的 DeepSeek API Key');
assert.equal(secretCalls.filter(c => c.op === 'store').length, 0);

// 3. 保存有效密钥：走 Secret.password_store，不写明文文件
ui.entry.text = '  sk-deepseek-secret-001  ';
ui.saveBtn.emit('clicked');
const storeCall = secretCalls.find(c => c.op === 'store');
assert.ok(storeCall);
assert.equal(storeCall.password, 'sk-deepseek-secret-001');
assert.equal(ui.clearBtn.sensitive, true);
assert.match(ui.toasts.at(-1), /已加密保存/);

// 4. 快捷键切换写入配置与运行时路径
const voiceGroup = ui.generalPage.children.find(g => g.title === '语音输入');
const hotkeyRow = voiceGroup.children[1];
hotkeyRow.selected = 2; // F10
hotkeyRow.emit('notify::selected');
assert.equal(settingsStore.hotkey, 'F10');
assert.equal(writtenFiles['/tmp/test-config/deepseek-asr/hotkey'], 'F10');
assert.equal(writtenFiles['/dev/shm/asr-voice/hotkey'], 'F10');

// 5. AI 纠错模式与自定义词库（支持空别名与多分隔符归一化）
const aiGroup = ui.textPage.children.find(g => g.title.includes('AI 自动纠错'));
const aiRow = aiGroup.children[0];
aiRow.selected = 2; // polish
aiRow.emit('notify::selected');
assert.equal(writtenFiles['/tmp/test-config/deepseek-asr/ai_polish'], 'polish');

const vocabGroup = ui.textPage.children.find(g => g.title === '自定义词库');
const [addVocabBtn, saveVocabBtn] = vocabGroup.headerSuffix.children;
addVocabBtn.emit('clicked');
const newRow = vocabGroup.children.find(c => c instanceof Adw.ExpanderRow);
assert.ok(newRow);
newRow.children[0].text = 'PipeWire';
newRow.children[1].text = '派普维尔, 派普威尔｜派维尔';
saveVocabBtn.emit('clicked');
const savedVocab = JSON.parse(writtenFiles['/tmp/test-config/deepseek-asr/vocabulary.json']);
assert.deepEqual(savedVocab, [{term: 'PipeWire', aliases: ['派普维尔', '派普威尔', '派维尔']}]);
assert.equal(newRow.children[1].text, '派普维尔｜派普威尔｜派维尔');

// 词库试写触发防抖定时器并在关闭窗口后清理全部资源
const sampleEntry = vocabGroup.children[0];
sampleEntry.text = '试写防抖测试';
sampleEntry.emit('notify::text');
assert.ok(activeSources.size >= 2, '应包含波形定时器与词库防抖定时器');
ui.window.emit('close-request');
assert.equal(storeCall.cancellable.is_cancelled(), true);
assert.equal(activeSources.size, 0, '关闭窗口后所有 GLib 定时器必须移除');
assert.equal(ui.window._settings, null, '关闭窗口后应释放 _settings 引用');

// 6. 重新打开自动回显密钥，清除后清空
ui = openPrefs();
assert.equal(ui.entry.text, 'sk-deepseek-secret-001');
assert.equal(ui.clearBtn.sensitive, true);
ui.clearBtn.emit('clicked');
assert.equal(keyringValue, null);
assert.equal(ui.entry.text, '');
assert.equal(ui.clearBtn.sensitive, false);
ui.window.emit('close-request');
assert.equal(activeSources.size, 0);

console.log('prefs_key_test: ALL OK');
