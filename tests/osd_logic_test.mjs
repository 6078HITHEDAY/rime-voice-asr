import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
// 离线测试桩：假的 St/Clutter/GLib/Main/Settings，覆盖新胶囊浮层、多屏跟随、快捷键同步、AI 纠错状态机
let STATE = null;
let LEVEL = "";
const files = {};
const calls = {show: 0, hide: 0, texts: [], chrome: [], repaints: 0, strokes: [], removed: 0};
const SETTINGS = {
  hotkey: 'F9',
  'osd-theme': 'gold-dark',
  'osd-position': 'bottom',
  'osd-offset': 96,
  'wave-bars': 8,
  height: 34,
  offset: 48,
  divisor: 34,
  gate: -50,
  attack: 0.6,
  release: 0.22,
  'voice-enabled': true,
  'adaptive-learning': false,
  'adaptive-rime-learn': false,
};
let settingsCbs = [];

let focusWindow = {
  get_wm_class() { return 'Code'; },
  get_wm_class_instance() { return 'code'; },
  get_title() { throw new Error('must never read window title'); },
};
const displayHandlers = new Map();
let nextDisplayHandlerId = 1;
globalThis.global = {
  display: {
    get_focus_window: () => focusWindow,
    connect(sig, cb) {
      const id = nextDisplayHandlerId++;
      displayHandlers.set(id, {sig, cb});
      return id;
    },
    disconnect(id) {
      displayHandlers.delete(id);
    },
    emit(sig) {
      for (const h of displayHandlers.values()) {
        if (h.sig === sig) h.cb();
      }
    },
  },
};

let NOW_US = Date.now() * 1000;
const Cairo = {Operator: {CLEAR: 0}, LineCap: {ROUND: 1}, LineJoin: {ROUND: 1}};
const monitors = [];
class Cancellable {
  constructor() { this._cancelled = false; }
  cancel() { this._cancelled = true; }
  is_cancelled() { return this._cancelled; }
}
const Gio = {
  Cancellable,
  FileCreateFlags: {REPLACE_DESTINATION: 2},
  FileMonitorFlags: {NONE: 0},
  IOErrorEnum: {CANCELLED: 19, NOT_FOUND: 1},
  SubprocessFlags: {NONE: 0},
  Subprocess: {
    new(argv) {
      calls.cancel = argv;
      return {};
    },
  },
  Settings: class {
    get_string() { return 'prefer-dark'; }
    connect() { return 1; }
    disconnect() {}
  },
  File: {
    new_for_path(path) {
      return {
        path,
        monitor_directory() {
          const m = {
            path, cancelled: false, disconnected: false, _cb: null,
            connect(_sig, cb) { this._cb = cb; return 1; },
            disconnect() { this.disconnected = true; this._cb = null; },
            cancel() { this.cancelled = true; },
            fire(basename) { if (this._cb) this._cb(this, {get_basename: () => basename}, null); },
          };
          monitors.push(m);
          return m;
        },
        load_contents_async(cancellable, cb) {
          if (cancellable?.is_cancelled())
            return;
          cb(this, {path});
        },
        load_contents_finish() {
          if (path.endsWith('/session.json')) {
            if (!Object.hasOwn(files, path)) {
              const err = new Error('not found');
              err.matches = (_dom, code) => code === Gio.IOErrorEnum.NOT_FOUND;
              throw err;
            }
            return [true, new TextEncoder().encode(files[path])];
          }
          if (path.endsWith('/level')) {
            if (!LEVEL) return [false, new Uint8Array()];
            return [true, new TextEncoder().encode(LEVEL)];
          }
          if (STATE === null) return [false, new Uint8Array()];
          return [true, new TextEncoder().encode(STATE)];
        },
        replace_contents_bytes_async(bytes, _etag, _backup, _flags, cancellable, cb) {
          if (cancellable?.is_cancelled())
            return;
          files[path] = new TextDecoder().decode(bytes.get_data());
          cb(this, {ok: true});
        },
        replace_contents_finish() {
          return [true, ''];
        },
        delete_async(_prio, cancellable, cb) {
          if (cancellable?.is_cancelled())
            return;
          delete files[path];
          cb(this, {ok: true});
        },
        delete_finish() {
          return true;
        },
      };
    },
  },
};
const GLib = {
  PRIORITY_DEFAULT: 0, PRIORITY_DEFAULT_IDLE: 200, SOURCE_CONTINUE: true, SOURCE_REMOVE: false,
  _timers: [],
  Bytes: class { constructor(data) { this._data = data; } get_data() { return this._data; } },
  get_home_dir() { return "/home/myxcat"; },
  timeout_add(p, ms, cb) { this._timers.push(cb); return this._timers.length; },
  Source: {
    remove() { calls.removedSources = (calls.removedSources || 0) + 1; },
  },
  idle_add(p, cb) { cb(); return 1; },
  FileTest: {EXISTS: 1, IS_EXECUTABLE: 2},
  file_test(path, flag) {
    if (flag === 2) return path.endsWith('/.local/bin/asr-voice');
    return Object.hasOwn(files, path);
  },
  mkdir_with_parents() { return 0; },
  get_monotonic_time() { return NOW_US; },
};
const Clutter = {ActorAlign: {CENTER: 2}, AnimationMode: {EASE_OUT_QUAD: 1, EASE_IN_QUAD: 2}};

class Label {
  constructor(p = {}) {
    this.kind = "label"; this.text = p.text || ""; this.style = p.style;
    this.y_align = p.y_align; this.visible = p.visible !== undefined ? p.visible : true;
  }
  set_text(t) { this.text = t; calls.texts.push(t); if (this._parent) this._parent.relayout(); }
}
class Box {
  constructor(p = {}) {
    this.kind = "box"; this.visible = !!p.visible; this.opacity = 0; this.translation_y = 0;
    this.children = []; this._h = {}; this.w = 120; this.h = 40; this.pos = null;
    this.deferEase = false; this.pendingEase = null; this.easeCalls = [];
  }
  add_child(c) { c._parent = this; this.children.push(c); this.relayout(); }
  connect(sig, cb) { this._h[sig] = cb; }
  relayout() {
    if (this._h['notify::width']) this._h['notify::width'](this);
    if (this._h['notify::height']) this._h['notify::height'](this);
  }
  show() { if (!this.visible) { this.visible = true; calls.show++; } }
  hide() { if (this.visible) { this.visible = false; calls.hide++; } }
  remove_all_transitions() { this.pendingEase = null; }
  ease(p) {
    this.easeCalls.push(p);
    if (this.deferEase) {
      this.pendingEase = p;
      return;
    }
    this.opacity = p.opacity;
    if (p.translation_y !== undefined) this.translation_y = p.translation_y;
    if (p.onComplete) p.onComplete();
  }
  finishEase() {
    const p = this.pendingEase;
    this.pendingEase = null;
    if (p) {
      this.opacity = p.opacity;
      if (p.translation_y !== undefined) this.translation_y = p.translation_y;
      if (p.onComplete) p.onComplete();
    }
  }
  get_preferred_width() { return [this.w, this.w]; }
  get_preferred_height() { return [this.h, this.h]; }
  set_position(x, y) { this.pos = [x, y]; }
  destroy() { if (this._h.destroy) this._h.destroy(this); }
}
function makeCr() {
  let cur = null;
  return {
    save() {}, restore() {}, setOperator() {}, paint() {},
    setSourceRGBA() {}, setLineWidth() {}, setLineCap() {}, setLineJoin() {},
    moveTo(x, y) { cur = {move: [x, y], line: null}; },
    lineTo(x, y) { if (cur) cur.line = [x, y]; },
    arc() {}, closePath() {}, curveTo() {}, rectangle() {}, fill() {},
    stroke() { if (cur) calls.strokes.push(cur); cur = null; },
  };
}
class DrawingArea {
  constructor(p = {}) {
    this.kind = "wave"; this.width = p.width; this.height = p.height;
    this.visible = p.visible !== undefined ? p.visible : true; this.y_align = p.y_align; this._h = {};
  }
  connect(sig, cb) { this._h[sig] = cb; }
  queue_repaint() { calls.repaints++; if (this._h.repaint) this._h.repaint(); }
  get_surface_size() { return [this.width, this.height]; }
  get_context() { return makeCr(); }
  set_size(w, h) { this.width = w; this.height = h; }
  show() { this.visible = true; }
  hide() { this.visible = false; }
  destroy() {}
}
const St = {Label, BoxLayout: Box, DrawingArea};

const ALLOWED = {trackFullscreen: false, affectsStruts: false};
function checkParams(where, params) {
  for (const k of Object.keys(params)) {
    if (!(k in ALLOWED)) throw new Error(`Unrecognized parameter "${k}" in ${where}()`);
  }
}
const Main = {layoutManager: {
  addChrome(a, p) { checkParams("addChrome", p); calls.chrome.push({fn: "addChrome"}); },
  addTopChrome(a, p) { checkParams("addTopChrome", p); calls.chrome.push({fn: "addTopChrome"}); },
  removeChrome() { calls.removed++; },
  primaryMonitor: {x: 0, y: 0, width: 1920, height: 1200},
  currentMonitor: {x: 0, y: 0, width: 1920, height: 1200},
}};

const Extension = class {
  getSettings() {
    return {
      get_int: k => SETTINGS[k],
      get_double: k => SETTINGS[k],
      get_boolean: k => SETTINGS[k],
      get_string: k => SETTINGS[k],
      connect: (sig, cb) => { settingsCbs.push(cb); return 1; },
      disconnect: () => { settingsCbs = []; },
    };
  }
};

const themeSrc = readFileSync(new URL('../extension/asr-osd@myflycat.github.com/theme.js', import.meta.url), 'utf8').replaceAll('export ', '');
const waveSrc = readFileSync(new URL('../extension/asr-osd@myflycat.github.com/wave.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, '').replaceAll('export ', '');
const extSrc = readFileSync(new URL('../extension/asr-osd@myflycat.github.com/extension.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, '').replace('export default class', 'class');
const AsrOsd = eval(themeSrc + '\n' + waveSrc + '\n' + extSrc + '\nAsrOsd');

// ---- 驱动 ----
const ext = new AsrOsd();
const t0 = Math.floor(Date.now() / 1000);
const tick = () => ext._tick();
const fireSettings = () => settingsCbs.slice().forEach(cb => cb());
const ENABLED = "/dev/shm/asr-voice/enabled";
const HOTKEY = "/dev/shm/asr-voice/hotkey";

ext.enable();
assert.equal(calls.chrome[0]?.fn, 'addTopChrome');
assert.equal(files[ENABLED], "1");
assert.equal(files[HOTKEY], "F9");
assert.equal(monitors.length, 1);
assert.equal(ext._timer, 0);

// 快捷键变更立即同步到 /dev/shm/asr-voice/hotkey
SETTINGS.hotkey = 'F10'; fireSettings();
assert.equal(files[HOTKEY], 'F10');

// 多屏跟随：切到副屏（x=1920, 2560x1440）并切到顶部显示
Main.layoutManager.currentMonitor = {x: 1920, y: 0, width: 2560, height: 1440};
SETTINGS['osd-position'] = 'top';
SETTINGS['osd-offset'] = 80;
fireSettings();
assert.deepEqual(ext._box.pos, [1920 + Math.round((2560 - 120) / 2), 80]);

// 切回主屏底部
Main.layoutManager.currentMonitor = Main.layoutManager.primaryMonitor;
SETTINGS['osd-position'] = 'bottom';
SETTINGS['osd-offset'] = 110;
fireSettings();

// 录音中 + 静音倒计时副标签
STATE = `recording\t${t0}\tsid0\t2`;
monitors[0].fire('state');
assert.ok(ext._timer > 0);
assert.equal(ext._subLabel.visible, true);
assert.equal(ext._subLabel.text, '2s 后结束');

// 开关关闭立即取消会话
const sessionId = "a".repeat(32);
files["/dev/shm/asr-voice/session.json"] = JSON.stringify({id: sessionId, phase: "recording"});
SETTINGS['voice-enabled'] = false; fireSettings();
assert.deepEqual(calls.cancel.slice(1), ["cancel", sessionId]);
assert.equal(files[ENABLED], "0");
SETTINGS['voice-enabled'] = true; fireSettings();

// 波形按设置计算（默认 8 柱）
LEVEL = [-120, -50, -40, -35, -30, -25, -20, -10].map(v => v.toFixed(1)).join(",");
calls.strokes.length = 0;
for (let i = 0; i < 8; i++) {
  NOW_US += 33 * 1000;
  tick();
}
const last8 = calls.strokes.slice(-8);
const hs = last8.map(s => Math.round(Math.abs(s.line[1] - s.move[1]) * 10) / 10);
assert.equal(hs.length, 8);
assert.ok(hs.every((v, i, a) => i === 0 || v >= a[i - 1]));
assert.ok(last8.every(s => Math.abs((s.move[1] + s.line[1]) / 2 - ext._wave.height / 2) < 0.01));

// AI 纠错状态（polishing）+ 超时自动隐藏
STATE = `polishing\t${t0}\tsid0`;
tick();
assert.equal(ext._box.visible, true);
assert.equal(ext._label.text, 'AI 纠错中…');
assert.equal(ext._badge.visible, true);

// 完成态附带 AI 标记（无右侧文本摘要）
STATE = "done\t12\t999\t1";
tick();
assert.equal(ext._label.text, "✦ 已上屏 12 字");
assert.equal(ext._subLabel.visible, false);
ext._box.visible = false;
tick();
assert.equal(ext._box.visible, false);

// 普通完成态无星标
STATE = "done\t8\t1000\t0";
tick();
assert.equal(ext._label.text, "已上屏 8 字");
assert.equal(ext._subLabel.visible, false);

// 回归测试：淡出期间防打断 + 同一秒内不重复 set_text
ext._box.deferEase = true;
STATE = `recording\t${t0}\tsid1`;
tick();
ext._box.finishEase();
assert.equal(ext._box.visible, true);
const textCountBefore = calls.texts.length;
tick();
tick();
assert.equal(calls.texts.length, textCountBefore);
ext._box.easeCalls.length = 0;
STATE = "idle";
tick();
tick();
assert.equal(ext._box.easeCalls.length, 1);
ext._box.finishEase();
assert.equal(ext._box.visible, false);

// 回归测试：淡出中途再次录音，旧淡出回调不得隐藏新浮窗
STATE = `recording\t${t0}\tsid2`;
tick();
ext._box.finishEase();
STATE = "idle";
tick();
const staleHideEase = ext._box.pendingEase;
STATE = `recording\t${t0}\tsid3`;
tick();
ext._box.finishEase();
if (staleHideEase?.onComplete) staleHideEase.onComplete();
assert.equal(ext._box.visible, true);

// 回归测试：transcribing 卡死超过 25 秒自动隐藏
ext._box.deferEase = false;
STATE = `transcribing\t${t0}\tsid3`;
tick();
assert.equal(ext._label.text, "正在识别…");
NOW_US += 26 * 1000 * 1000;
tick();
assert.equal(ext._box.visible, false);

// osd-offset 限幅与 schema [32, 260] 对齐
SETTINGS['osd-offset'] = 10; fireSettings();
assert.equal(ext._cfg.osdOffset, 32);
SETTINGS['osd-offset'] = 400; fireSettings();
assert.equal(ext._cfg.osdOffset, 260);
SETTINGS['osd-offset'] = 110; fireSettings();

// 场景感知默认关闭：不监听焦点窗口，不写 context
const CONTEXT = "/dev/shm/asr-voice/context";
const ADAPTIVE = "/dev/shm/asr-voice/adaptive";
const LEARN_RIME = "/dev/shm/asr-voice/learn_rime";
assert.equal(files[ADAPTIVE], "0");
assert.equal(files[LEARN_RIME], "0");
assert.equal(displayHandlers.size, 0);
assert.equal(Object.hasOwn(files, CONTEXT), false);

// 开启场景感知：连接 notify::focus-window，只读 wm_class（不读 title），规范化写入 context
SETTINGS['adaptive-learning'] = true; fireSettings();
assert.equal(files[ADAPTIVE], "1");
assert.equal(files[LEARN_RIME], "0");
assert.equal(displayHandlers.size, 1);
assert.match(files[CONTEXT], /^code\t\d+\n$/);

focusWindow = {
  get_wm_class() { return 'WeChat Desktop! '; },
  get_title() { throw new Error('must never read window title'); },
};
globalThis.global.display.emit('notify::focus-window');
assert.match(files[CONTEXT], /^wechat-desktop\t\d+\n$/);

SETTINGS['adaptive-rime-learn'] = true; fireSettings();
assert.equal(files[LEARN_RIME], "1");

// 关闭场景感知：立即断开监听并删除 context，同时强制关闭 learn_rime
SETTINGS['adaptive-learning'] = false; fireSettings();
assert.equal(displayHandlers.size, 0);
assert.equal(files[ADAPTIVE], "0");
assert.equal(files[LEARN_RIME], "0");
assert.equal(Object.hasOwn(files, CONTEXT), false);

// 停用彻底清理
SETTINGS['adaptive-learning'] = true; fireSettings();
assert.equal(displayHandlers.size, 1);
const cancellableBeforeDisable = ext._cancellable;
ext.disable();
assert.equal(displayHandlers.size, 0);
assert.equal(Object.hasOwn(files, CONTEXT), false);
assert.equal(files[ADAPTIVE], "0");
assert.equal(files[LEARN_RIME], "0");
assert.equal(cancellableBeforeDisable.is_cancelled(), true);
assert.equal(ext._cancellable, null);
assert.equal(files[ENABLED], "0");
assert.equal(calls.removed, 1);
assert.equal(monitors[0].cancelled, true);
assert.equal(monitors[0].disconnected, true);
assert.equal(ext._monitor, null);
assert.equal(ext._timer, 0);
assert.equal(ext._decoder, null);
assert.equal(ext._cfg, null);
ext._tick();

console.log('osd_logic_test: ALL OK');
