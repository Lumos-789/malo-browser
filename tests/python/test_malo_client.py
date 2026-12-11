"""malo_client 的离线用例：假 broker/lease 服务 + 标准库 unittest。运行：npm run test:client"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

CLIENT = Path(__file__).resolve().parents[2] / "clients" / "python" / "malo_client.py"
spec = importlib.util.spec_from_file_location("malo_client_under_test", CLIENT)
malo = importlib.util.module_from_spec(spec)
spec.loader.exec_module(malo)
# 用例基类会把 _spawn_daemon 换成「禁止真拉起」的哨兵；观察真实拉起参数的那条用例用原件
REAL_SPAWN = malo._spawn_daemon

BROKER_TOKEN = "broker-token-for-tests"
LEASE_TOKEN = "lease-token-for-tests"
SESSION_TOKEN = "session-token-for-tests"


class FakeDaemon:
    """一个进程内的假 daemon：broker 路由 + lease 路由，记录收到的请求。"""

    def __init__(self, version: str | None = None):
        # 默认与被测客户端所在的仓同版本：健康 daemon 不该因为仓升了版就被判成落后
        self.version = version or malo._repo_version() or "0.0.0"
        self.token = BROKER_TOKEN
        self.leases: dict[str, dict] = {}
        self.lease_requests: list[dict] = []
        self.heartbeats: list[str] = []
        self.session_requests: list[dict] = []
        self.tool_calls: list[tuple[str, dict]] = []
        self.state_leases: list[dict] = []
        self.requests: list[tuple[str, str]] = []
        self.slow_tool_seconds = 0.0
        self.log_lock = threading.Lock()
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def _send(self, status, body):
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _body(self):
                length = int(self.headers.get("content-length") or 0)
                return json.loads(self.rfile.read(length) or b"{}")

            def _authorized(self, expected):
                given = self.headers.get("x-malo-broker-token") or self.headers.get("x-malo-lease-token")
                if given != expected:
                    self._send(401, {"ok": False, "error": {"code": "E_CONTROL_UNAUTHORIZED"}})
                    return False
                return True

            def do_GET(self):
                with outer.log_lock:
                    outer.requests.append(("GET", self.path))
                if self.path == "/health":
                    return self._send(200, {"status": "ok", "version": outer.version})
                if self.path == "/v1/leases":
                    if not self._authorized(BROKER_TOKEN):
                        return
                    return self._send(200, {"leases": list(outer.leases.values())})
                if self.path == "/v1/state":
                    if not self._authorized(BROKER_TOKEN):
                        return
                    return self._send(200, {"leases": outer.state_leases})
                if self.path == "/v1/tools":
                    if not self._authorized(LEASE_TOKEN):
                        return
                    return self._send(200, {"tools": [{"name": name} for name in malo.BASE_REQUIRED_TOOLS]})
                return self._send(404, {"ok": False})

            def do_POST(self):
                body = self._body()
                with outer.log_lock:
                    outer.requests.append(("POST", self.path))
                if self.path == "/v1/leases":
                    if not self._authorized(BROKER_TOKEN):
                        return
                    with outer.log_lock:
                        outer.lease_requests.append(body)
                    # 同 agent 名 + 同持有者复用，与 daemon 的规则一致
                    for existing in outer.leases.values():
                        if existing["agent_id"] == body.get("agent_id") and \
                                existing.get("holder") == body.get("holder"):
                            return self._send(201, existing)
                    lease_id = f"lease-{len(outer.leases) + 1}"
                    port = self.server.server_address[1]
                    record = {
                        "lease_id": lease_id, "agent_id": body.get("agent_id"),
                        "endpoint": f"http://127.0.0.1:{port}", "token": LEASE_TOKEN,
                        "version": outer.version, "features": ["lease.holder"], "ttl_seconds": 6,
                        "holder": body.get("holder"), "holder_pid": body.get("holder_pid"),
                    }
                    outer.leases[lease_id] = record
                    return self._send(201, record)
                if self.path == "/v1/sessions":
                    if not self._authorized(LEASE_TOKEN):
                        return
                    with outer.log_lock:
                        outer.session_requests.append(body)
                    return self._send(201, {"session_id": "session-1", "session_token": SESSION_TOKEN})
                if self.path.endswith("/heartbeat"):
                    if not self._authorized(BROKER_TOKEN):
                        return
                    lease_id = self.path.split("/")[3]
                    if lease_id not in outer.leases:
                        return self._send(404, {"ok": False, "error": {"code": "E_LEASE_NOT_FOUND"}})
                    outer.heartbeats.append(lease_id)
                    return self._send(200, outer.leases[lease_id])
                if "/tools/" in self.path:
                    headers_ok = (self.headers.get("x-malo-lease-token") == LEASE_TOKEN
                                  and self.headers.get("x-malo-session-token") == SESSION_TOKEN)
                    if not headers_ok:
                        return self._send(401, {"ok": False})
                    tool = self.path.rsplit("/", 1)[1]
                    outer.tool_calls.append((tool, body))
                    if tool == "slow":
                        time.sleep(outer.slow_tool_seconds)
                    return self._send(200, {"tool": tool, "result": {"echo": body}})
                return self._send(404, {"ok": False})

            def do_DELETE(self):
                with outer.log_lock:
                    outer.requests.append(("DELETE", self.path))
                if not self._authorized(BROKER_TOKEN):
                    return
                lease_id = self.path.split("/")[3]
                removed = outer.leases.pop(lease_id, None)
                if removed is None:
                    return self._send(404, {"ok": False, "error": {"code": "E_LEASE_NOT_FOUND"}})
                return self._send(200, {"ok": True})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.endpoint = f"http://127.0.0.1:{self.server.server_address[1]}"

    def broker_file(self, path: Path) -> Path:
        path.write_text(json.dumps({
            "endpoint": self.endpoint, "token": self.token, "pid": os.getpid(),
            "version": self.version, "features": ["lease.holder"],
        }))
        return path

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


class ClientCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.broker_file = Path(self.tmp.name) / "broker.json"
        self.daemon = FakeDaemon()
        self.daemon.broker_file(self.broker_file)
        # 心跳间隔压到 0.05s，才能在用例里观察到续租
        patcher = mock.patch.object(malo, "HEARTBEAT_MIN_INTERVAL_S", 0.05)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.stderr = tempfile.TemporaryFile(mode="w+")
        stderr_patch = mock.patch("sys.stderr", self.stderr)
        stderr_patch.start()
        self.addCleanup(stderr_patch.stop)
        # 保险：用例永远不许真拉起 daemon（会占住默认端口）。需要观察拉起的用例自己再 patch 一次。
        guard = mock.patch.object(
            malo, "_spawn_daemon",
            side_effect=AssertionError("用例不得真拉起 malo daemon；需要时请 patch malo._spawn_daemon"))
        guard.start()
        self.addCleanup(guard.stop)
        # 保险：假 daemon 的 broker.json 记的是本进程 pid，真发信号会杀掉测试进程本身（整套用例无声退出 143）
        real_kill = os.kill

        def guarded_kill(pid, sig):
            if sig == 0:
                return real_kill(pid, sig)
            raise AssertionError("用例不得真发信号；需要观察发信号请自行 patch os.kill")

        kill_guard = mock.patch("os.kill", side_effect=guarded_kill)
        kill_guard.start()
        self.addCleanup(kill_guard.stop)

    def tearDown(self):
        self.daemon.stop()
        self.stderr.close()
        self.tmp.cleanup()

    def acquire(self, **kwargs) -> "malo.MaloLease":
        return malo.acquire_lease("agent-under-test", broker_file=self.broker_file, **kwargs)


class LeaseTests(ClientCase):
    def test_heartbeat_keeps_the_lease_alive_in_the_background_and_release_stops_it(self):
        lease = self.acquire()
        try:
            self.assertIsNotNone(lease._hb_thread)
            deadline = time.time() + 3
            while time.time() < deadline and not self.daemon.heartbeats:
                time.sleep(0.02)
            self.assertIn(lease.lease_id, self.daemon.heartbeats)
            thread = lease._hb_thread
        finally:
            lease.release()
        self.assertIsNone(lease._hb_thread)
        self.assertFalse(thread.is_alive())
        self.assertEqual(self.daemon.leases, {})
        beats = len(self.daemon.heartbeats)
        time.sleep(0.3)
        self.assertEqual(len(self.daemon.heartbeats), beats, "release 之后不该再有心跳")

    def test_same_process_reuses_one_lease(self):
        first = self.acquire()
        second = self.acquire()
        try:
            self.assertEqual(first.lease_id, second.lease_id)
            self.assertEqual(len(self.daemon.leases), 1)
        finally:
            first.release()
            second.release()

    def test_lease_request_carries_this_process_pid_so_the_daemon_can_reap_it_on_exit(self):
        lease = self.acquire()
        try:
            self.assertEqual(self.daemon.leases[lease.lease_id]["holder_pid"], os.getpid())
        finally:
            lease.release()

    def test_track_holder_false_leaves_the_pid_out_so_the_lease_outlives_this_process(self):
        # 会话要跨命令存活的调用方：进程退了租约也不能被回收，所以请求里不能有 holder_pid
        lease = self.acquire(track_holder=False)
        try:
            request = self.daemon.lease_requests[-1]
            self.assertNotIn("holder_pid", request)
            self.assertEqual(request["holder"], malo._holder(), "持有者标识照旧带：同进程仍复用同一份租约")
            self.assertIsNone(self.daemon.leases[lease.lease_id]["holder_pid"])
            self.assertIsNotNone(lease._hb_thread, "不跟踪持有者不影响后台续租")
        finally:
            lease.release()

    def test_each_acquire_resends_the_tracking_choice_for_the_reused_lease(self):
        # 同一进程重复申请拿到的是同一份租约；daemon 以最后一次请求里有没有 holder_pid 为准，
        # 所以两个方向都得原样发出去：不跟踪 → 跟踪，跟踪 → 不跟踪
        for choices in ((False, True), (True, False)):
            self.daemon.leases.clear()
            self.daemon.lease_requests.clear()
            first = self.acquire(track_holder=choices[0])
            second = self.acquire(track_holder=choices[1])
            try:
                self.assertEqual(first.lease_id, second.lease_id)
                sent = ["holder_pid" in request for request in self.daemon.lease_requests]
                self.assertEqual(sent, list(choices))
            finally:
                first.release()

    def test_open_session_still_sends_the_pid_and_forwards_session_options(self):
        lease, _session = malo.open_session(
            "agent-under-test", "https://example.invalid/",
            broker_file=self.broker_file, popup="adopt",
            permissions=["clipboard-read"], track_holder=False)
        try:
            self.assertNotIn("holder_pid", self.daemon.lease_requests[-1])
            self.assertEqual(self.daemon.session_requests[-1]["popup"], "adopt")
            self.assertEqual(self.daemon.session_requests[-1]["permissions"], ["clipboard-read"])
        finally:
            lease.release()
        # 默认仍带 holder_pid
        lease2, _session2 = malo.open_session("agent-under-test", "https://example.invalid/",
                                              broker_file=self.broker_file)
        try:
            self.assertEqual(self.daemon.lease_requests[-1]["holder_pid"], os.getpid())
        finally:
            lease2.release()

    def test_a_failed_heartbeat_stops_renewing_and_explains_the_next_call(self):
        lease = self.acquire()
        session = lease.new_session("existing")
        self.daemon.leases.clear()  # daemon 侧把租约回收了
        deadline = time.time() + 3
        while time.time() < deadline and lease.heartbeat_error is None:
            time.sleep(0.02)
        self.assertIsNotNone(lease.heartbeat_error)
        with self.assertRaisesRegex(malo.MaloError, "租约 .* 已失效"):
            lease.new_session("x")
        with self.assertRaisesRegex(malo.MaloError, "租约 .* 已失效"):
            session.call("snapshot")
        # 收尾 close() 遇到心跳失败应兜住不抛异常（不掩盖主流程）
        session.close()
        lease.release()  # 幂等，且不抛

    def test_capability_check_failure_releases_the_lease(self):
        with self.assertRaisesRegex(malo.MaloError, "缺工具"):
            self.acquire(required_tools=("teleport",))
        self.assertEqual(self.daemon.leases, {})

    def test_lease_is_a_context_manager_and_sessions_scope_their_calls(self):
        with self.acquire() as lease, lease.new_session("work", profile="p") as session:
            result = session.call("click", {"selector": "#ok"})
        self.assertEqual(result, {"echo": {"selector": "#ok"}})
        self.assertEqual([tool for tool, _ in self.daemon.tool_calls], ["click", "close"])
        self.assertEqual(self.daemon.leases, {})

    def test_manual_heartbeat_still_works(self):
        lease = self.acquire(heartbeat=False)
        try:
            self.assertIsNone(lease._hb_thread)
            lease.heartbeat()
            self.assertEqual(self.daemon.heartbeats, [lease.lease_id])
        finally:
            lease.release()


class TransportTests(ClientCase):
    def test_connect_refused_and_timeout_are_reported_differently(self):
        with self.assertRaisesRegex(malo.MaloError, "连不上"):
            malo._http("GET", "http://127.0.0.1:1/health", timeout=1)
        self.daemon.slow_tool_seconds = 1.2
        with self.assertRaisesRegex(malo.MaloError, "请求超时"):
            malo._http("POST", f"{self.daemon.endpoint}/v1/sessions/s/tools/slow",
                       {"a": 1}, {"x-malo-lease-token": LEASE_TOKEN,
                                  "x-malo-session-token": SESSION_TOKEN}, timeout=0.3)

    def test_http_errors_carry_the_status_and_body(self):
        with self.assertRaisesRegex(malo.MaloError, "malo HTTP 401.*E_CONTROL_UNAUTHORIZED"):
            malo._http("GET", f"{self.daemon.endpoint}/v1/state", headers={"x-malo-broker-token": "wrong"})

    def test_call_timeout_follows_the_daemon_side_wait_for_long_tools(self):
        lease = self.acquire(heartbeat=False)
        try:
            with lease.new_session("s") as session:
                session.call("slow", {"timeout_ms": 800})
        finally:
            lease.release()
        # login 只剩密码模式：默认 30 秒，已删除的 watch 模式不再享有 180 秒
        self.assertEqual(malo._default_call_timeout("login", {}), 60)
        self.assertEqual(malo._default_call_timeout("login", {"mode": "watch"}), 60)
        self.assertEqual(malo._default_call_timeout("login", {"timeout_ms": 600_000}), 630)
        self.assertEqual(malo._default_call_timeout("navigate", {"timeout_ms": 120_000, "settle_ms": 15_000}), 165)
        self.assertEqual(malo._default_call_timeout("wait_for", {"timeout_ms": 120_000}), 150)
        self.assertEqual(malo._default_call_timeout("assert", {"timeout_ms": 120_000}), 150)
        self.assertEqual(malo._default_call_timeout("sleep", {"ms": 120_000}), 150)
        self.assertEqual(
            malo._default_call_timeout("run_steps", {"steps": [
                {"type": "click"}, {"type": "sleep", "ms": 2000},
                {"type": "wait_for", "timeout_ms": 3000}, {"type": "assert"},
                {"type": "navigate", "timeout_ms": 80_000, "settle_ms": 5_000}]}),
            15 + 2 + 3 + 5 + 85 + 30)
        self.assertEqual(malo._default_call_timeout("snapshot", {}), 130)
        self.assertEqual(malo._default_call_timeout("custom_wait", {"timeout_ms": 150_000}), 160)
        # 非法类型 / None / inf / nan 不会在客户端抛 TypeError/ValueError，回退默认值交给服务端报 400
        self.assertEqual(malo._default_call_timeout("navigate", {"timeout_ms": None, "settle_ms": "bad"}), 130)
        self.assertEqual(malo._default_call_timeout("wait_for", {"timeout_ms": float("inf")}), 130)
        self.assertEqual(malo._default_call_timeout("sleep", {"ms": float("nan")}), 130)
        self.assertEqual(malo._default_call_timeout("run_steps", {"steps": 123}), 130)
        self.assertEqual(malo._default_call_timeout("login", {"timeout_ms": True}), 60)


class DaemonStartupTests(ClientCase):
    def test_reuses_a_healthy_daemon_and_passes_through_its_broker_info(self):
        info = malo.ensure_daemon(broker_file=self.broker_file)
        self.assertEqual((info["endpoint"], info["token"]), (self.daemon.endpoint, BROKER_TOKEN))

    def test_refuses_when_the_running_daemon_does_not_own_the_token(self):
        self.broker_file.write_text(json.dumps({"endpoint": self.daemon.endpoint, "token": "stale"}))
        with self.assertRaisesRegex(malo.MaloError, "不认.*token"):
            malo.ensure_daemon(broker_file=self.broker_file)

    def test_a_requested_debug_port_that_is_closed_fails_loud_without_killing(self):
        with mock.patch.object(malo, "_spawn_daemon") as spawn, mock.patch("os.kill") as kill:
            with self.assertRaisesRegex(malo.MaloError, "CDP 调试口 .* 未开"):
                malo.ensure_daemon(broker_file=self.broker_file, debug_port=1)
            # 端口被别的进程占着、又没有 broker token：同样不拉起（端口用假 daemon 的，不碰真实机器）
            self.broker_file.write_text(json.dumps({"endpoint": self.daemon.endpoint}))
            with self.assertRaisesRegex(malo.MaloError, "没有 broker token"):
                malo.ensure_daemon(broker_file=self.broker_file)
        spawn.assert_not_called()
        kill.assert_not_called()

    def test_stale_daemon_with_no_leases_is_restarted_so_new_code_takes_effect(self):
        self.daemon.version = "0.1.9"
        self.daemon.broker_file(self.broker_file)
        with mock.patch.object(malo, "_repo_version", return_value="0.2.0"), \
                mock.patch.object(malo.os, "kill") as kill, \
                mock.patch.object(malo, "_spawn_daemon") as spawn, \
                mock.patch.object(malo, "_pid_alive", return_value=False):
            # 停掉旧进程后端口应当关闭；这里假 daemon 还在监听，_wait_ready 会立刻认为新 daemon 就绪
            info = malo.ensure_daemon(broker_file=self.broker_file)
        kill.assert_called_once_with(os.getpid(), malo.signal.SIGTERM)
        spawn.assert_called_once()
        self.assertEqual(info["version"], "0.1.9")

    def test_stale_daemon_that_still_serves_leases_is_left_alone(self):
        self.daemon.version = "0.1.9"
        self.daemon.broker_file(self.broker_file)
        self.daemon.state_leases = [{"agent_id": "busy-agent"}]
        with mock.patch.object(malo, "_repo_version", return_value="0.2.0"), \
                mock.patch("os.kill") as kill, mock.patch.object(malo, "_spawn_daemon") as spawn:
            with self.assertRaisesRegex(malo.MaloError, "落后于本仓 0.2.0.*busy-agent"):
                malo.ensure_daemon(broker_file=self.broker_file)
        kill.assert_not_called()
        spawn.assert_not_called()

    def test_a_newer_running_daemon_is_kept_and_restart_can_be_opted_out(self):
        self.daemon.version = "0.3.0"
        self.daemon.broker_file(self.broker_file)
        with mock.patch.object(malo, "_repo_version", return_value="0.2.0"), mock.patch("os.kill") as kill:
            info = malo.ensure_daemon(broker_file=self.broker_file)
            self.assertEqual(info["version"], "0.3.0")
            self.daemon.version = "0.1.0"
            self.daemon.broker_file(self.broker_file)
            kept = malo.ensure_daemon(broker_file=self.broker_file, restart_stale=False)
            self.assertEqual(kept["version"], "0.1.0")
        kill.assert_not_called()

    def test_version_tuples_compare_numerically(self):
        self.assertLess(malo._version_tuple("0.1.9"), malo._version_tuple("0.1.18"))
        self.assertLess(malo._version_tuple("0.1.18"), malo._version_tuple("0.2.0"))
        self.assertEqual(malo._version_tuple("0.2.0-rc1"), (0, 2, 0))

    def test_reserved_daemon_flags_are_rejected_and_env_args_are_parsed(self):
        with self.assertRaisesRegex(ValueError, "--data-dir"):
            malo._daemon_args(["--data-dir=/tmp/x"])
        with mock.patch.dict(os.environ, {"MALO_DAEMON_ARGS": "--proxy-server=http://127.0.0.1:7890"}):
            self.assertEqual(malo._daemon_args(["--max-sessions-total=8"]),
                             ["--proxy-server=http://127.0.0.1:7890", "--max-sessions-total=8"])

    def test_spawning_passes_data_dir_and_the_remembered_port(self):
        tmp = Path(self.tmp.name)
        (tmp / "broker.json").write_text(json.dumps({"endpoint": "http://127.0.0.1:7530"}))
        captured = {}

        def fake_popen(cmd, **kwargs):
            captured["cmd"] = cmd
            captured["kwargs"] = dict(kwargs)

        # electron 包的真实布局：package.json 在，path.txt 记着可执行文件相对 dist 的路径
        (tmp / "package.json").write_text("{}")
        fake_bin = tmp / "node_modules" / "electron" / "dist" / "Electron.app" / "Contents" / "MacOS" / "Electron"
        fake_bin.parent.mkdir(parents=True)
        fake_bin.write_text("")
        (tmp / "node_modules" / "electron" / "package.json").write_text("{}")
        (tmp / "node_modules" / "electron" / "path.txt").write_text("Electron.app/Contents/MacOS/Electron\n")
        fake_out = tmp / "out" / "main" / "index.js"
        fake_out.parent.mkdir(parents=True)
        fake_out.write_text("")
        with mock.patch.object(malo, "MALO_REPO", tmp), \
                mock.patch.dict(os.environ, {"ELECTRON_RUN_AS_NODE": "1"}), \
                mock.patch.object(malo.subprocess, "Popen", side_effect=fake_popen):
            REAL_SPAWN(tmp / "broker.json", tmp / "daemon.log", debug_port=9450,
                       extra_args=["--proxy-server=http://127.0.0.1:7890"])
        # 直接起 Electron 主程序：命令头就是可执行文件本身，不经 node 包装脚本
        self.assertEqual(captured["cmd"][0], str(fake_bin))
        self.assertEqual(captured["cmd"][2:], [
            "--mode=daemon", f"--data-dir={tmp}", "--daemon-port=7530",
            "--remote-debugging-port=9450", "--proxy-server=http://127.0.0.1:7890"])
        self.assertEqual(captured["kwargs"]["cwd"], tmp)
        self.assertTrue(captured["kwargs"]["start_new_session"])
        # 带着 ELECTRON_RUN_AS_NODE，Electron 会退化成普通 node，起不了 daemon
        self.assertNotIn("ELECTRON_RUN_AS_NODE", captured["kwargs"]["env"])

    def test_a_plugin_copy_refuses_to_spawn_and_points_at_the_source_checkout(self):
        # 市场装出来的插件副本：只有技能、文档、客户端，没有 package.json，更没有运行时
        tmp = Path(self.tmp.name)
        with mock.patch.object(malo, "MALO_REPO", tmp):
            with self.assertRaisesRegex(malo.MaloError, "插件副本.*不带运行时.*SKILL.md.*malo_client.py") as caught:
                REAL_SPAWN(tmp / "broker.json", tmp / "daemon.log")
        self.assertIn(str(tmp), str(caught.exception))
        # 不许说成依赖装坏了——那会把人引到插件目录里 npm install
        self.assertNotIn("没装好", str(caught.exception))

    def test_a_full_repo_plugin_cache_copy_with_package_json_still_refuses_to_spawn(self):
        # Codex/ZCode/DSH 插件缓存目录即使带 package.json 也不允许拉起，也不触发版本对账杀掉活着的旧 daemon
        for rel in (
            Path(".codex/plugins/cache/malo-browser/0.5.0"),
            Path(".dsh/profiles/web/node_modules/malo-browser"),
        ):
            cache_copy = Path(self.tmp.name) / rel
            (cache_copy / "node_modules").mkdir(parents=True, exist_ok=True)
            (cache_copy / "package.json").write_text('{"name":"malo-browser","version":"9.9.9"}')
            with mock.patch.object(malo, "MALO_REPO", cache_copy):
                self.assertIsNone(malo._repo_version())
                with self.assertRaisesRegex(malo.MaloError, "插件副本.*请勿在插件缓存目录里 npm install.*MALO_REPO") as caught:
                    REAL_SPAWN(cache_copy / "broker.json", cache_copy / "daemon.log")
                self.assertIn(str(cache_copy), str(caught.exception))
            # MALO_REPO 误指向插件缓存目录同样拒绝
            with mock.patch.dict(os.environ, {"MALO_REPO": str(cache_copy)}):
                self.assertIsNone(malo._repo_version())
                with self.assertRaisesRegex(malo.MaloError, "MALO_REPO 指向了插件缓存目录"):
                    REAL_SPAWN(cache_copy / "broker.json", cache_copy / "daemon.log")
        # 活着的旧 daemon 不会被带 package.json 的插件缓存副本停掉
        codex_cache = Path(self.tmp.name) / ".codex" / "plugins" / "cache" / "malo-browser" / "0.5.0"
        self.daemon.version = "0.4.2"
        self.daemon.broker_file(self.broker_file)
        with mock.patch.object(malo, "MALO_REPO", codex_cache), mock.patch("os.kill") as kill:
            info = malo.ensure_daemon(broker_file=self.broker_file)
        self.assertEqual(info["version"], "0.4.2")
        kill.assert_not_called()

    def test_malo_repo_env_lets_a_plugin_copy_spawn_from_an_external_checkout(self):
        plugin_copy = Path(self.tmp.name) / "plugin-copy"
        plugin_copy.mkdir()
        repo = self.fake_repo()
        electron = self.install_electron_package(repo)
        fake_bin = self.download_electron_binary(electron)
        (repo / "out" / "main").mkdir(parents=True)
        (repo / "out" / "main" / "index.js").write_text("")
        captured = {}

        def fake_popen(cmd, **kwargs):
            captured["cmd"] = cmd
            captured["kwargs"] = dict(kwargs)

        with mock.patch.object(malo, "MALO_REPO", plugin_copy), \
                mock.patch.dict(os.environ, {"MALO_REPO": str(repo)}), \
                mock.patch.object(malo.subprocess, "Popen", side_effect=fake_popen):
            REAL_SPAWN(plugin_copy / "broker.json", plugin_copy / "daemon.log")
        self.assertEqual(Path(captured["cmd"][0]).resolve(), fake_bin.resolve())
        self.assertEqual(captured["kwargs"]["cwd"], repo.resolve())

        # MALO_REPO 指到无效目录时明确报 MALO_REPO 错误，不误报成插件副本
        missing = Path(self.tmp.name) / "not-a-repo"
        missing.mkdir()
        with mock.patch.object(malo, "MALO_REPO", plugin_copy), \
                mock.patch.dict(os.environ, {"MALO_REPO": str(missing)}):
            with self.assertRaisesRegex(malo.MaloError, "MALO_REPO 指向的目录没有 package.json"):
                REAL_SPAWN(plugin_copy / "broker.json", plugin_copy / "daemon.log")

    def test_a_plugin_copy_fails_before_logging_a_spawn(self):
        tmp = Path(self.tmp.name)
        self.broker_file.write_text(json.dumps({"endpoint": "http://127.0.0.1:27460"}))
        with mock.patch.object(malo, "MALO_REPO", tmp):
            with self.assertRaisesRegex(malo.MaloError, "插件副本"):
                malo.ensure_daemon(broker_file=self.broker_file)
        self.stderr.seek(0)
        self.assertNotIn("后台拉起", self.stderr.read())

    def fake_repo(self) -> Path:
        """源码仓的起点：只有 package.json，依赖、Electron 二进制、构建产物由用例逐样补上。"""
        repo = Path(self.tmp.name) / "repo"
        repo.mkdir()
        (repo / "package.json").write_text("{}")
        return repo

    def spawn_failure(self, repo: Path) -> malo.MaloError:
        with mock.patch.object(malo, "MALO_REPO", repo):
            with self.assertRaises(malo.MaloError) as caught:
                REAL_SPAWN(repo / "broker.json", repo / "daemon.log")
        return caught.exception

    def install_electron_package(self, repo: Path) -> Path:
        """npm install 之后的 node_modules/electron：包在，二进制还没下载。"""
        electron = repo / "node_modules" / "electron"
        electron.mkdir(parents=True)
        (electron / "package.json").write_text("{}")
        return electron

    def download_electron_binary(self, electron: Path) -> Path:
        """npx install-electron 之后：path.txt 记下可执行文件相对 dist 的路径，dist 里有了它。"""
        fake_bin = electron / "dist" / "Electron.app" / "Contents" / "MacOS" / "Electron"
        fake_bin.parent.mkdir(parents=True)
        fake_bin.write_text("")
        (electron / "path.txt").write_text("Electron.app/Contents/MacOS/Electron\n")
        return fake_bin

    def test_spawning_fails_loudly_when_dependencies_are_not_installed(self):
        repo = self.fake_repo()
        error = self.spawn_failure(repo)
        self.assertRegex(str(error), "未装依赖.*npm install")
        self.assertIn(f"cd {repo} && npm install", str(error))

    def test_a_fresh_install_has_no_electron_binary_and_npm_install_is_not_the_fix(self):
        # electron 包没有安装脚本：npm install 之后二进制还没下载，再跑 npm install 也不会有
        repo = self.fake_repo()
        electron = self.install_electron_package(repo)
        error = self.spawn_failure(repo)
        self.assertRegex(str(error), "Electron 二进制还没下载.*npx install-electron")
        self.assertIn(f"cd {repo} && npx install-electron", str(error))
        self.assertNotRegex(str(error), r"&&\s*npm install\b")
        # 下载之后的下一条报错：还没构建
        self.download_electron_binary(electron)
        error = self.spawn_failure(repo)
        self.assertRegex(str(error), "未构建.*out/main 缺失")
        self.assertIn(f"cd {repo} && npm run build", str(error))

    def test_spawning_fails_loudly_when_the_electron_executable_is_missing(self):
        repo = self.fake_repo()
        electron = self.install_electron_package(repo)
        (electron / "path.txt").write_text("Electron.app/Contents/MacOS/Electron")
        # 构建产物也还没有：可执行文件的检查在前，先报它
        self.assertRegex(str(self.spawn_failure(repo)), "Electron 可执行文件缺失")

    def test_an_occupied_port_with_a_custom_broker_file_points_at_a_separate_daemon(self):
        # 独立 data-dir 的客户端：broker 文件是全新的，端口上却有别的进程（多半是共用 daemon）
        custom = Path(self.tmp.name) / "separate" / "broker.json"
        with mock.patch.object(malo, "_port_open", return_value=True):
            with self.assertRaisesRegex(
                    malo.MaloError,
                    "没有 broker token.*另一个 data-dir 的 daemon.*不会被复用.*docs/malo-browser.md.*每个消费方用独立 data-dir") as caught:
                malo.ensure_daemon(broker_file=custom)
        self.assertNotRegex(str(caught.exception), "不是 malo daemon，或文件损坏")
        self.assertIn(str(custom), str(caught.exception))
        # 默认 broker 文件：文案不变
        default = Path(self.tmp.name) / "default" / "broker.json"
        with mock.patch.object(malo, "BROKER_JSON", default), \
                mock.patch.object(malo, "_port_open", return_value=True):
            with self.assertRaisesRegex(malo.MaloError, "没有 broker token（不是 malo daemon，或文件损坏），不拉起也不复用"):
                malo.ensure_daemon()

    def test_custom_broker_cold_start_requires_explicit_daemon_port_and_forwards_it(self):
        fresh_custom = Path(self.tmp.name) / "isolated" / "broker.json"
        with mock.patch.object(malo, "_port_open", return_value=False):
            with self.assertRaisesRegex(malo.MaloClientError, "daemon_port"):
                malo.ensure_daemon(broker_file=fresh_custom)
        for bad_port in (0, -1, 70000, True, "7530"):
            with self.assertRaises(ValueError):
                malo.ensure_daemon(broker_file=fresh_custom, daemon_port=bad_port)  # type: ignore[arg-type]

        repo = self.fake_repo()
        electron = self.install_electron_package(repo)
        self.download_electron_binary(electron)
        (repo / "out" / "main").mkdir(parents=True)
        (repo / "out" / "main" / "index.js").write_text("")
        captured = {}

        def fake_popen(cmd, **kwargs):
            captured["cmd"] = cmd
            self.daemon.broker_file(fresh_custom)

        with mock.patch.object(malo, "MALO_REPO", repo), \
                mock.patch.object(malo, "_port_open", return_value=False), \
                mock.patch.object(malo, "_spawn_daemon", wraps=REAL_SPAWN), \
                mock.patch.object(malo.subprocess, "Popen", side_effect=fake_popen):
            info = malo.ensure_daemon(broker_file=fresh_custom, daemon_port=7540)
        self.assertIn("--daemon-port=7540", captured["cmd"])
        self.assertEqual(info["token"], BROKER_TOKEN)

    def test_wait_ready_uses_adaptive_fast_polling(self):
        sleeps = []
        ready_broker = Path(self.tmp.name) / "fast" / "broker.json"
        ready_broker.parent.mkdir(parents=True)

        def fake_sleep(seconds):
            sleeps.append(seconds)
            if len(sleeps) == 2:
                self.daemon.broker_file(ready_broker)

        with mock.patch.object(malo.time, "sleep", side_effect=fake_sleep):
            info = malo._wait_ready(ready_broker, 5.0, None, ready_broker.parent / "daemon.log", lambda: None)
        self.assertEqual(info["token"], BROKER_TOKEN)
        self.assertEqual(len(sleeps), 2)
        self.assertTrue(all(step <= 0.11 for step in sleeps), f"expected 0.1s fast polling, got {sleeps}")


class ImportGuardTests(unittest.TestCase):
    def test_import_requires_an_explicit_domain_list(self):
        lease = mock.Mock()
        lease._post.return_value = {"ok": True}
        malo.import_profile_login(lease, "work", "http://127.0.0.1:9223", [" example.com "], 30)
        lease._post.assert_called_once_with("/v1/profiles/work/import", {
            "cdp_url": "http://127.0.0.1:9223", "domains": ["example.com"],
            "session_cookie_ttl_days": 30})
        for bad in (None, [], [""]):
            with self.assertRaises(ValueError):
                malo.import_profile_login(lease, "work", "http://127.0.0.1:9223", bad)


if __name__ == "__main__":
    sys.exit(unittest.main())
