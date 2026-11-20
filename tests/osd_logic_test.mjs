import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
// 离线测试桩：假的 St/Clutter/GLib/Main/Settings，只跑扩展的状态机与布局逻辑
let STATE = null;
let LEVEL = "";
const files = {};
const calls = {show: 0, hide: 0, texts: [], chrome: [], repaints: 0, strokes: [], removed: 0};
const SETTINGS = {height: 34, offset: 48, divisor: 34, gate: -50, attack: 0.6, release: 0.22, 'voice-enabled': true};
let settingsCbs = [];

const GLib = {
  PRIORITY_DEFAULT: 0, PRIORITY_DEFAULT_IDLE: 200, SOURCE_CONTINUE: true, SOURCE_REMOVE: false,
  _timers: [],
  get_home_dir() { return "/home/myxcat"; },
  timeout_add(p, ms, cb) { this._timers.push(cb); return this._timers.length; },
  source_remove() {},
  idle_add(p, cb) { cb(); return 1; },
  FileTest: {EXISTS: 1},
  file_test(path) { return Object.hasOwn(files, path); },
  spawn_async(_, argv) { calls.cancel = argv; },
  mkdir_with_parents() { return 0; },
  file_set_contents(path, contents) { files[path] = contents; return true; },
  file_get_contents(path) {
    if (path.endsWith("/session.json")) return [true, new TextEncoder().encode(files[path])];
    if (path && path.endsWith("/level")) {
      if (!LEVEL) return [false, new Uint8Array()];
      return [true, new TextEncoder().encode(LEVEL)];
    }
    if (STATE === null) return [false, new Uint8Array()];
    return [true, new TextEncoder().encode(STATE)];
  },
  get_monotonic_time() { return Date.now() * 1000; },
};
const Clutter = {ActorAlign: {CENTER: 2}, AnimationMode: {EASE_OUT_QUAD: 1, EASE_IN_QUAD: 2}};

class Label {
  constructor(p = {}) { this.kind = "label"; this.text = p.text || ""; this.style = p.style; this.y_align = p.y_align; }
  set_text(t) { this.text = t; calls.texts.push(t); if (this._parent) this._parent.relayout(); }
}
class Box {
  constructor(p = {}) { this.kind = "box"; this.visible = !!p.visible; this.opacity = 0; this.children = []; this._h = {}; this.w = 120; this.h = 40; this.pos = null; }
  add_child(c) { c._parent = this; this.children.push(c); this.relayout(); }
  connect(sig, cb) { this._h[sig] = cb; }
  relayout() {
    if (this._h['notify::width']) this._h['notify::width'](this);
    if (this._h['notify::height']) this._h['notify::height'](this);
  }
  show() { if (!this.visible) { this.visible = true; calls.show++; } }
  hide() { if (this.visible) { this.visible = false; calls.hide++; } }
  ease(p) { this.opacity = p.opacity; if (p.onComplete) p.onComplete(); }
  get_preferred_width() { return [this.w, this.w]; }
  get_preferred_height() { return [this.h, this.h]; }
  set_position(x, y) { this.pos = [x, y]; }
  destroy() {}
}
function makeCr() {
  let cur = null;
  return {
    save() {}, restore() {}, setOperator() {}, paint() {},
    setSourceRGBA() {}, setLineWidth() {}, setLineCap() {}, setLineJoin() {},
    moveTo(x, y) { cur = {move: [x, y], line: null}; },
    lineTo(x, y) { if (cur) cur.line = [x, y]; },
    curveTo() {}, rectangle() {}, fill() {},
    stroke() { if (cur) calls.strokes.push(cur); cur = null; },
  };
}
class DrawingArea {
  constructor(p = {}) { this.kind = "wave"; this.width = p.width; this.height = p.height; this.visible = true; this.y_align = p.y_align; this._h = {}; }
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
}};

const Extension = class {
  getSettings() {
    return {
      get_int: k => SETTINGS[k],
      get_double: k => SETTINGS[k],
      get_boolean: k => SETTINGS[k],
      connect: (sig, cb) => { settingsCbs.push(cb); return 1; },
      disconnect: () => { settingsCbs = []; },
    };
  }
};
function logError(e) { console.log("logError:", e && e.message); }

const source = readFileSync(new URL('../extension/asr-osd@local/extension.js', import.meta.url), 'utf8');
const body = source.replace(/^import .*;$/gm, '').replace('export default class', 'class');
const AsrOsd = eval(body + '\nAsrOsd');

// ---- 驱动 ----
const ext = new AsrOsd();
const t0 = Math.floor(Date.now() / 1000);
const tick = () => ext._tick();
const fireSettings = () => settingsCbs.slice().forEach(cb => cb());
const ENABLED = "/dev/shm/asr-voice/enabled";

ext.enable();
console.log("注册方式:", calls.chrome[0] && calls.chrome[0].fn, "| 参数合法:", !!calls.chrome[0]);
console.log("启用后 enabled 文件 =", JSON.stringify(files[ENABLED]));
console.log("垂直对齐 wave/label =", ext._wave.y_align, "/", ext._label.y_align, "（2 = CENTER）");
console.log("波形初始高度 =", ext._wave.height, "（设置里是", SETTINGS.height, "）");

// 录音中：居中
STATE = "recording\t" + t0;
tick();
console.log("首次显示位置 =", ext._box.pos, "（1920 宽、120 宽 → x 应为 900）");
ext._box.w = 260; ext._box.relayout();
console.log("文字变宽到 260 后 =", ext._box.pos, "（应 x=830，自适应重排）");

// 开关：设置里关闭 → 文件变 0
const sessionId = "a".repeat(32);
files["/dev/shm/asr-voice/session.json"] = JSON.stringify({id: sessionId, phase: "recording"});
SETTINGS['voice-enabled'] = false; fireSettings();
assert.deepEqual(calls.cancel.slice(1), ["cancel", sessionId]);
assert.equal(files[ENABLED], "0");
console.log("关闭设置开关后 enabled =", JSON.stringify(files[ENABLED]));
SETTINGS['voice-enabled'] = true; fireSettings();
console.log("重新打开后 enabled =", JSON.stringify(files[ENABLED]));

// 参数热改
SETTINGS.height = 48; fireSettings();
console.log("设置 height=48 后波形高 =", ext._wave.height);

// 波形按设置计算
LEVEL = [-120, -50, -40, -30, -20, -10].map(v => v.toFixed(1)).join(",");
calls.strokes.length = 0;
for (let i = 0; i < 8; i++) tick();
const last6 = calls.strokes.slice(-6);
const hs = last6.map(s => Math.round(Math.abs(s.line[1] - s.move[1]) * 10) / 10);
console.log("柱高 =", hs, "| 递增 =", hs.every((v, i, a) => i === 0 || v >= a[i - 1]));
console.log("以中心线对称 =", last6.every(s => Math.abs((s.move[1] + s.line[1]) / 2 - ext._wave.height / 2) < 0.01));

// 完成态淡出 + 不重弹
STATE = "done\t12\t999"; tick();
const key1 = ext._lastKey;
assert.equal(ext._label.text, "识别完成 12 字");
console.log("完成态显示 =", ext._box.visible, "| key =", key1);
ext._box.visible = false;   // 模拟淡出结束
tick();
console.log("残留 done 不重弹 =", ext._box.visible === false);

// 停用
ext.disable();
console.log("停用后 enabled =", JSON.stringify(files[ENABLED]), "| removeChrome =", calls.removed);
