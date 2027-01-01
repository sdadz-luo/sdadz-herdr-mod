import os
import unittest
from unittest.mock import patch

import terminals as term


class Terminals(unittest.TestCase):
    def setUp(self):
        self.t = dict(address="t2", state="live", cwd=os.getcwd(), pid=2, created_ms=23, turn=3,
                      foreground=dict(name="claude.exe", pid=4),
                      status=dict(app="claude-code", state="idle"))
        self.expected = term.identity(self.t, ".")
        self.get = self.enterContext(patch("terminals.get", return_value=self.t))
        self.call = self.enterContext(patch("terminals.call", return_value={"turn": 3, "started": False}))

    def send(self):
        term.send("t2", ".", self.expected, "中文")

    def test_idle(self):
        self.send()
        self.call.assert_called_once_with("hc", "send", "t2", "中文", "--json", "--if", "idle")

    def test_done(self):
        self.t["status"]["state"] = "done"
        self.send()
        self.assertEqual(self.get.call_count, 2)
        self.call.assert_called_once_with("hc", "send", "t2", "中文", "--json")

    def test_changed_turn(self):
        self.t["status"]["state"] = "done"
        self.get.side_effect = [self.t, dict(self.t, turn=4)]
        with self.assertRaises(RuntimeError):
            self.send()
        self.call.assert_not_called()

    def test_blocked_or_changed(self):
        for status in ("blocked", "working", "unknown"):
            self.t["status"]["state"] = status
            with self.assertRaises(RuntimeError):
                self.send()
        self.t["status"]["state"] = "idle"
        self.t["foreground"]["pid"] += 1
        with self.assertRaises(RuntimeError):
            self.send()
        self.call.assert_not_called()

    def test_unconfirmed(self):
        self.call.return_value = {}
        with self.assertRaises(RuntimeError):
            self.send()
        self.call.assert_called_once()

    def test_new(self):
        self.call.return_value = {"terminal": {"id": "t2"}}
        self.assertEqual(term.open_tab("s1", ".", "a"*12, "中文"), "t2")
        self.assertIn('"focus": false', self.call.call_args.args[-1])
