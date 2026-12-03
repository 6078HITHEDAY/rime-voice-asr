-- asr_voice.lua —— Rime 处理器：按住 F9 说话，松开用 DeepSeek ASR 转文字上屏
-- 依赖: ~/.local/bin/asr-voice（helper），见 ~/project/rime-voice-asr/
-- 装法: 把本文件放到 ~/.config/ibus/rime/lua/，并在 <schema>.custom.yaml 里
--       patch "engine/processors/@before 0": lua_processor@*asr_voice

local kAccepted = 1
local kNoop = 2

local HOME = os.getenv("HOME") or ""
local BIN = HOME .. "/.local/bin/asr-voice"
local HELPER = "'" .. BIN:gsub("'", "'\\''") .. "'"
local ENABLED = "/dev/shm/asr-voice/enabled"
local STATEF = "/dev/shm/asr-voice/state"
local LOGF = "/dev/shm/asr_voice.log"
local LOG_MAX = 512 * 1024      -- 日志超过 512KB 就清空重来（/dev/shm 是内存）
local START_TIMEOUT = 3
local STOP_TIMEOUT = 16


local M = {}

-- 模块级状态：跨 Rime 上下文共享，避免按住 F9 期间切窗口/切上下文后松手漏掉 stop
local active = {
  down = false,
  sid = nil,
  owner = nil,
  repeat_sec = 0,
  short_streak = 0,
}

-- 总开关由 GNOME 扩展 asr-osd 维护：扩展启用且设置里打开才写 "1"
local function voice_enabled()
  local f = io.open(ENABLED, "r")
  if not f then
    return false
  end
  local v = (f:read("*a") or ""):gsub("%s+", "")
  f:close()
  return v == "1"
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

local function is_f9_press(repr)
  return repr == "F9" or repr == "Lock+F9"
end

local function is_f9_release(repr)
  return repr == "Release+F9" or repr:match("^Release%+.+%+F9$") ~= nil
end

local function stop_and_commit(sid, env)
  local args = sid and ("stop " .. sid) or "stop"
  local result = command(args, STOP_TIMEOUT)
  local text = result:match("^ok\n(.+)$")
  if text and voice_enabled() then
    active.short_streak = 0
    env.engine:commit_text(text)
    log("commit bytes=" .. #text)
    return
  end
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
  end
end

function M.func(key, env)
  local repr = key:repr() or ""
  if is_f9_press(repr) then
    if active.down then return kAccepted end
    if not voice_enabled() then return kNoop end
    -- XWayland 等场景长按可能连发 Release+F9 / F9 对，短时间连续多次"录音太短"时限流，防止拉起进程风暴卡死输入法
    local now = os.time()
    if active.short_streak >= 3 and now - active.repeat_sec <= 1 then
      active.repeat_sec = now
      return kAccepted
    end
    active.down = true
    active.owner = env
    active.sid = command("start --session", START_TIMEOUT):match("^([0-9a-f]+)$")
    return kAccepted
  end

  if is_f9_release(repr) then
    if active.down then
      local sid = active.sid
      active.down, active.sid, active.owner = false, nil, nil
      if sid or is_recording_state() then
        if voice_enabled() then
          stop_and_commit(sid, env)
        else
          command(sid and ("cancel " .. sid) or "cancel", START_TIMEOUT)
        end
      end
      return kAccepted
    elseif is_recording_state() and voice_enabled() then
      -- 兜底：若此前遗漏了按下状态或外部残留录音，松开 F9 仍能结束录音并关闭浮窗
      stop_and_commit(nil, env)
      return kAccepted
    end
  end
  return kNoop
end

function M.fini(env)
  if active.owner == env and active.sid then
    local sid = active.sid
    active.down, active.sid, active.owner = false, nil, nil
    command("cancel " .. sid, START_TIMEOUT)
  end
end

return M
