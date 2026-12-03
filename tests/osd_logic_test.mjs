import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
// 离线测试桩：假的 St/Clutter/GLib/Main/Settings，只跑扩展的状态机与布局逻辑
let STATE = null;
let LEVEL = "";
const files = {};
const calls = {show: 0, hide: 0, texts: [], chrome: [], repaints: 0, strokes: [], removed: 0};
const SETTINGS = {height: 34, offset: 48, divisor: 34, gate: -50, attack: 0.6, release: 0.22, 'voice-enabled': true};
let settingsCbs = [];

let NOW_US = Date.now() * 1000;
const Cairo = {Operator: {CLEAR: 0}, LineCap: {ROUND: 1}, LineJoin: {ROUND: 1}};
const monitors = [];
const Gio = {
  FileMonitorFlags: {NONE: 0},
  File: {
    new_for_path(path) {
      return {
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
      };
    },
  },
};
const GLib = {
  PRIORITY_DEFAULT: 0, PRIORITY_DEFAULT_IDLE: 200, SOURCE_CONTINUE: true, SOURCE_REMOVE: false,
  _timers: [],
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
  get_monotonic_time() { return NOW_US; },
};
const Clutter = {ActorAlign: {CENTER: 2}, AnimationMode: {EASE_OUT_QUAD: 1, EASE_IN_QUAD: 2}};

class Label {
  constructor(p = {}) { this.kind = "label"; this.text = p.text || ""; this.style = p.style; this.y_align = p.y_align; }
  set_text(t) { this.text = t; calls.texts.push(t); if (this._parent) this._parent.relayout(); }
}
class Box {
  constructor(p = {}) {
    this.kind = "box"; this.visible = !!p.visible; this.opacity = 0;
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
      // 模拟真实 Clutter 动画：取消旧动画，等待动画完成时再调 onComplete
      this.pendingEase = p;
      return;
    }
    this.opacity = p.opacity;
    if (p.onComplete) p.onComplete();
  }
  finishEase() {
    const p = this.pendingEase;
    this.pendingEase = null;
    if (p) {
      this.opacity = p.opacity;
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
const wave = readFileSync(new URL('../extension/asr-osd@local/wave.js', import.meta.url), 'utf8').replace(/^import .*;$/gm, '').replaceAll('export ', '');
const AsrOsd = eval(wave + body + '\nAsrOsd');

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
// 空闲态有 FileMonitor 时不启 120ms 后台轮询
assert.equal(monitors.length, 1);
assert.equal(ext._timer, 0);

// 录音中：由目录 monitor 事件触发显示并启动 120ms 定时器
STATE = "recording\t" + t0;
monitors[0].fire('state');
assert.ok(ext._timer > 0);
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

// 关键回归 1：160ms 淡出期间被 120ms tick 再次命中 idle，不应打断淡出动画导致浮窗不关
ext._box.deferEase = true;
STATE = `recording\t${t0}\tsid1`;
tick();
ext._box.finishEase();
assert.equal(ext._box.visible, true);
assert.equal(ext._box.opacity, 255);
// 同一秒内重复 tick 不重复调 set_text（避免每 120ms 重排）
const textCountBefore = calls.texts.length;
tick();
tick();
assert.equal(calls.texts.length, textCountBefore);
// 切到 idle：开始淡出，再次 tick 不重复启动 ease，动画结束后必隐藏
ext._box.easeCalls.length = 0;
STATE = "idle";
tick();
tick();
tick();
assert.equal(ext._box.easeCalls.length, 1);
assert.equal(ext._box.visible, true);
ext._box.finishEase();
assert.equal(ext._box.visible, false);

// 关键回归 2：同一秒内 recording -> idle -> recording 必须能重新显示
STATE = `recording\t${t0}\tsid2`;
tick();
ext._box.finishEase();
assert.equal(ext._box.visible, true);

// 关键回归 3：淡出中途再次开始录音，旧的淡出回调不得把新浮窗关掉
STATE = "idle";
tick();
const staleHideEase = ext._box.pendingEase;
STATE = `recording\t${t0}\tsid3`;
tick();
ext._box.finishEase();
if (staleHideEase && staleHideEase.onComplete) staleHideEase.onComplete();
assert.equal(ext._box.visible, true);

// 关键回归 4：transcribing 卡死超过 25 秒自动隐藏
ext._box.deferEase = false;
STATE = `transcribing\t${t0}\tsid3`;
tick();
assert.equal(ext._box.visible, true);
assert.equal(ext._label.text, "正在转换…");
NOW_US += 26 * 1000 * 1000;
tick();
assert.equal(ext._box.visible, false);

// 停用：清理 monitor、timer 与所有实例引用
ext.disable();
console.log("停用后 enabled =", JSON.stringify(files[ENABLED]), "| removeChrome =", calls.removed);
assert.equal(monitors[0].cancelled, true);
assert.equal(monitors[0].disconnected, true);
assert.equal(ext._monitor, null);
assert.equal(ext._timer, 0);
assert.equal(ext._decoder, null);
assert.equal(ext._levels, null);
assert.equal(ext._cfg, null);
// destroy 后再 tick 不应抛错
ext._tick();
