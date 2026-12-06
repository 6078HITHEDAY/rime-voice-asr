import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

// 离线测试桩：验证 prefs.js 的 4 页签结构、密钥环读写、快捷键同步、AI 纠错与词库、生命周期清理
const writtenFiles = {};
const existingFiles = {};
const helperCalls = [];
let mockDevicesPayload = {
    selected: '',
    default_source: 'alsa_input.default_mic',
    pw_dump: true,
    sources: [
        {name: 'alsa_input.default_mic', description: 'Built-in Mic', nick: 'Built-in Mic', is_default: true},
        {name: 'alsa_input.usb_mic', description: 'USB Studio Mic', nick: 'USB Mic', is_default: false},
    ],
};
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
    file_test(path, flag) {
        if (flag === 2)
            return path.endsWith('/.local/bin/asr-voice');
        return Object.hasOwn(existingFiles, path);
    },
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
    Subprocess: {
        new(argv) {
            const args = argv.slice(1);
            helperCalls.push(args);
            return {
                force_exit() {},
                get_successful() { return true; },
                communicate_utf8_async(_stdin, cancellable, cb) {
                    if (cancellable?.is_cancelled())
                        return;
                    let stdout = '{}';
                    if (args[0] === 'devices') {
                        stdout = JSON.stringify(mockDevicesPayload);
                    } else if (args[0] === 'dict' && args[1] === 'status') {
                        stdout = JSON.stringify({installed: false, char_count: 0, total_terms: 0, enabled_terms: 0, sources: []});
                    } else if (args[0] === 'learn') {
                        if (args[1] === 'reset') {
                            stdout = JSON.stringify({
                                adaptive_enabled: settingsStore['adaptive-learning'],
                                rime_learn_enabled: settingsStore['adaptive-rime-learn'],
                                current_app: '',
                                dominant_label: '',
                                app_count: 0,
                                domains: [],
                                user_terms: [],
                                blocked_count: 0,
                            });
                        } else {
                            stdout = JSON.stringify({
                                adaptive_enabled: settingsStore['adaptive-learning'],
                                rime_learn_enabled: settingsStore['adaptive-rime-learn'],
                                current_app: 'code',
                                dominant_label: '万象名人专词',
                                app_count: 1,
                                domains: [{name: 'mingren', label: '万象名人专词', enabled: true, hits: 5.2, app_hits: 3.1, weight: 2.1}],
                                user_terms: [{term: 'Rime', py: '', hits: 3, edit_hits: 1, pinned: args[1] === 'pin' && args[3] === '1', last_app: 'code', active: true}],
                                blocked_count: args[1] === 'block' ? 1 : 0,
                            });
                        }
                    } else if (args[0] === 'history') {
                        stdout = '[]';
                    } else if (args[0] === 'stats') {
                        stdout = JSON.stringify({today_count: 0, today_ms: 0, total_count: 0, total_ms: 0, estimated_cost_rmb: 0});
                    } else if (args[0] === 'check') {
                        stdout = JSON.stringify({pw_cat: true, secret_tool: true, key_source: 'keyring', rime_lua_installed: true, rime_patched_schemas: [], rime_running: true, vocabulary_count: 0, lexicon: {enabled_terms: 0}});
                    }
                    this._stdout = stdout;
                    cb(this, {ok: true});
                },
                communicate_utf8_finish() {
                    return [true, this._stdout || '{}', ''];
                },
            };
        },
    },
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
    constructor(props = {}) { Object.assign(this, props); this._h = {}; this._byId = new Map(); this._nextId = 1; this.children = []; }
    connect(sig, cb) {
        const id = this._nextId++;
        (this._h[sig] ||= []).push({id, cb});
        this._byId.set(id, sig);
        return id;
    }
    disconnect(id) {
        const sig = this._byId.get(id);
        if (!sig) return;
        this._byId.delete(id);
        this._h[sig] = (this._h[sig] || []).filter(item => item.id !== id);
    }
    emit(sig, ...args) { for (const item of (this._h[sig] || []).slice()) item.cb(this, ...args); }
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

const cssProviders = new Set();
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
    CssProvider: class { load_from_string(s) { this.css = s; } },
    StyleContext: {
        add_provider_for_display(_d, p) { cssProviders.add(p); },
        remove_provider_for_display(_d, p) { cssProviders.delete(p); },
    },
    FileDialog: class {
        open(_w, _c, cb) { cb(this, {}); }
        open_finish() { return {get_path: () => null}; }
    },
};

const styleManagerHandlers = new Map();
let nextStyleId = 1;
const styleManager = {
    dark: true,
    connect(sig, cb) { const id = nextStyleId++; styleManagerHandlers.set(id, {sig, cb}); return id; },
    disconnect(id) { styleManagerHandlers.delete(id); },
    emit(sig) { for (const item of styleManagerHandlers.values()) if (item.sig === sig) item.cb(this); },
};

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
    StyleManager: { get_default: () => styleManager },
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
    'adaptive-learning': false,
    'adaptive-rime-learn': false,
};
const settingsHandlers = new Map();
let nextSettingsId = 1;

class ExtensionPreferences {
    getSettings() {
        return {
            bind() {},
            reset() {},
            connect(sig, cb) { const id = nextSettingsId++; settingsHandlers.set(id, {sig, cb}); return id; },
            disconnect(id) { settingsHandlers.delete(id); },
            get_int: k => settingsStore[k] ?? 34,
            get_boolean: k => settingsStore[k] ?? true,
            get_string: k => settingsStore[k] ?? '',
            set_string: (k, v) => { settingsStore[k] = v; },
            set_boolean: (k, v) => { settingsStore[k] = Boolean(v); },
            set_int: (k, v) => { settingsStore[k] = v; },
            set_double: (k, v) => { settingsStore[k] = v; },
            get_value: k => ({deepUnpack: () => settingsStore[k] ?? 34}),
        };
    }
}

const stripImports = src => src.replace(/^import\b[\s\S]*?;\s*$/gm, '');
const loadModule = rel => stripImports(readFileSync(new URL(rel, import.meta.url), 'utf8')).replaceAll('export ', '');
const themeSrc = loadModule('../extension/asr-osd@myflycat.github.com/theme.js');
const waveSrc = loadModule('../extension/asr-osd@myflycat.github.com/wave.js');
const commonSrc = loadModule('../extension/asr-osd@myflycat.github.com/prefs/common.js');
const generalSrc = loadModule('../extension/asr-osd@myflycat.github.com/prefs/generalPage.js');
const appearSrc = loadModule('../extension/asr-osd@myflycat.github.com/prefs/appearancePage.js');
const textSrc = loadModule('../extension/asr-osd@myflycat.github.com/prefs/textPage.js');
const diagSrc = loadModule('../extension/asr-osd@myflycat.github.com/prefs/diagPage.js');
const prefsSrc = stripImports(readFileSync(new URL('../extension/asr-osd@myflycat.github.com/prefs.js', import.meta.url), 'utf8')).replace('export default class', 'class');
const AsrOsdPreferences = eval([themeSrc, waveSrc, commonSrc, generalSrc, appearSrc, textSrc, diagSrc, prefsSrc, 'AsrOsdPreferences'].join('\n'));

// 0. 审核规则：模块导入阶段不得创建 Secret.Schema 等 GI 对象
assert.equal(schemaInitCount, 0, '模块顶层不应实例化 Secret.Schema');

function openPrefs() {
    const toasts = [];
    const window = new Widget();
    window.set_default_size = () => {};
    window.get_display = () => ({get_clipboard: () => ({set() {}})});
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

// 4. 快捷键切换写入配置与运行时路径；麦克风列表加载、断连保留与切换写盘
const voiceGroup = ui.generalPage.children.find(g => g.title === '语音输入');
const hotkeyRow = voiceGroup.children[1];
hotkeyRow.selected = 2; // F10
hotkeyRow.emit('notify::selected');
assert.equal(settingsStore.hotkey, 'F10');
assert.equal(writtenFiles['/tmp/test-config/deepseek-asr/hotkey'], 'F10');
assert.equal(writtenFiles['/dev/shm/asr-voice/hotkey'], 'F10');

const micRow = voiceGroup.children[2];
assert.equal(micRow.title, '录音麦克风');
assert.equal(micRow.model[0], '跟随系统默认');
assert.equal(micRow.model[1], 'Built-in Mic（默认）');
assert.equal(micRow.model[2], 'USB Studio Mic');
micRow.selected = 2;
micRow.emit('notify::selected');
assert.equal(writtenFiles['/tmp/test-config/deepseek-asr/audio_target'], 'alsa_input.usb_mic');

// 长控制器前缀且 nick 唯一时精简为 nick；同名 nick 冲突时保留完整 description
const prevSources = mockDevicesPayload.sources;
mockDevicesPayload = {
    ...mockDevicesPayload,
    default_source: 'pci_mic1',
    sources: [
        {name: 'pci_mic1', description: 'Alder Lake PCH-P High Definition Audio Controller Digital Microphone', nick: 'Digital Microphone', is_default: true},
        {name: 'pci_mic2', description: 'Alder Lake PCH-P High Definition Audio Controller Stereo Microphone', nick: 'Stereo Microphone', is_default: false},
        {name: 'usb_a', description: 'Logitech USB Audio Analog Mono', nick: 'Analog Mono', is_default: false},
        {name: 'usb_b', description: 'Blue Yeti USB Audio Analog Mono', nick: 'Analog Mono', is_default: false},
    ],
};
micRow.suffix.emit('clicked');
assert.deepEqual(micRow.model, [
    '跟随系统默认',
    'Digital Microphone（默认）',
    'Stereo Microphone',
    'Logitech USB Audio Analog Mono',
    'Blue Yeti USB Audio Analog Mono',
]);
mockDevicesPayload = {...mockDevicesPayload, default_source: 'alsa_input.default_mic', sources: prevSources};

// 5. AI 纠错模式与自定义词库（支持空别名与多分隔符归一化）
const aiGroup = ui.textPage.children.find(g => g.title.includes('AI 自动纠错'));
const aiRow = aiGroup.children[0];
aiRow.selected = 2; // polish
aiRow.emit('notify::selected');
assert.equal(writtenFiles['/tmp/test-config/deepseek-asr/ai_polish'], 'polish');

const vocabGroup = ui.textPage.children.find(g => g.title === '自定义词库');
const [addVocabBtn, saveVocabBtn] = vocabGroup.headerSuffix.children;

// 5.1 智能场景与自适应学习组：默认关闭、子开关随主开关联动、一键移入自定义词库
const adaptiveGroup = ui.textPage.children.find(g => g.title === '智能场景与自适应学习');
assert.ok(adaptiveGroup, '应包含智能场景与自适应学习组');
const adaptiveRow = adaptiveGroup.children[0];
const rimeLearnRow = adaptiveGroup.children[1];
const domainExpander = adaptiveGroup.children[2];
const termsExpander = adaptiveGroup.children[3];
assert.equal(adaptiveRow.active, false);
assert.equal(rimeLearnRow.active, false);
assert.equal(rimeLearnRow.sensitive, false);
assert.match(domainExpander.subtitle, /主导领域：万象名人专词/);
assert.equal(termsExpander.children.length, 1);

adaptiveRow.active = true;
adaptiveRow.emit('notify::active');
assert.equal(rimeLearnRow.sensitive, true);
assert.equal(writtenFiles['/tmp/test-config/deepseek-asr/adaptive_learning'], '1');
assert.equal(writtenFiles['/dev/shm/asr-voice/adaptive'], '1');
assert.equal(writtenFiles['/dev/shm/asr-voice/learn_rime'], '0');

rimeLearnRow.active = true;
rimeLearnRow.emit('notify::active');
assert.equal(writtenFiles['/tmp/test-config/deepseek-asr/adaptive_rime_learn'], '1');
assert.equal(writtenFiles['/dev/shm/asr-voice/learn_rime'], '1');

// 点击“移入自定义词库”按钮应新增草稿词条
const learnedRow = termsExpander.children[0];
const [pinTermBtn, moveTermBtn, blockTermBtn] = learnedRow.suffixes;
moveTermBtn.emit('clicked');
assert.ok(vocabGroup.children.some(c => c instanceof Adw.ExpanderRow && c.children[0].text === 'Rime'));
pinTermBtn.emit('clicked');
assert.ok(helperCalls.some(c => c[0] === 'learn' && c[1] === 'pin' && c[2] === 'Rime'));
blockTermBtn.emit('clicked');
assert.ok(helperCalls.some(c => c[0] === 'learn' && c[1] === 'block' && c[2] === 'Rime'));
const [, resetLearnBtn] = adaptiveGroup.headerSuffix.children;
resetLearnBtn.emit('clicked');
assert.ok(helperCalls.some(c => c[0] === 'learn' && c[1] === 'reset'));

addVocabBtn.emit('clicked');
const newRow = vocabGroup.children.findLast(c => c instanceof Adw.ExpanderRow);
assert.ok(newRow);
newRow.children[0].text = 'PipeWire';
newRow.children[1].text = '派普维尔, 派普威尔｜派维尔';
saveVocabBtn.emit('clicked');
const savedVocab = JSON.parse(writtenFiles['/tmp/test-config/deepseek-asr/vocabulary.json']);
assert.deepEqual(savedVocab, [{term: 'Rime', aliases: []}, {term: 'PipeWire', aliases: ['派普维尔', '派普威尔', '派维尔']}]);
assert.equal(newRow.children[1].text, '派普维尔｜派普威尔｜派维尔');

// 词库试写触发防抖定时器并在关闭窗口后清理全部资源；切换页签时暂停预览动画
ui.window.visible_page = ui.generalPage;
ui.window.emit('notify::visible-page');
assert.equal(activeSources.size, 0, '切换到非外观页签时应暂停 33ms 预览定时器');
ui.window.visible_page = ui.appearPage;
ui.window.emit('notify::visible-page');
assert.equal(activeSources.size, 1, '切回外观页签时应恢复预览定时器');
assert.equal(cssProviders.size, 1);
assert.equal(styleManagerHandlers.size, 1);
assert.equal(settingsHandlers.size, 1);

const sampleEntry = vocabGroup.children[0];
sampleEntry.text = '试写防抖测试';
sampleEntry.emit('notify::text');
assert.ok(activeSources.size >= 2, '应包含波形定时器与词库防抖定时器');
ui.window.emit('close-request');
assert.equal(storeCall.cancellable.is_cancelled(), true);
assert.equal(activeSources.size, 0, '关闭窗口后所有 GLib 定时器必须移除');
assert.equal(cssProviders.size, 0, '关闭窗口后应移除 CssProvider');
assert.equal(styleManagerHandlers.size, 0, '关闭窗口后应断开 StyleManager 信号');
assert.equal(settingsHandlers.size, 0, '关闭窗口后应断开 Settings 信号');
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

// 7. vocabulary.json 损坏时不阻塞 dict status 加载，且防止误点保存覆盖原文件；新增词条后恢复可保存
helperCalls.length = 0;
existingFiles['/tmp/test-config/deepseek-asr/vocabulary.json'] = '{corrupt json';
mockDevicesPayload.selected = 'alsa_input.offline_usb';
ui = openPrefs();
assert.ok(helperCalls.some(c => c[0] === 'dict' && c[1] === 'status'), '损坏的 vocabulary.json 不应阻塞 dict status');
const brokenMicRow = ui.generalPage.children.find(g => g.title === '语音输入').children[2];
assert.ok(brokenMicRow.model.some(item => item.includes('已断开（alsa_input.offline_usb）')));
const brokenVocabGroup = ui.textPage.children.find(g => g.title === '自定义词库');
const [brokenAddBtn, brokenSaveBtn] = brokenVocabGroup.headerSuffix.children;
assert.match(brokenVocabGroup.description, /词库读取失败/);
assert.equal(brokenSaveBtn.sensitive, false);
brokenAddBtn.emit('clicked');
assert.equal(brokenSaveBtn.sensitive, true);
const addedRow = brokenVocabGroup.children.find(c => c instanceof Adw.ExpanderRow);
addedRow.children[0].text = 'DeepSeek';
brokenSaveBtn.emit('clicked');
assert.deepEqual(JSON.parse(writtenFiles['/tmp/test-config/deepseek-asr/vocabulary.json']), [{term: 'DeepSeek', aliases: []}]);
ui.window.emit('close-request');
assert.equal(activeSources.size, 0);

console.log('prefs_key_test: ALL OK');
