-- asr_voice.lua —— Rime 处理器：按住 F9 说话，松开用 DeepSeek ASR 转文字上屏
-- 依赖: ~/.local/bin/asr-voice（helper），见 ~/project/rime-voice-asr/
-- 装法: 把本文件放到 ~/.config/ibus/rime/lua/，并在 <schema>.custom.yaml 里
--       patch "engine/processors/@before 0": lua_processor@*asr_voice

local kAccepted = 1
local kNoop = 2

local HOME = os.getenv("HOME") or ""
local BIN = HOME .. "/.local/bin/asr-voice"
local OUTF = "/dev/shm/asr-voice/last.out"
local ENABLED = "/dev/shm/asr-voice/enabled"
local LOGF = "/dev/shm/asr_voice.log"
local LOG_MAX = 512 * 1024      -- 日志超过 512KB 就清空重来（/dev/shm 是内存）
local STOP_TIMEOUT = 15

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

local function read_result()
  local f = io.open(OUTF, "r")
  if not f then
    return nil, nil
  end
  local data = f:read("*a") or ""
  f:close()
  data = data:gsub("\n$", "")
  local status, text = data:match("^([^\n]*)\n(.*)$")
  if not status then
    return data, ""
  end
  return status, text
end

function M.init(env)
  log("init, bin=" .. BIN)
end

function M.func(key, env)
  local repr = key:repr() or ""

  -- 按下 F9：后台起录音，立刻返回，不阻塞输入法
  if repr == "F9" then
    if not voice_enabled() then
      return kNoop          -- 扩展被停用/开关关闭：F9 透传给应用
    end
    os.execute(BIN .. " start >/dev/null 2>&1 &")
    log("press -> start")
    return kAccepted
  end

  -- 松开 F9：等识别结果（1~2 秒），原生提交上屏
  if repr == "Release+F9" then
    if not voice_enabled() then
      return kNoop
    end
    os.execute("timeout " .. STOP_TIMEOUT .. " " .. BIN .. " stop >/dev/null 2>&1")
    local status, text = read_result()
    if status == "ok" and text and text ~= "" then
      env.engine:commit_text(text)
      log("commit " .. tostring(#text) .. " chars")
    elseif status == "cancelled" then
      log("cancelled")
    elseif status and status:find("录音太短") then
      -- 手抖点了 F9 就直接松开：静默跳过，别污染正文
      log("skip: " .. status)
    elseif status and status:sub(1, 4) == "err:" then
      local reason = status:sub(6):gsub("^%s+", "")
      if #reason > 40 then
        reason = reason:sub(1, 40) .. "…"
      end
      env.engine:commit_text("〔语音失败：" .. reason .. "〕")
      log("fail: " .. status)
    else
      log("no result")
    end
    return kAccepted
  end

  return kNoop
end

return M
