-- asr_voice.lua —— Rime 处理器：按住快捷键（默认 F9）说话，松开用 DeepSeek ASR 转文字上屏
-- 依赖: ~/.local/bin/asr-voice（helper），见项目 README
-- 装法: 把本文件放到 ~/.config/ibus/rime/lua/，并在 <schema>.custom.yaml 里
--       patch "engine/processors/@before 0": lua_processor@*asr_voice

local kAccepted = 1
local kNoop = 2

local HOME = os.getenv("HOME") or ""
local XDG_CFG = os.getenv("XDG_CONFIG_HOME")
local CFG_BASE = (XDG_CFG and XDG_CFG ~= "") and XDG_CFG or (HOME .. "/.config")
local BIN = HOME .. "/.local/bin/asr-voice"
local HELPER = "'" .. BIN:gsub("'", "'\\''") .. "'"
local ENABLED = "/dev/shm/asr-voice/enabled"
local STATEF = "/dev/shm/asr-voice/state"
local HOTKEY_RUN = "/dev/shm/asr-voice/hotkey"
local HOTKEY_CFG = CFG_BASE .. "/deepseek-asr/hotkey"
local LEARN_RIME = "/dev/shm/asr-voice/learn_rime"
local CONTEXTF = "/dev/shm/asr-voice/context"
local LEARN_QUEUE = "/dev/shm/asr-voice/learn_queue.jsonl"
local LEARN_QUEUE_MAX = 64 * 1024
local VOICE_EDIT_WINDOW = 15
local LOGF = "/dev/shm/asr_voice.log"
local LOG_MAX = 512 * 1024      -- 日志超过 512KB 就清空重来（/dev/shm 是内存）
local START_TIMEOUT = 3
local STOP_TIMEOUT = 20

local VALID_HOTKEYS = {
  F8 = true,
  F9 = true,
  F10 = true,
  F11 = true,
  F12 = true,
  Pause = true,
  Scroll_Lock = true,
}

local M = {}

-- 模块级状态：跨 Rime 上下文共享，避免按住快捷键期间切窗口/切上下文后松手漏掉 stop
local active = {
  down = false,
  sid = nil,
  owner = nil,
  key = nil,
  repeat_sec = 0,
  short_streak = 0,
  cancelled = false,
  throttled = false,
}

local cached_hotkey = "F9"
local hotkey_checked_at = -1
local cached_learn = false
local learn_checked_at = -1
local committing_voice = false
local voice_ctx = {
  text = "",
  ts = 0,
  backspaces = 0,
}

local function read_trimmed(path)
  local f = io.open(path, "r")
  if not f then
    return nil
  end
  local v = (f:read("*a") or ""):gsub("%s+", "")
  f:close()
  return v
end

local function get_hotkey()
  local now = os.time()
  if now ~= hotkey_checked_at then
    hotkey_checked_at = now
    local k = read_trimmed(HOTKEY_RUN)
    if not k or k == "" then
      k = read_trimmed(HOTKEY_CFG)
    end
    if k and VALID_HOTKEYS[k] then
      cached_hotkey = k
    else
      cached_hotkey = "F9"
    end
  end
  return cached_hotkey
end

-- 总开关由 GNOME 扩展 asr-osd 维护：扩展启用且设置里打开才写 "1"
local function voice_enabled()
  return read_trimmed(ENABLED) == "1"
end

local function rime_learn_enabled()
  local now = os.time()
  if now ~= learn_checked_at then
    learn_checked_at = now
    cached_learn = read_trimmed(LEARN_RIME) == "1"
  end
  return cached_learn
end

local function read_app_id()
  local f = io.open(CONTEXTF, "r")
  if not f then
    return ""
  end
  local line = f:read("*l") or ""
  f:close()
  local app_id = line:match("^([^\t\r\n]+)") or ""
  if #app_id > 48 then
    app_id = app_id:sub(1, 48)
  end
  return app_id
end

local function json_escape(s)
  return (s:gsub('[\\"\b\f\n\r\t]', {
    ["\\"] = "\\\\",
    ['"'] = '\\"',
    ["\b"] = "\\b",
    ["\f"] = "\\f",
    ["\n"] = "\\n",
    ["\r"] = "\\r",
    ["\t"] = "\\t",
  }):gsub("[%c]", function(c)
    return string.format("\\u%04x", string.byte(c))
  end))
end

local function utf8_prefix(s, max_bytes)
  if #s <= max_bytes then
    return s
  end
  local i = max_bytes
  while i > 0 and string.byte(s, i) >= 0x80 and string.byte(s, i) < 0xC0 do
    i = i - 1
  end
  if i > 0 and string.byte(s, i) >= 0xC0 then
    i = i - 1
  end
  return s:sub(1, i)
end

local function is_valid_commit_text(text)
  if not text or #text < 2 or #text > 48 then
    return false
  end
  if text:find("[%s%c]") then
    return false
  end
  if text:match("^%d+$") or text:match("^[%p]+$") then
    return false
  end
  return true
end

local function append_learn_event(text)
  local rf = io.open(LEARN_QUEUE, "r")
  local oversize = false
  if rf then
    local size = rf:seek("end") or 0
    rf:close()
    oversize = size > LEARN_QUEUE_MAX
  end
  local f = io.open(LEARN_QUEUE, oversize and "w" or "a")
  if not f then
    return
  end
  local now = os.time()
  local after_voice = voice_ctx.ts > 0 and (now - voice_ctx.ts) <= VOICE_EDIT_WINDOW
  local app_id = read_app_id()
  local line = string.format(
    '{"term":"%s","ts":%d,"after_voice":%s,"voice_text":"%s","backspaces":%d,"app_id":"%s"}\n',
    json_escape(text),
    now,
    after_voice and "true" or "false",
    after_voice and json_escape(utf8_prefix(voice_ctx.text, 300)) or "",
    after_voice and voice_ctx.backspaces or 0,
    json_escape(app_id)
  )
  f:write(line)
  f:close()
end

local function is_recording_state()
  local f = io.open(STATEF, "r")
  if not f then
    return false
  end
  local line = f:read("*l") or ""
  f:close()
  return line:sub(1, 10) == "recording\t" or line == "recording"
end

local function log(s)
  local f = io.open(LOGF, "a")
  if not f then
    return
  end
  local size = f:seek("end") or 0
  if size > LOG_MAX then
    f:close()
    f = io.open(LOGF, "w")
    if not f then
      return
    end
  end
  f:write(os.date("%H:%M:%S ") .. s .. "\n")
  f:close()
end

local function command(args, timeout_sec)
  local prefix = timeout_sec and ("timeout " .. tostring(timeout_sec) .. " ") or ""
  local pipe = io.popen(prefix .. HELPER .. " " .. args .. " 2>/dev/null", "r")
  if not pipe then return "" end
  local data = pipe:read("*a") or ""
  pipe:close()
  return data:gsub("\n$", "")
end

local function escape_pat(s)
  return s:gsub("([^%w])", "%%%1")
end

local function is_trigger_press(repr, keyname)
  return repr == keyname or repr == ("Lock+" .. keyname)
end

local function is_trigger_release(repr, keyname)
  local esc = escape_pat(keyname)
  return repr == ("Release+" .. keyname) or repr:match("^Release%+.+%+" .. esc .. "$") ~= nil
end

local function is_escape_press(repr)
  return repr == "Escape" or repr == "Lock+Escape"
end

local function stop_and_commit(sid, env)
  local args = sid and ("stop " .. sid) or "stop"
  local result = command(args, STOP_TIMEOUT)
  local text = result:match("^ok\n(.+)$")
  if text then
    if voice_enabled() then
      active.short_streak = 0
      active.throttled = false
      committing_voice = true
      local ok, err = pcall(function()
        env.engine:commit_text(text)
      end)
      committing_voice = false
      if not ok then
        error(err)
      end
      voice_ctx.text = text
      voice_ctx.ts = os.time()
      voice_ctx.backspaces = 0
      log("commit bytes=" .. #text)
    else
      log("drop disabled bytes=" .. #text)
    end
    return
  end
  local summary = result == "" and "timeout/empty" or result:gsub("[\r\n]+", " "):sub(1, 120)
  log("stop result=" .. summary)
  if result:find("录音太短", 1, true) then
    local now = os.time()
    if now - active.repeat_sec <= 1 then
      active.short_streak = active.short_streak + 1
    else
      active.short_streak = 1
    end
    active.repeat_sec = now
  else
    active.short_streak = 0
    active.throttled = false
  end
end

function M.func(key, env)
  local repr = key:repr() or ""
  local trigger = get_hotkey()

  if repr == "BackSpace" and rime_learn_enabled() then
    local now = os.time()
    if voice_ctx.ts > 0 and (now - voice_ctx.ts) <= VOICE_EDIT_WINDOW then
      voice_ctx.backspaces = voice_ctx.backspaces + 1
    end
  end

  if is_escape_press(repr) then
    if active.down then
      if not active.cancelled then
        local sid = active.sid
        active.sid = nil
        active.cancelled = true
        if sid then
          command("cancel " .. sid, START_TIMEOUT)
          log("cancel esc sid=" .. sid)
        elseif is_recording_state() then
          command("cancel", START_TIMEOUT)
          log("cancel esc fallback")
        end
      end
      return kAccepted
    elseif is_recording_state() and voice_enabled() then
      command("cancel", START_TIMEOUT)
      log("cancel esc state")
      return kAccepted
    end
    return kNoop
  end

  if is_trigger_press(repr, trigger) then
    if active.down then return kAccepted end
    if not voice_enabled() then return kNoop end
    -- XWayland 等场景长按可能连发 Release / Press 对，短时间连续多次"录音太短"时限流，防止拉起进程风暴卡死输入法
    local now = os.time()
    if active.short_streak >= 3 and now - active.repeat_sec <= 1 then
      active.repeat_sec = now
      if not active.throttled then
        active.throttled = true
        log("throttle short_streak=" .. tostring(active.short_streak))
      end
      return kAccepted
    end
    active.throttled = false
    active.cancelled = false
    active.down = true
    active.owner = env
    active.key = trigger
    local raw = command("start --session", START_TIMEOUT)
    active.sid = raw:match("^([0-9a-f]+)$")
    if not active.sid then
      log("start failed key=" .. trigger .. " out=" .. raw:gsub("[\r\n]+", " "):sub(1, 80))
    end
    return kAccepted
  end

  local release_key = active.key or trigger
  if is_trigger_release(repr, release_key) then
    if active.down then
      local sid = active.sid
      local was_cancelled = active.cancelled
      active.down, active.sid, active.owner, active.key, active.cancelled = false, nil, nil, nil, false
      if was_cancelled then
        return kAccepted
      end
      if sid or is_recording_state() then
        if voice_enabled() then
          stop_and_commit(sid, env)
        else
          command(sid and ("cancel " .. sid) or "cancel", START_TIMEOUT)
          log("cancel disabled sid=" .. tostring(sid))
        end
      end
      return kAccepted
    elseif is_recording_state() and voice_enabled() then
      -- 兜底：若此前遗漏了按下状态或外部残留录音，松开快捷键仍能结束录音并关闭浮窗
      stop_and_commit(nil, env)
      return kAccepted
    end
  end
  return kNoop
end

function M.init(env)
  local ctx = env and env.engine and env.engine.context
  if ctx and ctx.commit_notifier and ctx.commit_notifier.connect then
    env._asr_commit_conn = ctx.commit_notifier:connect(function(c)
      if committing_voice or not rime_learn_enabled() then
        return
      end
      local text = c and c.get_commit_text and c:get_commit_text() or ""
      if is_valid_commit_text(text) then
        append_learn_event(text)
      end
    end)
  end
end

function M.fini(env)
  if env and env._asr_commit_conn then
    pcall(function()
      env._asr_commit_conn:disconnect()
    end)
    env._asr_commit_conn = nil
  end
  if active.owner == env then
    local sid = active.sid
    active.down, active.sid, active.owner, active.key, active.cancelled = false, nil, nil, nil, false
    if sid then
      command("cancel " .. sid, START_TIMEOUT)
      log("cancel fini sid=" .. sid)
    end
  end
end

return M
