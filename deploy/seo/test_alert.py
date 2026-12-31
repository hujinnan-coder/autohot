import json
import unittest
from datetime import datetime, timedelta, timezone

import alert


class AlertTest(unittest.TestCase):
    def setUp(self):
        self.state = {}
        self.calls = []
        self.now = datetime(2026, 12, 31, 1, 45, tzinfo=timezone.utc)

    def tick(self, hour, bad=False, status="sent", replay=0, failed=False):
        now = self.now + timedelta(hours=hour)
        path = "/items/" + str(hour)
        item = {"path": path, "reason": "正文图片缺少 alt 属性 × " + str(hour)}
        report = dict(at=(now - timedelta(hours=replay)).isoformat(),
                      issues=[{"path": path, "reason": "HTTP 503"}] if failed else [],
                      warnings=[item, item] if bad else [], pages={"/": {}, path: {}},
                      maps=dict.fromkeys(range(7), 1))
        state = json.loads(json.dumps(self.state))

        def save(data):
            self.state = json.loads(json.dumps(data))

        def send(lines):
            self.assertIn("inflight", self.state)
            self.calls.append(lines)
            return status

        alert.process(state, report, now, save, send)

    def test_rotating_samples_restart_replay_and_recovery(self):
        self.tick(0, True)
        self.tick(1, True, replay=1)
        self.assertFalse(self.calls)
        self.tick(6, True)
        self.tick(12, True)
        self.tick(13, failed=True)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0][0], "异常 1 项")
        self.tick(14)
        self.tick(14)
        self.assertEqual([x[0] for x in self.calls], ["异常 1 项", "恢复 1 项"])

    def test_quiet_hours_and_disabled(self):
        self.tick(12, True)
        self.tick(18, True)
        self.assertFalse(self.calls)
        with self.assertRaises(RuntimeError):
            self.tick(23, True, "disabled", replay=5)
        self.assertNotIn("sent", self.state)
        self.tick(24, True)
        self.assertEqual(len(self.calls), 2)

    def test_uncertain_delivery_stops_replay(self):
        self.tick(0, True)
        for hour in (6, 12):
            with self.assertRaises(RuntimeError):
                self.tick(hour, True, "unknown")
        self.assertEqual(len(self.calls), 1)
        self.assertNotIn("sent", self.state)

    def test_gap_breaks_streak_and_reports_staleness_once(self):
        self.tick(0, True)
        self.tick(8, True, replay=8)
        self.tick(9, True, replay=9)
        self.assertEqual(len(self.calls), 1)
        self.assertIn(alert.STALE, self.calls[0])
        self.tick(12, True)
        self.assertEqual(self.calls[-1][0], "恢复 1 项")
        self.assertFalse(self.state["active"])

    def test_batch_and_transient(self):
        self.tick(0, True)
        self.tick(6)
        self.assertFalse(self.calls)
        self.tick(7, True, failed=True)
        self.tick(8, True, failed=True)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0][0], "异常 2 项")

    def test_out_of_order_report_cannot_reset_or_trigger(self):
        self.tick(0, True)
        self.tick(1, replay=2)
        self.assertFalse(self.calls)
        self.tick(6, True)
        self.assertEqual(len(self.calls), 1)

    def test_quiet_transient_does_not_send_recovery(self):
        self.tick(12, True)
        self.tick(18, True)
        self.tick(23)
        self.assertFalse(self.calls)

    def test_malformed_report_and_untrusted_text(self):
        state = {}
        self.assertIn(alert.STALE, alert.evaluate(state, {}, self.now))
        key = alert.problem({"path": "/items/id", "reason": "HTTPError: <at id=all>\n"})
        self.assertNotIn("<at", key)

    def test_latest_daily_rollover_keeps_one_incident_separate_from_archive(self):
        self.assertEqual(alert.route("/daily/archive"), "/daily/archive")
        state = {}
        for i, day in enumerate(("2026-12-30", "2026-12-31", "2027-01-01")):
            now = self.now + timedelta(hours=6*i)
            path = "/daily/" + day
            report = dict(at=now.isoformat(), pages={path: {}}, maps={},
                          issues=[dict(path=path, reason="日报描述日期不符")], warnings=[])
            lines = alert.evaluate(state, report, now)
            self.assertEqual(bool(lines), i == 1)
            state["sent"] = state["active"]
