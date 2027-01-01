import argparse
import contextlib
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent/"web-release"))
import permit
import broker
import handoff as h

OLD = "sha256:" + "a"*64
NEW = "sha256:" + "b"*64


class Tests(unittest.TestCase):
    def setUp(self):
        s = contextlib.ExitStack()
        self.addCleanup(s.close)
        folder = Path(s.enter_context(tempfile.TemporaryDirectory()))
        s.enter_context(patch.object(permit, "STORE", folder))
        self.state = {"api": {"image": OLD}, "web": {"image": OLD}, "worker": "v1"}
        self.snapshot = s.enter_context(patch.object(h, "snapshot", return_value=self.state))
        s.enter_context(patch.object(h, "image", return_value=NEW))
        self.args = argparse.Namespace(service="web", expected=OLD, candidate=None, preview=True, canary=False)

    def test_login_denies_interactive_and_arbitrary_commands(self):
        for cmd in ("", "sh", "docker ps", "docker compose version", "sudo docker ps", "scp -t /tmp", "status\n", "run ../a"):
            p = subprocess.run([sys.executable, HERE/"login", "-c", "publish"],
                               env={"SSH_ORIGINAL_COMMAND": cmd}, capture_output=True)
            self.assertEqual(p.stderr.strip(), b"DENIED")
            self.assertNotEqual(p.returncode, 0)

    def test_no_command_interpolation(self):
        with patch.object(subprocess, "run") as run:
            for raw in (b"run /etc/passwd", b"run " + b"a"*32 + b"\n", b"status; id", b"--candidate x", b""):
                self.assertEqual(broker.handle(raw), b"DENIED")
            run.assert_not_called()

    def test_no_ticket_no_release(self):
        with patch.object(subprocess, "run") as run, self.assertRaises(FileNotFoundError):
            broker.handle(b"run " + b"1"*32)
        run.assert_not_called()

    def test_ticket_passes_only_identifier(self):
        t = permit.issue(self.args)
        with patch.object(subprocess, "run") as run:
            run.return_value.returncode = 0
            self.assertEqual(broker.handle(("run " + t).encode()), b"OK completed")
            self.assertEqual(run.call_args.args[0], [broker.LAUNCH, "--permit", t])

    def test_expiration(self):
        with patch.object(permit.time, "time", return_value=0):
            t = permit.issue(self.args)
        with self.assertRaises(RuntimeError):
            permit.execute(t)

    def test_tool_rotation(self):
        t = permit.issue(self.args)
        with patch.object(h, "HERE", Path("/different")), self.assertRaises(RuntimeError):
            permit.execute(t)

    def test_candidate_and_replay(self):
        self.args.preview = False
        self.args.candidate = NEW
        self.args.service = "api"
        t = permit.issue(self.args)
        with patch.object(h, "release") as release:
            permit.execute(t)
            with self.assertRaises(FileNotFoundError):
                permit.execute(t)
            release.assert_called_once_with(OLD, NEW, False, False, "api", baseline=h.fingerprint(self.state))

    def test_changed_base(self):
        self.args.expected = NEW
        with self.assertRaisesRegex(RuntimeError, "base changed"):
            permit.issue(self.args)

    def test_parallel_change_invalidates_permit_before_preview(self):
        t = permit.issue(self.args)
        self.state["worker"] = "v2"
        with patch.object(h, "verify_web") as verify, self.assertRaisesRegex(RuntimeError, "baseline changed"):
            permit.execute(t)
        verify.assert_not_called()
        self.assertFalse(permit.path(t).exists())

    def test_status_redacts_unexpected_output(self):
        with patch.object(subprocess, "check_output", return_value=b"private\nprivate"):
            self.assertEqual(broker.handle(b"status"), b"UNAVAILABLE")

    def test_image_tags_not_allowed(self):
        self.args.candidate = "stable"
        with self.assertRaises(RuntimeError):
            permit.issue(self.args)

    def test_proposal_is_only_a_reference(self):
        with patch.object(subprocess, "run") as run, patch.object(permit, "issue") as issue:
            self.assertEqual(broker.handle(f"propose api {OLD} {NEW}".encode()), b"OK recorded for review")
            self.assertEqual(broker.handle(f"propose db {OLD} {NEW}".encode()), b"DENIED")
            issue.assert_not_called()
            run.assert_not_called()

    def test_recent_never_outputs_command_or_configuration(self):
        import json
        with patch.object(h, "STATE", permit.STORE):
            folder = h.STATE/"20270101090000-aabbccdd"
            folder.mkdir()
            for kind in ("before", "after"):
                data = {"web": {"id": kind}, "api": {"id": "same"}, "secret": "private"}
                (folder/(kind + ".json")).write_text(json.dumps(data))
            self.assertEqual(broker.handle(b"recent"), b"OK 20270101090000 web after")
