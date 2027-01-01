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
        self.before = {"web": dict(id="web-id", image=OLD, files=["base"], hashes=["hash"]), "worker": "first"}
        self.snapshot.return_value = self.before
        self.compose.return_value = CID
        self.origin.return_value = "192.0.2.1"
        self.info.return_value = dict(Image=NEW, NetworkSettings={"Networks": {h.NET: {"IPAddress": "172.18.0.3"}}})
        self.image.side_effect = lambda tag: OLD if tag == "base" else NEW
        self.checked_config.side_effect = lambda files, role: dict(image=files[-1])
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
        def replace(files, image, role):
            after["web"] = dict(image=image, files=files)
        self.replace.side_effect = replace
        h.release(OLD, NEW, False)
        self.replace.assert_called_once()
        self.smoke.assert_called_with(h.WEB)

    def api_fixture(self):
        self.before["api"] = dict(image=OLD, files=["base"], hashes=["hash"])
        self.compose.side_effect = ["4"*64, CID]
        self.info.side_effect = [
            dict(Image=NEW, HostConfig={"PortBindings": {}}, NetworkSettings={
                "Networks": {h.NET: {"Aliases": ["api-transition"], "IPAddress": "172.18.0.7"}}}),
            dict(Image=OLD, Config={"Env": ["API_BASE_URL=http://172.18.0.7:3001"]},
                 NetworkSettings={"Networks": {h.NET: {"IPAddress": "172.18.0.3"}}})]
        for name in ("verify_api", "drain", "stop_preview"):
            mock = patch.object(h, name)
            setattr(self, name, mock.start())
            self.addCleanup(mock.stop)

    def test_api_drains_before_replacing_only_api(self):
        self.api_fixture()
        after = dict(self.before)
        self.snapshot.side_effect = [self.before] * 4 + [after]

        def replace(files, image, role):
            self.drain.assert_called_once()
            self.assertEqual(role, "api")
            after[role] = dict(image=image, files=files)
        self.replace.side_effect = replace
        h.release(OLD, NEW, False, role="api")
        self.replace.assert_called_once()
        self.assertIn("API_BASE_URL=http://172.18.0.7:3001", self.compose.call_args.args)
        self.assertEqual([call.args[0] for call in self.stop_preview.call_args_list], [CID, "4"*64])

    def test_api_rollback(self):
        self.api_fixture()
        self.replace.side_effect = [RuntimeError("failed candidate"), None]
        with patch.object(h, "digest", return_value="hash"), self.assertRaisesRegex(RuntimeError, "failed candidate"):
            h.release(OLD, NEW, False, role="api")
        self.assertEqual([call.args[1:] for call in self.replace.call_args_list], [(NEW, "api"), (OLD, "api")])

    def test_busy_origin_keeps_api(self):
        self.api_fixture()
        self.drain.side_effect = RuntimeError("busy")
        with self.assertRaisesRegex(RuntimeError, "busy"):
            h.release(OLD, NEW, False, role="api")
        self.replace.assert_not_called()

    def test_connections(self):
        tcp = "head\n0: 00000000:0BB8 00000000:0000 0A\n1: 0100007F:0BB8 0100007F:AAAA 01\n"
        self.assertEqual(h.external_connections(tcp), 0)
        self.assertEqual(h.external_connections(tcp + "2: 040012AC:0BB8 030012AC:BBBB 01\n"), 1)

    def test_parallel_release_fails_without_waiting(self):
        with patch.object(h, "ROOT", h.STATE):
            with h.release_lock(), self.assertRaises(BlockingIOError):
                with h.release_lock():
                    self.fail("second entry took the lock")
            with h.release_lock():
                pass

    def test_api_does_not_revert_another_release(self):
        self.api_fixture()
        self.replace.side_effect = RuntimeError("failed")
        live = self.info.side_effect
        self.info.side_effect = [*live, dict(Image="other")]
        original = self.run.side_effect
        self.run.side_effect = lambda cmd, *args, **kw: (
            "foreign" if args[:2] == ("ps", "-aq") else original(cmd, *args, **kw))
        with self.assertRaisesRegex(RuntimeError, "rollback stopped"):
            h.release(OLD, NEW, False, role="api")
        self.replace.assert_called_once()

    def test_alias_collision(self):
        self.api_fixture()
        api, web = self.info.side_effect
        api["NetworkSettings"]["Networks"][h.NET]["Aliases"].append("api")
        self.info.side_effect = [api, web]
        with self.assertRaisesRegex(RuntimeError, "unexpected API preview"):
            h.release(OLD, NEW, False, role="api")
        self.stop_preview.assert_called_once_with("4"*64)
        self.public.assert_not_called()

    def test_rotation_preserves_two_distinct_versions(self):
        self.run.side_effect = [OLD, "", ""]
        h.protect_previous("api", NEW)
        self.assertEqual([c.args[2:] for c in self.run.call_args_list[1:]],
                         [(OLD, "autohot-local:api-previous-good"), (NEW, "autohot-local:api-last-good")])
        self.run.reset_mock()
        self.run.side_effect = [NEW, ""]
        h.protect_previous("api", NEW)
        self.assertEqual(self.run.call_count, 2)
