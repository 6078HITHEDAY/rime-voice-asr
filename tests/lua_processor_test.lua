-- 测试 asr_voice.lua：按键去重、跨上下文松手、带修饰键松手、XWayland 连发限流、残留录音兜底、自定义快捷键
local cmds = {}
local logs = {}
local mock_files = {
  ["/dev/shm/asr-voice/enabled"] = "1\n",
  ["/dev/shm/asr-voice/state"] = "idle\n",
  ["/dev/shm/asr-voice/hotkey"] = "F9\n",
  ["/dev/shm/asr-voice/learn_rime"] = "0\n",
  ["/dev/shm/asr-voice/context"] = "code\t1000\n",
}
local mock_responses = {}
local mock_time = 1000

local real_open = io.open
local real_popen = io.popen
local real_time = os.time

io.open = function(path, mode)
  if mode == "r" and mock_files[path] ~= nil then
    local content = mock_files[path]
    return {
      read = function(_, fmt)
        if fmt == "*l" then return (content:match("^([^\n]*)")) end
        return content
      end,
      seek = function() return #content end,
      close = function() end,
    }
  end
  if (mode == "a" or mode == "w") and path == "/dev/shm/asr-voice/learn_queue.jsonl" then
    if mode == "w" then
      mock_files[path] = ""
    end
    return {
      write = function(_, s) mock_files[path] = (mock_files[path] or "") .. s end,
      close = function() end,
    }
  end
  if path == "/dev/shm/asr_voice.log" then
    return {
      seek = function() return 0 end,
      write = function(_, s) table.insert(logs, s) end,
      close = function() end,
    }
  end
  return nil
end

io.popen = function(cmd)
  table.insert(cmds, cmd)
  local resp = table.remove(mock_responses, 1) or ""
  return {
    read = function() return resp end,
    close = function() return true end,
  }
end

os.time = function() return mock_time end

local M = dofile("asr_voice.lua")

local function make_key(r)
  return { repr = function() return r end }
end

local function make_env()
  local commits = {}
  local commit_cb = nil
  local disconnected = false
  local ctx = {
    _committed = "",
    get_commit_text = function(self) return self._committed end,
    commit_notifier = {
      connect = function(_, cb)
        commit_cb = cb
        return {
          disconnect = function()
            disconnected = true
            commit_cb = nil
          end,
        }
      end,
    },
  }
  return {
    commits = commits,
    is_disconnected = function() return disconnected end,
    simulate_rime_commit = function(text)
      ctx._committed = text
      if commit_cb then commit_cb(ctx) end
    end,
    engine = {
      context = ctx,
      commit_text = function(_, text)
        table.insert(commits, text)
        ctx._committed = text
        if commit_cb then commit_cb(ctx) end
      end,
    },
  }
end

-- 1. Ctrl+F9 / Shift+F9 按下应透传 (kNoop = 2)
local envA = make_env()
local envB = make_env()
assert(M.func(make_key("Control+F9"), envA) == 2)
assert(M.func(make_key("Shift+F9"), envA) == 2)
assert(#cmds == 0)

-- 2. 跨上下文松手（envA 按下，envB 松手）且带修饰键，仍应正常 stop 并上屏
local sid1 = string.rep("a", 32)
mock_responses = { sid1 .. "\n", "ok\n你好世界\n" }
assert(M.func(make_key("F9"), envA) == 1)
-- 长按重复 F9 不再重复调用 start
assert(M.func(make_key("F9"), envA) == 1)
assert(#cmds == 1 and cmds[1]:find("start --session", 1, true))
assert(M.func(make_key("Release+Shift+F9"), envB) == 1)
assert(#cmds == 2 and cmds[2]:find("stop " .. sid1, 1, true))
assert(envB.commits[1] == "你好世界")

-- 3. 模拟 XWayland 自动重复风暴：1 秒内连续 10 组 F9 + Release+F9（全为录音太短）
cmds = {}
local sid2 = string.rep("b", 32)
mock_responses = {
  sid2, "err: 录音太短\n\n",
  sid2, "err: 录音太短\n\n",
  sid2, "err: 录音太短\n\n",
  sid2, "err: 录音太短\n\n",
}
for i = 1, 10 do
  assert(M.func(make_key("F9"), envA) == 1)
  M.func(make_key("Release+F9"), envA)
end
assert(#cmds == 6, "expected 6 commands before throttling, got " .. tostring(#cmds))
assert(table.concat(logs, ""):find("throttle short_streak=", 1, true) ~= nil, "expected throttle in log")

-- 2 秒后恢复正常
mock_time = mock_time + 2
cmds = {}
local sid3 = string.rep("c", 32)
mock_responses = { sid3, "ok\n恢复正常\n" }
assert(M.func(make_key("F9"), envA) == 1)
assert(M.func(make_key("Release+F9"), envA) == 1)
assert(#cmds == 2)
assert(envA.commits[1] == "恢复正常")

-- 4. 兜底：若 active.down 未置位但 state 残留 recording，松开 F9 仍会触发 stop 关闭浮窗
cmds = {}
mock_files["/dev/shm/asr-voice/state"] = "recording\t12345\t" .. sid3 .. "\n"
mock_responses = { "err: 录音太短\n\n" }
assert(M.func(make_key("Release+F9"), envB) == 1)
assert(#cmds == 1 and cmds[1]:find(" stop ", 1, true))

-- 5. M.fini 只取消自己持有的会话
cmds = {}
mock_files["/dev/shm/asr-voice/state"] = "idle\n"
mock_time = mock_time + 2
mock_responses = { sid3, "" }
assert(M.func(make_key("F9"), envA) == 1)
M.fini(envB)
assert(#cmds == 1) -- envB 不应取消 envA 的会话
M.fini(envA)
assert(#cmds == 2 and cmds[2]:find("cancel " .. sid3, 1, true))

-- 6. 切换自定义快捷键为 F10 后，F9 透传、F10 触发录音与上屏
cmds = {}
mock_files["/dev/shm/asr-voice/hotkey"] = "F10\n"
mock_time = mock_time + 2
local sid4 = string.rep("d", 32)
mock_responses = { sid4 .. "\n", "ok\n自定义热键\n" }
assert(M.func(make_key("F9"), envA) == 2)
assert(#cmds == 0)
assert(M.func(make_key("F10"), envA) == 1)
assert(M.func(make_key("Release+F10"), envA) == 1)
assert(#cmds == 2)
assert(envA.commits[2] == "自定义热键")

-- 7. 空闲状态按 Escape 透传 (kNoop = 2)；录音中按 Escape 立即取消且后续连发与松手均不触发 stop
assert(M.func(make_key("Escape"), envA) == 2)
cmds = {}
logs = {}
mock_time = mock_time + 2
local sid5 = string.rep("e", 32)
mock_responses = { sid5 .. "\n", "" }
assert(M.func(make_key("F10"), envA) == 1)
assert(M.func(make_key("Escape"), envA) == 1)
assert(#cmds == 2 and cmds[2]:find("cancel " .. sid5, 1, true))
-- 取消后尚未松开 F10 时，重复按下 F10 或再按 Escape 均吞掉且不重复发命令
assert(M.func(make_key("F10"), envA) == 1)
assert(M.func(make_key("Escape"), envA) == 1)
assert(#cmds == 2)
-- 最终松开 F10 仅消费按键，不触发 stop
assert(M.func(make_key("Release+F10"), envA) == 1)
assert(#cmds == 2)

-- 8. 残留 recording 状态时按 Escape 兜底取消
cmds = {}
mock_files["/dev/shm/asr-voice/state"] = "recording\t12345\t" .. sid5 .. "\n"
mock_responses = { "" }
assert(M.func(make_key("Escape"), envB) == 1)
assert(#cmds == 1 and cmds[1]:find("cancel", 1, true))
mock_files["/dev/shm/asr-voice/state"] = "idle\n"

-- 9. 失败日志写入 /dev/shm/asr_voice.log
logs = {}
mock_time = mock_time + 2
mock_responses = { "" }
assert(M.func(make_key("F10"), envA) == 1)
assert(M.func(make_key("Release+F10"), envA) == 1)
assert(table.concat(logs, ""):find("start failed", 1, true), "expected start failed in log")

logs = {}
mock_time = mock_time + 2
local sid6 = string.rep("f", 32)
mock_responses = { sid6 .. "\n", "err: 识别超时\n\n" }
assert(M.func(make_key("F10"), envA) == 1)
assert(M.func(make_key("Release+F10"), envA) == 1)
assert(table.concat(logs, ""):find("stop result=err: 识别超时", 1, true), "expected stop result in log")

-- 10. Rime commit_notifier 学习队列：开关关闭时不写入，开启后记录打字与语音后退格改错
local envL = make_env()
M.init(envL)
envL.simulate_rime_commit("万象")
assert(mock_files["/dev/shm/asr-voice/learn_queue.jsonl"] == nil, "learn_rime=0 时不应写入队列")

mock_files["/dev/shm/asr-voice/learn_rime"] = "1\n"
mock_time = mock_time + 2
local sid7 = string.rep("1", 32)
mock_responses = { sid7 .. "\n", "ok\n帮我看下万向\n" }
assert(M.func(make_key("F10"), envL) == 1)
assert(M.func(make_key("Release+F10"), envL) == 1)
-- 语音自身上屏不得自循环入队
assert(mock_files["/dev/shm/asr-voice/learn_queue.jsonl"] == nil)

-- 15 秒内按 BackSpace 两次应透传 (kNoop=2)，随后 Rime 补打记为 after_voice=true
assert(M.func(make_key("BackSpace"), envL) == 2)
assert(M.func(make_key("BackSpace"), envL) == 2)
envL.simulate_rime_commit("万象")
local q1 = mock_files["/dev/shm/asr-voice/learn_queue.jsonl"] or ""
assert(q1:find('"term":"万象"', 1, true) ~= nil)
assert(q1:find('"after_voice":true', 1, true) ~= nil)
assert(q1:find('"backspaces":2', 1, true) ~= nil)
assert(q1:find('"app_id":"code"', 1, true) ~= nil)

-- 过滤纯数字、空白、单字节
envL.simulate_rime_commit("12345")
envL.simulate_rime_commit("a")
envL.simulate_rime_commit("hi there")
assert(mock_files["/dev/shm/asr-voice/learn_queue.jsonl"] == q1)

-- 超过 15 秒后普通打字记为 after_voice=false
mock_time = mock_time + 20
envL.simulate_rime_commit("PipeWire")
local q2 = mock_files["/dev/shm/asr-voice/learn_queue.jsonl"] or ""
assert(q2:find('"term":"PipeWire"', 1, true) ~= nil)
assert(q2:find('"after_voice":false', 1, true) ~= nil)

M.fini(envL)
assert(envL.is_disconnected() == true)

io.open, io.popen, os.time = real_open, real_popen, real_time
print("lua_processor_test: ALL OK")
