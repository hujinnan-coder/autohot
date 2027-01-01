import copy
import json
from pathlib import Path
import tempfile
import unittest
from datetime import date
from unittest.mock import Mock, patch

import check
import cleanup
import watch


class Guard(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)
        self.current = {r: [r, "image", "then", "healthy"] for r in watch.ROLES}
        self.state = dict(current=copy.deepcopy(self.current), at=0)
        self.send = Mock(return_value="sent")
        self.save = Mock()

    def tick(self, changes=()):
        watch.reconcile(self.state, copy.deepcopy(self.current), 0, self.path, changes)
        watch.notify(self.state, self.save, self.send)

    def test_recreation_and_dedup(self):
        self.current["web"][0] = "new"
        self.current["api"][3] = "unhealthy"
        for _ in range(4):
            self.tick()
        self.send.assert_called_once()
        self.current["api"][3] = "healthy"
        self.tick()
        self.send.assert_called_once()
        self.tick()
        self.tick()
        self.assertEqual(self.send.call_count, 2)

    def test_same_container_restart(self):
        self.current["worker"][2] = "now"
        self.tick()
        self.send.assert_called_once()

    def test_short_lived_pause(self):
        self.tick(["db"])
        self.send.assert_called_once()

    def test_uncertain_no_retry(self):
        self.send.return_value = "unknown"
        for _ in range(3):
            with self.assertRaises(RuntimeError):
                self.tick(["api"])
        self.send.assert_called_once()

    def test_receipts_and_parallel_change(self):
        def record(path):
            path.write_text(json.dumps({r: dict(id=c[0], image=c[1], started=c[2])
                                        for r, c in self.current.items()}))
        for i, filename in enumerate(("after.json", "rollback.json")):
            folder = self.path / str(i)
            folder.mkdir()
            record(folder/"before.json")
            self.current["web"][0] += "2"
            record(folder/filename)
            self.tick(["web"])
            self.send.assert_not_called()
        self.current["api"][0] = "unknown"
        self.tick()
        self.send.assert_called_once()

    def test_lint(self):
        for line in ("docker compose -p aihot up -d", "docker restart aihot-web-1",
                     "dc(paths, 'up','-d',role)", "docker container rm -f aihot-api-1"):
            self.assertTrue(check.unsafe(line))
        self.assertFalse(check.unsafe("docker exec aihot-api-1 node job.ts"))
        self.assertFalse(check.unsafe("autohot-release --service api --canary"))

    @patch("cleanup.protected")
    @patch("cleanup.docker")
    def test_cleanup(self, docker, protected):
        docker.side_effect = ["autohot-local:release-a a 2026-01-01 UTC\n"
                              "aihot-app:rollback-b b 2026-01-01 UTC\n"
                              "autohot-local:release-c c 2026-02-10 UTC\n"
                              "other:release-x x 2026-01-01 UTC\n"
                              "autohot-local:release-d d 2026-01-01 UTC", "d", ""]
        protected.side_effect = [{"a"}, {"a", "b"}, {"a", "b"}]
        cleanup.clean(date(2026, 2, 1), False)
        docker.assert_called_with("image", "rm", "autohot-local:release-d")
        self.assertEqual(docker.call_count, 3)

    def test_lock_exclusion(self):
        with patch.object(cleanup, "LOCK", self.path/"lock"), patch.object(cleanup, "docker") as docker:
            with cleanup.LOCK.open("a") as f:
                cleanup.fcntl.flock(f, cleanup.fcntl.LOCK_EX)
                cleanup.main()
            docker.assert_not_called()

    @patch("cleanup.protected", return_value=set())
    @patch("cleanup.docker")
    def test_dry_run_and_tag_drift(self, docker, protected):
        row = "autohot-local:release-a a 2026-01-01 UTC"
        docker.side_effect = [row, "a", row, "b"]
        cleanup.clean(date(2026, 2, 1), True)
        with self.assertRaises(RuntimeError):
            cleanup.clean(date(2026, 2, 1), False)
        self.assertEqual(docker.call_count, 4)

    def test_offline_worker_delayed_alert(self):
        self.current["worker"][3] = "exited"
        watch.reconcile(self.state, copy.deepcopy(self.current), 0, self.path)
        self.current["worker"][3] = "none"
        self.tick()
        self.send.assert_called_once()
        self.tick()
        self.assertEqual(self.send.call_count, 2)

    @patch("watch.subprocess.check_output", return_value="aihot-api-1\napi-transition-123\naihot-db-1\n")
    def test_events_ignore_previews(self, command):
        self.assertEqual(watch.events(100, 150), {"api", "db"})

    def test_rotation_does_not_authorize_foreign_work(self):
        self.current["db"][1] = "different"
        self.tick()
        self.send.assert_called_once()
