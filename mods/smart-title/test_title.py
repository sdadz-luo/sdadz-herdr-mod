"""不联网，不操作真实标签。"""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import title


class NamingTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "sample.jsonl"
        self.path.write_text(json.dumps({"type": "user", "message": {"content": "给电机调速"}}))
        (self.root / "turn-t1").write_text("a")
        (self.root / "config.json").write_text("{}")
        self.enterContext(patch.object(title, "DATA", self.root))
        self.enterContext(patch.object(title.time, "sleep"))
        self.model = self.enterContext(patch.object(title, "generate", return_value="电机调速"))
        self.call = self.enterContext(patch.object(title, "app"))

    def simulate(self, *names):
        with patch.object(title, "target", side_effect=[("tb1", n) for n in names]):
            title.run("claude", self.path, "t1", "a")

    def test_follow(self):
        self.simulate("1", "1")
        self.call.assert_called_once_with({}, "do", "tab.rename", "--id", "tb1", "--name", "电机调速")
        self.simulate("电机调速", "电机调速")
        self.assertEqual(self.model.call_count, 2)
        self.assertEqual(self.call.call_count, 1)

    def test_manual(self):
        self.simulate("我的标题")
        self.model.assert_not_called()

    def test_team_task(self):
        name = "Claude · abc123abc123"
        self.simulate(name)
        self.model.assert_not_called()
        brief = ("Herdr 委托 abc123abc123，使用 herdr-execution 技能。"
                 "运行 herdr-team receive abc123abc123 --digest example")
        with self.path.open("w") as f:
            for role, content in [("user", brief), ("assistant", "已完成电机调速")]:
                print(json.dumps({"type": role, "message": {"content": content}}), file=f)
        self.simulate("Claude · 123456abcdef")
        self.model.assert_not_called()
        self.simulate(name, name)
        self.model.assert_called_once_with({}, "助手：已完成电机调速", "")
        self.call.assert_called_once()

    def test_late(self):
        self.simulate("1", "手动改名")
        self.call.assert_not_called()

    def test_pause(self):
        (self.root / "paused").touch()
        self.simulate("1")
        self.model.assert_not_called()

    def test_outdated(self):
        (self.root / "turn-t1").write_text("b")
        self.simulate("1")
        self.model.assert_not_called()

    def test_split(self):
        term = {"terminal": "t1", "app": "claude-code"}
        self.call.return_value = json.dumps({"spaces": [{"tabs": [{"terminals": [term, term]}]}]})
        self.assertIsNone(title.target({}, "claude", "t1"))
