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
local LOGF = "/dev/shm/asr_voice.log"
local LOG_MAX = 512 * 1024      -- 日志超过 512KB 就清空重来（/dev/shm 是内存）


local M = {}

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

local function command(args)
  local pipe = io.popen(HELPER .. " " .. args .. " 2>/dev/null", "r")
  if not pipe then return "" end
  local data = pipe:read("*a") or ""
  pipe:close()
  return data:gsub("\n$", "")
end

function M.func(key, env)
  local repr = key:repr() or ""
  if repr == "F9" then
    if env.asr_down then return kAccepted end
    if not voice_enabled() then return kNoop end
    env.asr_down = true
    env.asr_session = command("start --session"):match("^([0-9a-f]+)$")
    return kAccepted
  end

  if repr == "Release+F9" and env.asr_down then
    local sid = env.asr_session
    env.asr_down, env.asr_session = false, nil
    if sid then
      if voice_enabled() then
        local result = command("stop " .. sid)
        local text = result:match("^ok\n(.+)$")
        if text and voice_enabled() then
          env.engine:commit_text(text)
          log("commit bytes=" .. #text)
        end
      else
        command("cancel " .. sid)
      end
    end
    return kAccepted
  end
  return kNoop
end

function M.fini(env)
  if env.asr_session then command("cancel " .. env.asr_session) end
end

return M
