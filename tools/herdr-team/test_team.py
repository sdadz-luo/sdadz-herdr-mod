"""双端协议测试。所有终端和写入均使用隔离替身。"""
import copy
import os
import tempfile
import unittest
from unittest.mock import Mock, patch

from team import Team, Core, report_data
from core.swarm import RpcError


class Local(Core):
    value = None
    version = 0

    def call(self, method, params):
        if method == "doc.get":
            return {"value": copy.deepcopy(self.value), "version": self.version}
        assert params["version"] == self.version
        self.version += 1
        self.value = copy.deepcopy(params["value"])
        return {}


class Protocol(unittest.TestCase):
    def setUp(self):
        self.env = self.enterContext(patch.dict(os.environ, HC_TERMINAL_ID="t1"))
        self.term = self.enterContext(patch("team.term"))
        self.send = self.enterContext(patch("team.subprocess.run"))
        self.t = {"t1": dict(address="t1", state="live", cwd=os.getcwd(), pid=1, created_ms=10,
                             status={"app": "codex"}, foreground={"pid": 2}),
                  "t2": dict(address="t2", state="live", created_ms=11)}
        self.term.get.side_effect = self.t.__getitem__
        self.term.identity.side_effect = lambda t, folder: t.copy()
        self.term.open_tab.return_value = "t2"
        self.term.state.return_value = "working"
        self.a = Team(".")
        self.a.core = Local(self.a.core.name)
        self.env["HC_TERMINAL_ID"] = "t2"
        self.b = Team(".")
        self.b.core = self.a.core
        self.k = "a" * 12
        self.a.delegate(self.k, "只读检查", None)

    def test_receive(self):
        notice = self.term.open_tab.call_args.args[-1]
        digest = notice.split("--digest ")[1].split()[0]
        self.assertNotIn("只读检查", notice)
        self.assertEqual(self.b.receive(self.k, digest)["instruction"], "只读检查")
        with self.assertRaises(RuntimeError):
            self.a.receive(self.k, digest)
        with self.assertRaises(RuntimeError):
            self.b.receive(self.k, "0"*64)
        self.a.core.value["tasks"][self.k]["instruction"] = "不同正文"
        with self.assertRaises(RuntimeError):
            self.b.receive(self.k, digest)

    def test_receive_continue(self):
        self.b.post(self.k, "finish", dict(status="DONE", summary="完成"))
        old_digest = self.term.open_tab.call_args.args[-1].split("--digest ")[1].split()[0]
        with self.assertRaises(RuntimeError):
            self.b.receive(self.k, old_digest)
        key = "1"*12
        body = '中文 "目录 A" -p 测试\n另一行 --print 示例'
        self.a.delegate(key, body, self.k)
        notice = self.term.send.call_args.args[-1]
        self.assertNotIn("-p", notice)
        self.assertNotIn("目录", notice)
        digest = notice.split("--digest ")[1].split()[0]
        self.assertEqual(self.b.receive(key, digest)["instruction"], body)

    def test_both_directions_and_report(self):
        self.b.post(self.k, "progress", "已开始")
        self.b.post(self.k, "ask", "请核对")
        self.assertEqual(self.a.read(self.k, "wait", 1)["messages"][0]["kind"], "ask")
        self.a.post(self.k, "send", "仅检查")
        self.assertEqual(self.b.read(self.k, "inbox")["messages"][0]["text"], "仅检查")
        self.b.post(self.k, "finish", dict(status="DONE", summary="已验证"))
        self.assertEqual(self.a.read(self.k, "wait")["report"]["summary"], "已验证")
        with self.assertRaises(RuntimeError):
            self.b.post(self.k, "finish", dict(status="DONE", summary="二次"))
        self.send.assert_not_called()

    def test_reservation(self):
        with self.assertRaises(RuntimeError):
            self.a.delegate(self.k, "重复", None)
        with self.assertRaises(RuntimeError):
            self.a.delegate("b"*12, "提前", self.k)
        self.term.open_tab.assert_called_once()
        self.term.send.assert_not_called()

    def test_continue(self):
        self.b.post(self.k, "finish", dict(status="DONE", summary="已验证"))
        self.a.delegate("b"*12, "下一次", self.k)
        self.term.send.assert_called_once()
        with self.assertRaises(RuntimeError):
            self.a.delegate("c"*12, "过期", self.k)

    def test_seal(self):
        self.term.open_tab.side_effect = RuntimeError("timeout")
        k = "b"*12
        for _ in range(2):
            with self.assertRaises(RuntimeError):
                self.a.delegate(k, "新任务", None)
        self.assertEqual(self.a.read(k, "status")["state"], "sealed")
        self.assertEqual(self.term.open_tab.call_count, 2)

    def test_identity_and_role(self):
        with self.assertRaises(RuntimeError):
            self.a.post(self.k, "finish", dict(status="DONE", summary="伪造"))
        self.t["t2"]["created_ms"] += 1
        with self.assertRaises(RuntimeError):
            self.b.post(self.k, "ask", "串号")
        with self.assertRaises(RuntimeError):
            self.a.read("c"*12, "report")

    def test_recover(self):
        self.t["t1"]["foreground"]["pid"] = 22
        with self.assertRaises(RuntimeError):
            self.a.read(self.k, "status")
        self.a.recover(self.k)
        self.assertEqual(self.a.read(self.k, "status")["state"], "active")
        self.term.open_tab.assert_called_once()

    def test_notice(self):
        self.term.state.return_value = "idle"
        self.send.return_value.returncode = 0
        self.b.post(self.k, "ask", "消息正文")
        args = self.send.call_args.args[0]
        self.assertEqual(args[:5], ["hc", "send", "t1", "--if", "idle"])
        self.assertNotIn("消息正文", args[-1])

    def test_missing_report(self):
        self.term.state.return_value = "done"
        self.a.core.value["tasks"][self.k]["at"] = 1
        self.assertEqual(self.a.read(self.k, "wait")["event"], "missing_report")
        self.assertIsNone(self.a.read(self.k, "report")["report"])

    def test_conflict(self):
        c = Core("test")
        c.call = Mock(side_effect=[{"value": None, "version": 0},
                                   RpcError({"data": {"kind": "conflict"}}),
                                   {"value": {"n": 3}, "version": 1}, {}])
        self.assertEqual(c.update(lambda b: b.get("n")), 3)

    def test_invalid_report_and_isolation(self):
        with self.assertRaises(RuntimeError):
            report_data({"status": "OK", "summary": "无效"})
        with tempfile.TemporaryDirectory() as f:
            self.assertNotEqual(Team(f).core.name, self.a.core.name)


if __name__ == "__main__":
    unittest.main()
