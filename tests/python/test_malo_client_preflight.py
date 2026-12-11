"""malo_client 账户预检、CLI 与波浪号路径扩展的离线回归用例。"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

CLIENT = Path(__file__).resolve().parents[2] / "clients" / "python" / "malo_client.py"
spec = importlib.util.spec_from_file_location("malo_client_preflight_under_test", CLIENT)
malo = importlib.util.module_from_spec(spec)
spec.loader.exec_module(malo)

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_malo_client import BROKER_TOKEN, FakeDaemon  # noqa: E402


def valid_account(**overrides) -> dict:
    base = {
        "origin": "https://app.example.com",
        "login_url": "https://app.example.com/login",
        "username": "alice@example.com",
        "password_env": "MALO_TEST_WORK_PASS",
        "username_selector": "input[name=email]",
        "password_selector": "input[name=password]",
        "submit_selector": "button[type=submit]",
        "success_selector": "#ok",
    }
    base.update(overrides)
    return base


class AccountPreflightAndCliTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def _write_accounts(self, accounts: dict, mode: int = 0o600) -> Path:
        file_path = self.root / "accounts.json"
        file_path.write_text(json.dumps({"schema_version": 1, "accounts": accounts}), encoding="utf-8")
        os.chmod(file_path, mode)
        return file_path

    def test_list_accounts_reports_metadata_and_readiness_without_secrets(self):
        secret = "super-secret-value-987"
        store = self._write_accounts({
            "work-app": valid_account(),
            "staging": valid_account(
                origin="https://stage.example.com:8443",
                login_url="https://stage.example.com:8443/signin",
                username="bob@example.com",
                password_env="MALO_TEST_STAGE_PASS",
                profile="stage-shared",
                success_selector=None,
                success_url="/home",
            ),
        })
        # 去掉 None 的键以保持 JSON 与 schema 一致
        raw = json.loads(store.read_text(encoding="utf-8"))
        del raw["accounts"]["staging"]["success_selector"]
        store.write_text(json.dumps(raw), encoding="utf-8")
        os.chmod(store, 0o600)

        with mock.patch.dict(os.environ, {"MALO_TEST_WORK_PASS": secret}, clear=False):
            os.environ.pop("MALO_TEST_STAGE_PASS", None)
            report = malo.list_accounts(store)
        self.assertTrue(report["exists"])
        self.assertNotIn(secret, json.dumps(report))
        self.assertNotIn("alice@example.com", json.dumps(report))
        self.assertEqual([item["id"] for item in report["accounts"]], ["staging", "work-app"])
        staging, work = report["accounts"]
        self.assertEqual(
            (staging["domain"], staging["profile"], staging["has_username"], staging["has_password"]),
            ("stage.example.com", "stage-shared", True, False),
        )
        self.assertEqual(
            (work["domain"], work["profile"], work["has_username"], work["has_password"]),
            ("app.example.com", "work-app", True, True),
        )

    def test_default_ports_80_and_443_match_canonical_origin(self):
        store = self._write_accounts({
            "tls-default": valid_account(
                origin="https://app.example.com:443",
                login_url="https://app.example.com/login",
            ),
            "http-default": valid_account(
                origin="http://app.example.com",
                login_url="http://app.example.com:80/login",
            ),
        })
        report = malo.list_accounts(store)
        by_id = {item["id"]: item for item in report["accounts"]}
        self.assertEqual(by_id["tls-default"]["origin"], "https://app.example.com")
        self.assertEqual(by_id["http-default"]["origin"], "http://app.example.com")

    def test_list_accounts_enforces_0600_outside_git_and_no_inline_password(self):
        wide = self._write_accounts({}, mode=0o644)
        with self.assertRaisesRegex(malo.MaloError, "0600"):
            malo.list_accounts(wide)

        inline = self._write_accounts({"bad": valid_account(password="inline-secret")})
        with self.assertRaisesRegex(malo.MaloError, "明文 password"):
            malo.list_accounts(inline)

        in_git = self.root / "repo" / "accounts.json"
        (self.root / "repo" / ".git").mkdir(parents=True)
        in_git.write_text(json.dumps({"schema_version": 1, "accounts": {}}))
        os.chmod(in_git, 0o600)
        with self.assertRaisesRegex(malo.MaloError, "git worktree"):
            malo.list_accounts(in_git)

    def test_schema_parity_requires_username_and_three_selectors(self):
        for missing_key in ("username", "username_selector", "password_selector", "submit_selector"):
            acc = valid_account()
            del acc[missing_key]
            store = self._write_accounts({"missing": acc})
            with self.assertRaisesRegex(malo.MaloError, missing_key):
                malo.list_accounts(store)

            empty_acc = valid_account(**{missing_key: ""})
            store_empty = self._write_accounts({"empty": empty_acc})
            with self.assertRaisesRegex(malo.MaloError, missing_key):
                malo.list_accounts(store_empty)

    def test_non_utf8_file_fails_with_malo_error_and_cli_exit_2(self):
        bad_utf8 = self.root / "bad-utf8.json"
        bad_utf8.write_bytes(b"\xff\xfe\x00\x00not-utf8")
        os.chmod(bad_utf8, 0o600)
        with self.assertRaisesRegex(malo.MaloError, "不是合法 UTF-8 JSON"):
            malo.list_accounts(bad_utf8)

        out = io.StringIO()
        with mock.patch("sys.stdout", out):
            rc = malo._cli(["accounts", "--accounts", str(bad_utf8), "--json"])
        self.assertEqual(rc, 2)
        payload = json.loads(out.getvalue())
        self.assertIs(payload["ok"], False)
        self.assertIn("UTF-8", payload["error"])

    def test_fifo_non_regular_file_is_rejected_without_blocking(self):
        fifo = self.root / "fifo.json"
        os.mkfifo(fifo, 0o600)
        os.chmod(fifo, 0o600)
        with self.assertRaisesRegex(malo.MaloError, "普通文件"):
            malo.list_accounts(fifo)

    def test_unreadable_accounts_directory_fails_loud(self):
        if os.geteuid() == 0:
            self.skipTest("root bypasses chmod 000")
        locked_dir = self.root / "locked-accounts"
        locked_dir.mkdir(mode=0o700)
        os.chmod(locked_dir, 0o000)
        try:
            with self.assertRaisesRegex(malo.MaloError, "无法读取账户目录"):
                malo.list_accounts(locked_dir)
        finally:
            os.chmod(locked_dir, 0o700)

    def test_ensure_daemon_expands_tilde_for_broker_file_and_log_path(self):
        fake_home = self.root / "fake-home"
        broker_dir = fake_home / ".custom-malo"
        broker_dir.mkdir(parents=True)
        daemon = FakeDaemon()
        try:
            daemon.broker_file(broker_dir / "broker.json")
            with mock.patch.dict(os.environ, {"HOME": str(fake_home)}):
                info = malo.ensure_daemon(
                    broker_file="~/.custom-malo/broker.json",
                    log_path="~/.custom-malo/custom.log",
                )
            self.assertEqual(info["token"], BROKER_TOKEN)
            self.assertFalse((Path("~") / ".custom-malo").exists())
        finally:
            daemon.stop()

    def test_cli_accounts_and_status_json_never_expose_secrets_or_tokens(self):
        store = self._write_accounts({"demo": valid_account(password_env="MALO_CLI_TEST_PASS")})
        daemon = FakeDaemon()
        broker = daemon.broker_file(self.root / "broker.json")
        try:
            out = io.StringIO()
            with mock.patch.dict(os.environ, {"MALO_CLI_TEST_PASS": "cli-secret-xyz"}), \
                    mock.patch("sys.stdout", out):
                rc_acc = malo._cli(["accounts", "--accounts", str(store), "--json"])
            self.assertEqual(rc_acc, 0)
            self.assertNotIn("cli-secret-xyz", out.getvalue())
            parsed_acc = json.loads(out.getvalue())
            self.assertEqual(parsed_acc["accounts"][0]["id"], "demo")
            self.assertTrue(parsed_acc["accounts"][0]["has_password"])

            out_st = io.StringIO()
            with mock.patch("sys.stdout", out_st):
                rc_st = malo._cli(["status", "--broker-file", str(broker), "--json"])
            self.assertEqual(rc_st, 0)
            self.assertNotIn(BROKER_TOKEN, out_st.getvalue())
            parsed_st = json.loads(out_st.getvalue())
            self.assertTrue(parsed_st["running"])
            self.assertEqual(parsed_st["leases"], 0)
        finally:
            daemon.stop()


if __name__ == "__main__":
    sys.exit(unittest.main())
