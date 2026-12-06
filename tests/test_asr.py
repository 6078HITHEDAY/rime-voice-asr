import contextlib
import io
import json
import os
import runpy
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "asr-voice"


class AsrTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.api = runpy.run_path(str(SOURCE))["main"].__globals__
        self.api.update(
            RUNDIR=self.temp.name,
            SESSION=self.root / "session.json",
            OUTF=str(self.root / "last.out"),
            STATEF=str(self.root / "state"),
            LEVELF=str(self.root / "level"),
            CONFIG=self.root,
            LOGDIR=str(self.root / "state_dir"),
            LOGF=str(self.root / "state_dir/asr-voice.log"),
            DATADIR=self.root / "data",
            DICTS_DIR=self.root / "data/dicts",
            LEXICON_DB=self.root / "data/lexicon.db",
            ADAPTIVE_DB=None,
            log=lambda _: None,
        )

    def test_text_modes_and_vocabulary(self):
        entries = [
            {"term": "C++", "aliases": ["西加加"]},
            {"term": "PipeWire", "aliases": ["派", "派普"]},
            {"term": "Wanxiang", "aliases": []},
        ]
        (self.root / "vocabulary.json").write_text(json.dumps(entries))
        text = "派普，西加加！3.14 example.org，yes,no。"
        for mode, expected in [
            ("full", "PipeWire，C++！3.14 example.org，yes,no。"),
            ("comma", "PipeWire，C++3.14 example.org，yes,no"),
            ("none", "PipeWireC++3.14 example.org yes no"),
        ]:
            (self.root / "punctuation").write_text(mode)
            self.assertEqual(self.api["clean_text"](text, self.api["load_preferences"]()), expected)
        self.assertEqual(self.api["clean_text"]("？！", ("none", {})), "")
        self.assertEqual(self.api["clean_text"]("scatter cat", ("full", {"cat": "CAT"})), "scatter CAT")
        self.assertEqual(self.api["load_vocabulary_terms"](), ["C++", "PipeWire", "Wanxiang"])
        entries[0]["aliases"].append("派")
        (self.root / "vocabulary.json").write_text(json.dumps(entries))
        self.assertEqual(self.api["load_preferences"](), ("none", {}))

    def test_recording_commands(self):
        # Spawn the real CLI and daemon with private runtime files and deterministic audio.
        wrapper = self.root / "helper"
        wrapper.write_text(f"""import os, runpy, sys, time
from pathlib import Path
api = runpy.run_path({str(SOURCE)!r})['main'].__globals__
root = Path(__file__).parent
def recognize(*args):
    (root / 'upload').touch()
    while (root / 'delay').exists():
        time.sleep(.01)
    return 'ok', '结果'
api.update(__file__=__file__, RUNDIR=str(root), SESSION=root/'session.json',
           OUTF=str(root/'last.out'), STATEF=str(root/'state'), LEVELF=str(root/'level'),
           CONFIG=root, LOGDIR=str(root/'state_dir'), DATADIR=root/'data',
           DICTS_DIR=root/'data/dicts', LEXICON_DB=root/'data/lexicon.db',
           WAIT_SECONDS=1, transcribe=recognize, log=lambda _: None)
sys.exit(api['main'](sys.argv))
""")
        microphone = self.root / "pw-cat"
        microphone.write_text("""#!/usr/bin/python3
import sys, time
from pathlib import Path
if Path(__file__).with_name('speak').exists():
    sys.stdout.buffer.write(bytes(16000) + b'\\xff\\x30' * 8000 + bytes(110000))
    sys.stdout.buffer.flush()
time.sleep(8)
""")
        microphone.chmod(0o755)
        env = dict(os.environ, PATH=str(self.root) + os.pathsep + os.environ["PATH"])

        def run(*args):
            return subprocess.run([sys.executable, str(wrapper), *args], env=env,
                                  capture_output=True, text=True, timeout=5, check=False)

        def wait_for(predicate):
            deadline = time.monotonic() + 4
            while not predicate():
                self.assertLess(time.monotonic(), deadline)
                time.sleep(.02)

        sid = run("start", "--session").stdout.strip()
        self.assertRegex(sid, "^[0-9a-f]{32}$")
        self.assertEqual(run("start", "--session").returncode, 1)
        self.assertIn("录音太短", run("stop", sid).stdout)

        (self.root / "speak").touch()
        sid = run("start", "--session").stdout.strip()
        wait_for(lambda: self.api["session"]()["phase"] == "ready")
        self.assertEqual(run("stop", sid).stdout, "ok\n结果\n")
        self.assertEqual(run("stop", sid).returncode, 1)

        (self.root / "delay").touch()
        (self.root / "upload").unlink()
        sid = run("start", "--session").stdout.strip()
        wait_for((self.root / "upload").exists)
        self.assertIn("识别超时", run("stop", sid).stdout)
        (self.root / "speak").unlink()
        next_sid = run("start", "--session").stdout.strip()
        (self.root / "delay").unlink()
        self.assertEqual(run("cancel", next_sid).returncode, 0)
        self.assertEqual(run("stop", next_sid).stdout, "cancelled\n\n")
        self.assertEqual((self.root / "last.out").read_text(), "cancelled\n\n")

    def test_audio_upload(self):
        path = self.root / "stereo.wav"
        with wave.open(str(path), "wb") as stream:
            stream.setparams((2, 2, 44100, 0, "NONE", ""))
            stream.writeframes(bytes(44100 * 4))
        self.assertEqual(self.api["read_audio"](path), (path.read_bytes(), "wav"))
        def upload(req, timeout):
            self.assertIn(path.read_bytes(), req.data)
            return io.BytesIO(b'{"text":"ok"}')
        self.api["read_config"] = lambda: "test"
        with patch("urllib.request.urlopen", upload), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(self.api["cmd_transcribe"](path), 0)
        raw = self.root / "sample.pcm"
        raw.write_bytes(bytes(32000))
        self.assertEqual(self.api["read_audio"](raw)[0], self.api["wav_wrap"](raw.read_bytes()))
        path.write_bytes(path.read_bytes()[:-8])
        with self.assertRaises(ValueError):
            self.api["read_audio"](path)
        for size in [32000 * 121, self.api["MAX_BYTES"] + 1]:
            raw.write_bytes(bytes(size))
            with self.assertRaises(ValueError):
                self.api["read_audio"](raw)

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires FFmpeg")
    def test_ogg(self):
        path = self.root / "sample.ogg"
        subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc",
                        "-t", "1", "-c:a", "libopus", str(path)], check=True)
        self.assertEqual(self.api["read_audio"](path), (path.read_bytes(), "ogg"))

    def stop(self, sid):
        with contextlib.redirect_stdout(io.StringIO()) as output:
            rc = self.api["cmd_stop"](sid)
        return rc, output.getvalue()

    def test_late_release_claims_once(self):
        self.api["save"]({"id": "a" * 32}, activate=True)
        self.api["finish"]({"id": "a" * 32}, "ok", "测试")
        self.assertEqual(self.stop("a" * 32), (0, "ok\n测试\n"))
        self.assertEqual(self.stop("a" * 32)[0], 1)

    def test_overlapping_results_are_claimed_by_session(self):
        first = {"id": "a" * 32, "phase": "transcribing"}
        second = {"id": "b" * 32, "phase": "recording"}
        for record in (first, second):
            self.api["save"](record, activate=True)
        self.api["finish"](second, "ok", "第二段")
        self.api["finish"](first, "ok", "第一段")
        self.assertEqual((self.root / "last.out").read_text(), "ok\n第二段\n")
        self.assertEqual(self.stop(first["id"]), (0, "ok\n第一段\n"))
        self.assertEqual(self.stop(second["id"]), (0, "ok\n第二段\n"))

    def test_cancel_timeout_and_stale_release(self):
        self.api["save"]({"id": "b" * 32, "phase": "transcribing", "deadline": time.monotonic() - 1}, activate=True)
        self.assertEqual(self.stop("a" * 32)[0], 1)
        self.assertEqual(self.stop("b" * 32), (1, "err: 识别超时\n\n"))
        self.api["save"]({"id": "c" * 32, "phase": "recording"}, activate=True)
        self.api["cmd_cancel"]("b" * 32)
        self.assertEqual(self.api["session"]()["phase"], "recording")
        self.api["cmd_cancel"]("c" * 32)
        self.assertEqual(self.stop("c" * 32), (0, "cancelled\n\n"))

    def test_dead_daemon_fails_fast(self):
        dead = subprocess.Popen([sys.executable, "-c", "pass"])
        dead.wait()
        sid = "d" * 32
        self.api["save"]({"id": sid, "phase": "transcribing", "pid": dead.pid}, activate=True)
        started = time.monotonic()
        rc, out = self.stop(sid)
        self.assertEqual(rc, 1)
        self.assertIn("录音进程意外退出", out)
        self.assertLess(time.monotonic() - started, 1.0)
        self.assertTrue((self.root / "state").read_text().startswith("error\t"))

    def test_high_noise_floor_still_triggers_silence_end(self):
        # 模拟 -19 dBFS 高底噪环境下说话（约 -3 dBFS）后再恢复底噪，静音收尾必须能正常触发
        wrapper = self.root / "helper_noisy"
        wrapper.write_text(f"""import runpy, sys
from pathlib import Path
api = runpy.run_path({str(SOURCE)!r})['main'].__globals__
root = Path(__file__).parent
api.update(__file__=__file__, RUNDIR=str(root), SESSION=root/'session.json',
           OUTF=str(root/'last.out'), STATEF=str(root/'state'), LEVELF=str(root/'level'),
           CONFIG=root, LOGDIR=str(root/'state_dir'), DATADIR=root/'data',
           DICTS_DIR=root/'data/dicts', LEXICON_DB=root/'data/lexicon.db',
           WAIT_SECONDS=2, transcribe=lambda *a: ('ok', '高底噪测试'), log=lambda _: None)
sys.exit(api['main'](sys.argv))
""")
        microphone = self.root / "pw-cat"
        microphone.write_text("""#!/usr/bin/python3
import struct, sys, time
# 0.5s -19 dBFS 底噪 (amp=3670) + 0.5s -3 dBFS 人声 (amp=23000) + 3.4s -19 dBFS 底噪
noise = struct.pack('<h', 3670)
speech = struct.pack('<h', 23000)
sys.stdout.buffer.write(noise * 8000 + speech * 8000 + noise * 55000)
sys.stdout.buffer.flush()
time.sleep(8)
""")
        microphone.chmod(0o755)
        env = dict(os.environ, PATH=str(self.root) + os.pathsep + os.environ["PATH"])

        def run(*args):
            return subprocess.run([sys.executable, str(wrapper), *args], env=env,
                                  capture_output=True, text=True, timeout=5, check=False)

        sid = run("start", "--session").stdout.strip()
        self.assertRegex(sid, "^[0-9a-f]{32}$")
        state_line = (self.root / "state").read_text().strip()
        self.assertTrue(state_line.startswith("recording\t") and state_line.endswith("\t" + sid))
        deadline = time.monotonic() + 4
        while self.api["session"](sid).get("phase") != "ready":
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.02)
        self.assertEqual(run("stop", sid).stdout, "ok\n高底噪测试\n")

    def test_read_config_prefers_keyring_and_falls_back(self):
        cfg = self.root / "config"
        cfg.write_text('DEEPSEEK_API_KEY="sk-file-456"\n')
        seen = []

        def fake_run(cmd, **kwargs):
            seen.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, stdout="sk-keyring-123\n", stderr="")

        with patch("shutil.which", return_value="/usr/bin/secret-tool"), \
             patch("subprocess.run", side_effect=fake_run):
            self.assertEqual(self.api["read_config_with_source"](), ("sk-keyring-123", "keyring"))
        self.assertEqual(seen[0], ["secret-tool", "lookup", "service", "deepseek-asr", "account", "api-key"])

        not_found = subprocess.CompletedProcess([], 1, stdout="", stderr="")
        with patch("shutil.which", return_value="/usr/bin/secret-tool"), \
             patch("subprocess.run", return_value=not_found):
            self.assertEqual(self.api["read_config_with_source"](), ("sk-file-456", "config"))

        cfg.unlink()
        with patch("shutil.which", return_value="/usr/bin/secret-tool"), \
             patch("subprocess.run", side_effect=subprocess.TimeoutExpired("secret-tool", 2)), \
             patch.dict(os.environ, {"DEEPSEEK_API_KEY": "sk-env-789"}):
            self.assertEqual(self.api["read_config_with_source"](), ("sk-env-789", "env"))

    def test_polish_text_flash_and_fallbacks(self):
        captured = []

        def fake_urlopen(req, timeout):
            captured.append((req.full_url, json.loads(req.data.decode("utf-8")), timeout))
            return io.BytesIO(json.dumps({
                "choices": [{"message": {"content": "请把分支合并一下。"}}]
            }).encode("utf-8"))

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            out, used, _, err = self.api["polish_text"](
                "嗯那个你把合分支合并一下",
                "light",
                "偏向技术文档",
                ["PipeWire", "万象拼音"],
                time.monotonic() + 10,
                key="sk-test",
            )
        self.assertTrue(used)
        self.assertEqual(err, "")
        self.assertEqual(out, "请把分支合并一下。")
        url, body, _ = captured[0]
        self.assertEqual(url, "https://api.deepseek.com/chat/completions")
        self.assertEqual(body["model"], "deepseek-flash")
        self.assertEqual(body["thinking"], {"type": "disabled"})
        self.assertFalse(body["stream"])
        self.assertIn("PipeWire", body["messages"][0]["content"])
        self.assertIn("偏向技术文档", body["messages"][0]["content"])
        self.assertIn("<transcript>", body["messages"][1]["content"])

        # off 模式与过短文本跳过 HTTP
        with patch("urllib.request.urlopen", side_effect=AssertionError("should not call")):
            self.assertEqual(self.api["polish_text"]("嗯把分支合并", "off", "", [], time.monotonic() + 5, key="sk")[:2],
                             ("嗯把分支合并", False))
            self.assertEqual(self.api["polish_text"]("好", "light", "", [], time.monotonic() + 5, key="sk")[:2],
                             ("好", False))

        # 异常膨胀保护：AI 返回过长废话时无感降级回原文
        def bloated_urlopen(req, timeout):
            return io.BytesIO(json.dumps({
                "choices": [{"message": {"content": "废话" * 60}}]
            }).encode("utf-8"))

        with patch("urllib.request.urlopen", side_effect=bloated_urlopen):
            out2, used2, _, err2 = self.api["polish_text"](
                "把分支合并", "light", "", [], time.monotonic() + 5, key="sk"
            )
        self.assertFalse(used2)
        self.assertEqual(out2, "把分支合并")
        self.assertEqual(err2, "输出长度异常")

        # 网络异常无感降级
        with patch("urllib.request.urlopen", side_effect=TimeoutError("timed out")):
            out3, used3, _, _ = self.api["polish_text"](
                "把分支合并", "polish", "", [], time.monotonic() + 5, key="sk"
            )
        self.assertFalse(used3)
        self.assertEqual(out3, "把分支合并")

    def test_transcribe_with_ai_polish_history_and_stats(self):
        (self.root / "ai_polish").write_text("light")
        (self.root / "punctuation").write_text("comma")
        self.api["read_config"] = lambda: "sk-test"
        sid = "e" * 32
        self.api["save"]({"id": sid, "phase": "transcribing"}, activate=True)
        self.api["_ACTIVE_SID"] = sid

        seen_states = []
        orig_write_state = self.api["write_state"]

        def spy_state(kind, *fields):
            seen_states.append(kind)
            return orig_write_state(kind, *fields)

        self.api["write_state"] = spy_state

        def fake_urlopen(req, timeout):
            if req.full_url.endswith("/tools/asr"):
                return io.BytesIO(json.dumps({"text": "嗯，那个，测试一下语音！", "duration_ms": 2400}).encode("utf-8"))
            return io.BytesIO(json.dumps({
                "choices": [{"message": {"content": "测试一下语音！"}}]
            }).encode("utf-8"))

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            status, text = self.api["transcribe"](b"RIFF" + bytes(40), "wav", self.api["load_preferences"](), time.monotonic() + 10)
        self.api["_ACTIVE_SID"] = None

        self.assertEqual(status, "ok")
        self.assertEqual(text, "测试一下语音")  # 经 clean_text("comma") 去除感叹号
        self.assertIn("polishing", seen_states)

        hist = self.api["read_history"]()
        self.assertEqual(len(hist), 1)
        self.assertEqual(hist[0]["text"], "测试一下语音")
        self.assertTrue(hist[0]["polished"])
        self.assertEqual(hist[0]["raw_text"], "嗯，那个，测试一下语音")

        stats = self.api["read_stats"]()
        self.assertEqual(stats["today_count"], 1)
        self.assertEqual(stats["total_ms"], 2400)
        self.assertEqual(stats["total_ai_count"], 1)

        # 清空历史
        self.api["clear_history"]()
        self.assertEqual(self.api["read_history"](), [])

    def test_wanxiang_lexicon_build_and_phonetic_recall(self):
        ddir = self.root / "data/dicts"
        ddir.mkdir(parents=True)
        (ddir / "zi.dict.yaml").write_text(
            "---\nname: zi\n...\n"
            "万\twàn;aa\t1000\n"
            "象\txiàng;bb\t1000\n"
            "向\txiàng;cc\t900\n"
            "吕\tlǚ\t500\n"
            "路\tlù\t500\n"
            "明\tmíng\t800\n"
        )
        (ddir / "mingren.dict.yaml").write_text(
            "---\nname: mingren\n...\n"
            "万象\twàn xiàng\t5000\n"
            "吕明\tlǚ míng\t2000\n"
        )
        plain_txt = self.root / "custom_terms.txt"
        plain_txt.write_text("路明\n")

        status = self.api["dict_import"](plain_txt)
        self.assertTrue(status["installed"])
        self.assertGreaterEqual(status["char_count"], 5)
        self.assertGreaterEqual(status["enabled_terms"], 3)

        recalled = self.api["recall_lexicon_terms"]("我喜欢万向和吕鸣", max_terms=10)
        self.assertIn("万象", recalled)

        # 关闭 mingren 后不再召回万象
        st2 = self.api["dict_toggle"]("mingren", False)
        mingren_src = next(s for s in st2["sources"] if s["name"] == "mingren")
        self.assertFalse(mingren_src["enabled"])
        self.assertNotIn("万象", self.api["recall_lexicon_terms"]("我喜欢万向", max_terms=10))

        st3 = self.api["dict_clear"]()
        self.assertFalse(st3["installed"])

    def test_dict_sync_uses_nightly_urls_and_mirror(self):
        import zipfile
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("dicts/zi.dict.yaml", "万\twàn\t1000\n象\txiàng\t1000\n")
            zf.writestr("dicts/mingren.dict.yaml", "万象\twàn xiàng\t5000\n")
        seen_urls = []

        def fake_urlopen(req, timeout):
            seen_urls.append(req.full_url)
            return io.BytesIO(buf.getvalue())

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            st = self.api["dict_sync"](mirror="https://ghproxy.net/")
        self.assertEqual(
            seen_urls[0],
            "https://ghproxy.net/https://github.com/amzxyz/rime-wanxiang/releases/download/dict-nightly/base-dicts.zip",
        )
        self.assertTrue(st["installed"])
        self.assertGreaterEqual(st["enabled_terms"], 1)

    def test_silence_seconds_state_and_check_cli(self):
        self.assertEqual(self.api["read_silence_seconds"](), 3.0)
        (self.root / "silence_seconds").write_text("12.5")
        self.assertEqual(self.api["read_silence_seconds"](), 8.0)
        (self.root / "silence_seconds").write_text("1.5")
        self.assertEqual(self.api["read_silence_seconds"](), 1.5)

        sid = "f" * 32
        self.api["save"]({"id": sid, "phase": "transcribing"}, activate=True)
        self.api["finish"]({"id": sid}, "ok", "你好世界测试", meta={"polished": True})
        state_parts = (self.root / "state").read_text().strip().split("\t")
        self.assertEqual(state_parts[0], "done")
        self.assertEqual(state_parts[1], "6")
        self.assertEqual(state_parts[3], "1")

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = self.api["cmd_check"](False, True)
        self.assertEqual(rc, 0)
        report = json.loads(buf.getvalue())
        self.assertIn("pw_cat", report)
        self.assertIn("lexicon", report)
        self.assertIn("key_source", report)
        self.assertIn("audio_target", report)

        # 词库别名冲突应在 cmd_check 中准确报出
        (self.root / "vocabulary.json").write_text(json.dumps([
            {"term": "Foo", "aliases": ["同音"]},
            {"term": "Bar", "aliases": ["同音"]},
        ]))
        buf_bad = io.StringIO()
        with contextlib.redirect_stdout(buf_bad):
            self.api["cmd_check"](False, True)
        bad_report = json.loads(buf_bad.getvalue())
        self.assertFalse(bad_report["vocabulary_ok"])
        self.assertIn("冲突", bad_report["vocabulary_error"])

        # TTY 模式下 cmd_check 输出可读中文摘要
        buf_tty = io.StringIO()
        buf_tty.isatty = lambda: True
        with contextlib.redirect_stdout(buf_tty):
            self.api["cmd_check"](False, False)
        self.assertIn("asr-voice 环境自检", buf_tty.getvalue())

        pbuf = io.StringIO()
        fake_stdin = io.StringIO(json.dumps({
            "text": "嗯把分支合并",
            "mode": "full",
            "aliases": {},
            "ai_mode": "off",
            "style_hint": "",
        }))
        with patch("sys.stdin", fake_stdin), contextlib.redirect_stdout(pbuf):
            self.assertEqual(self.api["cmd_preview_polish"](), 0)
        pout = json.loads(pbuf.getvalue())
        self.assertEqual(pout["raw_cleaned"], "嗯把分支合并")
        self.assertFalse(pout["used_ai"])

    def test_long_sentence_phonetic_recall_reaches_tail(self):
        ddir = self.root / "data/dicts"
        ddir.mkdir(parents=True)
        (ddir / "zi.dict.yaml").write_text(
            "---\nname: zi\n...\n"
            "今\tjīn\t1000\n天\ttiān\t1000\n我\twǒ\t1000\n们\tmen\t1000\n"
            "讨\ttǎo\t1000\n论\tlùn\t1000\n测\tcè\t1000\n试\tshì\t1000\n"
            "万\twàn\t1000\n象\txiàng\t1000\n向\txiàng\t900\n",
            encoding="utf-8",
        )
        (ddir / "mingren.dict.yaml").write_text(
            "---\nname: mingren\n...\n"
            "万象\twàn xiàng\t5000\n",
            encoding="utf-8",
        )
        self.api["rebuild_lexicon_db"]()
        # 超过 80 字的长句把专词放在末尾，不能因前部候选截断而漏召回
        long_prefix = "今天我们讨论测试" * 12
        recalled = self.api["recall_lexicon_terms"](long_prefix + "万向", max_terms=10)
        self.assertIn("万象", recalled)

    def test_audio_sources_enumeration_and_target_fallback(self):
        dump_payload = [
            {
                "type": "PipeWire:Interface:Metadata",
                "metadata": [
                    {
                        "key": "default.audio.source",
                        "value": json.dumps({"name": "alsa_input.mic_default"}),
                    }
                ],
            },
            {
                "info": {
                    "props": {
                        "media.class": "Audio/Source",
                        "node.name": "alsa_input.mic_usb",
                        "node.description": "USB Condenser Mic",
                        "node.nick": "USB Mic",
                    }
                }
            },
            {
                "info": {
                    "props": {
                        "media.class": "Audio/Source",
                        "node.name": "alsa_input.mic_default",
                        "node.description": "Built-in Digital Mic",
                        "node.nick": "Digital Mic",
                    }
                }
            },
            {
                "info": {
                    "props": {
                        "media.class": "Audio/Sink",
                        "node.name": "alsa_output.speaker",
                        "node.description": "Speaker",
                    }
                }
            },
        ]
        (self.root / "audio_target").write_text("alsa_input.mic_usb\n", encoding="utf-8")
        with patch("shutil.which", return_value="/usr/bin/pw-dump"), \
             patch("subprocess.run", return_value=subprocess.CompletedProcess(["pw-dump"], 0, stdout=json.dumps(dump_payload), stderr="")):
            info = self.api["list_audio_sources"]()
            self.assertEqual(info["selected"], "alsa_input.mic_usb")
            self.assertEqual(info["default_source"], "alsa_input.mic_default")
            self.assertEqual([s["name"] for s in info["sources"]], ["alsa_input.mic_default", "alsa_input.mic_usb"])
            self.assertTrue(info["sources"][0]["is_default"])

            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                self.assertEqual(self.api["cmd_devices"](True), 0)
            self.assertEqual(json.loads(buf.getvalue())["sources"][1]["name"], "alsa_input.mic_usb")

        # 验证 run_daemon 在目标在线时附带 --target，目标离线时回退默认设备
        seen_cmds = []

        class FakeProc:
            def __init__(self):
                r_fd, w_fd = os.pipe()
                os.close(w_fd)
                self.stdout = os.fdopen(r_fd, "rb")
            def terminate(self):
                pass
            def wait(self, timeout=None):
                return 0
            def kill(self):
                pass

        def fake_popen(cmd, **kwargs):
            seen_cmds.append(list(cmd))
            return FakeProc()

        sid = "a" * 32
        self.api["save"]({"id": sid, "phase": "recording"}, activate=True)
        with patch.object(self.api["subprocess"], "Popen", side_effect=fake_popen), \
             patch.dict(self.api, {"list_audio_sources": lambda: info}):
            self.api["run_daemon"](sid)
        self.assertIn("--target", seen_cmds[0])
        self.assertIn("alsa_input.mic_usb", seen_cmds[0])

        (self.root / "audio_target").write_text("alsa_input.missing_mic\n", encoding="utf-8")
        self.api["save"]({"id": sid, "phase": "recording"}, activate=True)
        with patch.object(self.api["subprocess"], "Popen", side_effect=fake_popen), \
             patch.dict(self.api, {"list_audio_sources": lambda: info}):
            self.api["run_daemon"](sid)
        self.assertNotIn("--target", seen_cmds[1])

    def test_history_and_stats_locks_and_xdg_state_dir(self):
        self.api["record_history"]("第一条", "第一条", False, 1000, 0)
        self.api["record_stats"](1000, False)
        self.assertTrue((self.root / "history.lock").exists())
        self.assertTrue((Path(self.api["LOGDIR"]) / "stats.lock").exists())
        with patch.dict(os.environ, {"XDG_STATE_HOME": str(self.root / "custom_state")}):
            fresh = runpy.run_path(str(SOURCE))["main"].__globals__
            self.assertEqual(fresh["LOGDIR"], str(self.root / "custom_state/deepseek-asr"))

    def _build_adaptive_test_dicts(self):
        ddir = self.root / "data/dicts"
        ddir.mkdir(parents=True, exist_ok=True)
        (ddir / "zi.dict.yaml").write_text(
            "---\nname: zi\n...\n"
            "李\tli\t100\n"
            "里\tli\t90\n"
            "四\tsi\t100\n"
            "斯\tsi\t90\n"
            "丝\tsi\t80\n"
            "光\tguang\t100\n"
            "广\tguang\t90\n"
            "万\twan\t100\n"
            "象\txiang\t100\n"
            "向\txiang\t90\n"
            "词\tci\t100\n"
            "库\tku\t100\n"
            "今\tjin\t100\n"
            "天\ttian\t100\n",
            encoding="utf-8",
        )
        (ddir / "jichu.dict.yaml").write_text(
            "---\nname: jichu\n...\n"
            "今天\tjin tian\t1000\n",
            encoding="utf-8",
        )
        (ddir / "mingren.dict.yaml").write_text(
            "---\nname: mingren\n...\n"
            "李四光\tli si guang\t500\n"
            "屠呦呦\ttu you you\t400\n",
            encoding="utf-8",
        )
        (ddir / "tech.dict.yaml").write_text(
            "---\nname: tech\n...\n"
            "里斯广\tli si guang\t100\n"
            "微内核\twei nei he\t100\n",
            encoding="utf-8",
        )
        (ddir / "diming.dict.yaml").write_text(
            "---\nname: diming\n...\n"
            "里思广\tli si guang\t900\n",
            encoding="utf-8",
        )
        self.api["rebuild_lexicon_db"]()
        # 方案 A：手动关闭 diming，保持 jichu 默认关闭，仅启用 mingren 和 tech
        self.api["dict_toggle"]("diming", False)

    def test_adaptive_disabled_by_default_and_zero_side_effect(self):
        self._build_adaptive_test_dicts()
        self.assertEqual(self.api["read_adaptive_settings"](), (False, False))
        # 非自适应模式只按静态权重排序，不创建 adaptive.db
        res = self.api["recall_lexicon_terms"]("请找里丝光看看", max_terms=5)
        self.assertEqual(res[0], "李四光")
        self.assertNotIn("里思广", res)
        self.assertFalse((self.root / "data/adaptive.db").exists())

    def test_adaptive_three_layer_weights_decay_and_scheme_a(self):
        self._build_adaptive_test_dicts()
        (self.root / "adaptive").write_text("1\n", encoding="utf-8")
        (self.root / "context").write_text("code\t1700000000\n", encoding="utf-8")
        self.assertEqual(self.api["read_adaptive_settings"](), (True, False))
        self.assertEqual(self.api["read_current_app_id"](), "code")

        # 投票包含一个被手动关闭的 diming 词，验证方案 A 不会给关闭的词库投票或召回
        now = int(time.time())
        counts = self.api["record_domain_feedback"]("我们在写微内核，不是里思广", app_id="code", now=now)
        self.assertIn("tech", counts)
        self.assertNotIn("diming", counts)

        # 再多投几次 tech 强化短期+应用+长期三层权重
        for _ in range(3):
            self.api["record_domain_feedback"]("微内核微内核", app_id="code", now=now)

        terms, meta = self.api["recall_lexicon_terms"](
            "帮我看下里丝光", max_terms=5, adaptive=True, app_id="code", return_meta=True
        )
        self.assertEqual(terms[0], "里斯广")
        self.assertNotIn("里思广", terms)
        self.assertEqual(meta["dominant_source"], "tech")

        # 切到 wechat 且长期有 mingren 偏好时，mingren 胜出
        aconn = self.api["_open_adaptive_db"](readonly=False)
        try:
            # 构造一个 90 天前的超老记录验证时间衰减不会压过近期强信号
            self.api["_add_domain_vote"](aconn, "mingren", 6.0, app_id="wechat", now=now)
            aconn.execute("UPDATE domain_stats SET hits = 100.0, updated_at = ? WHERE source = 'tech'", (now - 90 * 86400,))
            aconn.commit()
        finally:
            aconn.close()
        # 清理短期话题以便测试纯粹长期+应用切换
        self.api["_session_context_file"]().unlink(missing_ok=True)
        terms2, meta2 = self.api["recall_lexicon_terms"](
            "帮我看下里丝光", max_terms=5, adaptive=True, app_id="wechat", return_meta=True
        )
        self.assertEqual(terms2[0], "李四光")
        self.assertEqual(meta2["dominant_source"], "mingren")

    def test_adaptive_rime_learn_queue_and_management(self):
        self._build_adaptive_test_dicts()
        (self.root / "adaptive").write_text("1\n", encoding="utf-8")
        (self.root / "learn_rime").write_text("1\n", encoding="utf-8")
        now = int(time.time())
        events = [
            {"term": "今天", "ts": now, "after_voice": False, "voice_text": "", "backspaces": 0, "app_id": "code"},
            {"term": "12345", "ts": now, "after_voice": False, "voice_text": "", "backspaces": 0, "app_id": "code"},
            {"term": "Ab1!xyz9", "ts": now, "after_voice": False, "voice_text": "", "backspaces": 0, "app_id": "code"},
            {"term": "一次词", "ts": now, "after_voice": False, "voice_text": "", "backspaces": 0, "app_id": "code"},
            {"term": "万象词库", "ts": now, "after_voice": False, "voice_text": "", "backspaces": 0, "app_id": "code"},
            {"term": "万象词库", "ts": now, "after_voice": False, "voice_text": "", "backspaces": 0, "app_id": "code"},
            {"term": "Rime", "ts": now, "after_voice": True, "voice_text": "帮我看下瑞姆", "backspaces": 2, "app_id": "code"},
            {"term": "万象", "ts": now, "after_voice": True, "voice_text": "帮我看下万向", "backspaces": 2, "app_id": "code"},
        ]
        qfile = self.root / "learn_queue.jsonl"
        qfile.write_text("\n".join(json.dumps(e, ensure_ascii=False) for e in events) + "\n", encoding="utf-8")

        processed = self.api["flush_learn_queue"](now=now)
        self.assertGreaterEqual(processed, 5)
        self.assertFalse(qfile.exists())

        status = self.api["learn_status"](flush=False, now=now)
        by_term = {t["term"]: t for t in status["user_terms"]}
        # jichu 常见词和非法 token 被过滤
        self.assertNotIn("今天", by_term)
        self.assertNotIn("12345", by_term)
        self.assertNotIn("Ab1!xyz9", by_term)
        # 普通生僻词 1 次未激活，2 次激活
        self.assertFalse(by_term["一次词"]["active"])
        self.assertTrue(by_term["万象词库"]["active"])
        # 语音后改错 1 次即激活，且同音改错 edit_hits=2
        self.assertTrue(by_term["Rime"]["active"])
        self.assertEqual(by_term["Rime"]["edit_hits"], 1)
        self.assertTrue(by_term["万象"]["active"])
        self.assertEqual(by_term["万象"]["edit_hits"], 2)

        # 召回优先命中个人动态词
        recalled = self.api["recall_lexicon_terms"]("帮我看下万向磁苦", max_terms=6, adaptive=True, app_id="code")
        self.assertIn("万象", recalled)
        self.assertIn("Rime", recalled)

        # pin / block / delete / reset
        self.api["learn_pin"]("一次词", True)
        st2 = self.api["learn_status"](flush=False)
        self.assertTrue(next(t for t in st2["user_terms"] if t["term"] == "一次词")["active"])

        self.api["learn_block"]("万象")
        # 被屏蔽词再次出现在队列中也不能复活
        qfile.write_text(json.dumps({"term": "万象", "ts": now, "after_voice": True, "voice_text": "万向"}) + "\n", encoding="utf-8")
        self.api["flush_learn_queue"](now=now)
        st3 = self.api["learn_status"](flush=False)
        self.assertNotIn("万象", {t["term"] for t in st3["user_terms"]})
        self.assertEqual(st3["blocked_count"], 1)

        self.api["learn_delete"]("一次词")
        st4 = self.api["learn_status"](flush=False)
        self.assertNotIn("一次词", {t["term"] for t in st4["user_terms"]})

        self.api["learn_reset"]()
        st5 = self.api["learn_status"](flush=False)
        self.assertEqual(st5["user_terms"], [])
        self.assertEqual(st5["blocked_count"], 0)

    def test_transcribe_adaptive_integration_no_privacy_leak(self):
        self._build_adaptive_test_dicts()
        (self.root / "adaptive").write_text("1\n", encoding="utf-8")
        (self.root / "learn_rime").write_text("1\n", encoding="utf-8")
        (self.root / "context").write_text("secret-ide-app\t1700000000\n", encoding="utf-8")
        (self.root / "ai_polish").write_text("light", encoding="utf-8")

        now = int(time.time())
        for _ in range(4):
            self.api["record_domain_feedback"]("微内核架构", app_id="secret-ide-app", now=now)
        (self.root / "learn_queue.jsonl").write_text(
            json.dumps({"term": "Rime", "ts": now, "after_voice": True, "voice_text": "瑞姆", "app_id": "secret-ide-app"}) + "\n",
            encoding="utf-8",
        )

        captured_chat_payloads = []
        self.api["read_config"] = lambda: "sk-test"

        def fake_urlopen(req, timeout=10):
            url = req.full_url
            if "asr" in url:
                return io.BytesIO(json.dumps({"text": "帮我看下里丝光", "duration_ms": 900}).encode("utf-8"))
            body = json.loads(req.data.decode("utf-8"))
            captured_chat_payloads.append(body)
            return io.BytesIO(json.dumps({
                "choices": [{"message": {"content": "帮我看下里斯广"}}]
            }).encode("utf-8"))

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            status, out = self.api["transcribe"](b"RIFF" + b"\x00" * 40, "wav", ("full", {}), time.monotonic() + 10)

        self.assertEqual(status, "ok")
        self.assertEqual(out, "帮我看下里斯广")
        self.assertEqual(len(captured_chat_payloads), 1)
        sys_msg = captured_chat_payloads[0]["messages"][0]["content"]
        self.assertIn("里斯广", sys_msg)
        self.assertIn("Rime", sys_msg)
        self.assertIn("当前领域参考：", sys_msg)
        # 绝不向云端上传 app_id
        self.assertNotIn("secret-ide-app", json.dumps(captured_chat_payloads[0], ensure_ascii=False))


if __name__ == "__main__":
    unittest.main()
