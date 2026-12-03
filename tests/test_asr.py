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
        self.api.update(RUNDIR=self.temp.name, SESSION=self.root / "session.json",
                        OUTF=str(self.root / "last.out"), STATEF=str(self.root / "state"),
                        LEVELF=str(self.root / "level"), CONFIG=self.root, log=lambda _: None)

    def test_text_modes_and_vocabulary(self):
        entries = [{"term": "C++", "aliases": ["西加加"]}, {"term": "PipeWire", "aliases": ["派", "派普"]}]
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
           CONFIG=root, WAIT_SECONDS=1, transcribe=recognize, log=lambda _: None)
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
           CONFIG=root, WAIT_SECONDS=2, transcribe=lambda *a: ('ok', '高底噪测试'), log=lambda _: None)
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
            self.assertEqual(self.api["read_config"](), "sk-keyring-123")
        self.assertEqual(seen[0], ["secret-tool", "lookup", "service", "deepseek-asr", "account", "api-key"])

        not_found = subprocess.CompletedProcess([], 1, stdout="", stderr="")
        with patch("shutil.which", return_value="/usr/bin/secret-tool"), \
             patch("subprocess.run", return_value=not_found):
            self.assertEqual(self.api["read_config"](), "sk-file-456")

        cfg.unlink()
        with patch("shutil.which", return_value="/usr/bin/secret-tool"), \
             patch("subprocess.run", side_effect=subprocess.TimeoutExpired("secret-tool", 2)), \
             patch("os.path.expanduser", return_value=str(self.root / "missing.env")), \
             patch.dict(os.environ, {"DEEPSEEK_API_KEY": "sk-env-789"}):
            self.assertEqual(self.api["read_config"](), "sk-env-789")


if __name__ == "__main__":
    unittest.main()
