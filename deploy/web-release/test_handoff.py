import contextlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, Mock

import handoff as h
import probe

OLD, NEW = ("sha256:" + digit * 64 for digit in "12")
CID = "3" * 64


class Tests(unittest.TestCase):
    def test_scope_and_cleanup(self):
        with patch.object(h, "run") as run:
            with self.assertRaises(InterruptedError):
                with h.divert("eth0", "192.0.2.2", "172.18.0.3"):
                    data = run.call_args.kwargs["data"]
                    self.assertIn('iifname "eth0" ip daddr @origin tcp dport 80', data)
                    self.assertIn("192.0.2.2 timeout 600s", data)
                    raise InterruptedError()
            run.assert_called_with("nft", "delete", "table", "ip", h.TABLE)

    def test_timing(self):
        with patch.object(probe.subprocess, "run", return_value=Mock(
                stdout="200 .01 .21 .31 .41 .42 192.0.2.2", returncode=0)):
            self.assertEqual(probe.measure()["phases"], dict(dns=10, connect=200, tls=100, wait=100, body=10))

    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        state = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(h, "STATE", state))
        for name in ("compose run snapshot image info checked_config origin verify_web check_images "
                     "assets public ready smoke hits replace").split():
            setattr(self, name, stack.enter_context(patch.object(h, name)))
        stack.enter_context(patch.object(h.subprocess, "run", return_value=Mock(returncode=1)))
        self.before = {"web": dict(image=OLD, files=["base"], hashes=["hash"]), "worker": "first"}
        self.snapshot.return_value = self.before
        self.compose.return_value = CID
        self.origin.return_value = "192.0.2.1"
        self.info.return_value = dict(Image=NEW, NetworkSettings={"Networks": {h.NET: {"IPAddress": "172.18.0.3"}}})
        self.image.side_effect = lambda tag: OLD if tag == "base" else NEW
        self.checked_config.side_effect = lambda files: dict(image=files[-1])
        self.assets.return_value = {"style"}
        self.hits.return_value = 2
        self.run.side_effect = lambda cmd, *args, **kw: {
            "iptables": "-d 172.18.0.3/32 --dport 3000 -j ACCEPT", "nft": "",
            "docker": "127.0.0.1:3012" if args[0] == "port" else ""}[cmd]

    def test_drift(self):
        self.snapshot.side_effect = [self.before, dict(self.before, worker="changed")]
        with self.assertRaisesRegex(RuntimeError, "another release"):
            h.release(OLD, NEW, False)
        self.replace.assert_not_called()
        self.public.assert_not_called()

    def test_missing_assets(self):
        self.assets.side_effect = [{"old"}, {"new"}]
        with self.assertRaisesRegex(RuntimeError, "historical assets"):
            h.release(OLD, NEW, False)
        self.replace.assert_not_called()

    @patch("handoff.time.sleep")
    def test_reused_connection(self, sleep):
        self.hits.side_effect = [0, 0, 1]
        h.confirm_traffic()
        self.assertEqual(self.public.call_count, 3)
        self.assertEqual(sleep.call_count, 2)

    @patch("handoff.time.sleep")
    def test_no_ingress(self, sleep):
        self.hits.return_value = 0
        with self.assertRaisesRegex(RuntimeError, "no handoff"):
            h.release(OLD, NEW, False)
        self.replace.assert_not_called()

    def test_recover(self):
        with patch.object(h, "digest", return_value="hash"):
            self.replace.side_effect = [RuntimeError("unhealthy"), None]
            with self.assertRaisesRegex(RuntimeError, "unhealthy"):
                h.release(OLD, NEW, False)
            self.assertEqual([call.args[1] for call in self.replace.call_args_list], [NEW, OLD])
            self.smoke.assert_called_with(h.WEB)

    def test_success(self):
        after = dict(self.before)
        self.snapshot.side_effect = [self.before] * 3 + [after]
        def replace(files, image):
            after["web"] = dict(image=image, files=files)
        self.replace.side_effect = replace
        h.release(OLD, NEW, False)
        self.replace.assert_called_once()
        self.smoke.assert_called_with(h.WEB)
