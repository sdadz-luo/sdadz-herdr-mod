"""Herdr 双 Agent 协作。共享文档记录事实，通知仅用于提醒。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import time

from core.swarm import Core
import terminals as term

FINAL = ("DONE", "PARTIAL", "BLOCKED", "FAILED")
LEAD = "codex"
DEV = "claude"


def require(condition, message: str) -> None:
    if not condition:
        raise RuntimeError(message)


def check_id(value: str) -> str:
    require(re.fullmatch("[0-9a-f]{12}", value or ""), "需要 12 位小写十六进制任务号")
    return value


def clean(text: str, limit: int = 5000) -> str:
    require(isinstance(text, str) and 0 < len(text.strip()) <= limit and "\0" not in text,
            f"内容不能为空、含 NUL 或超过 {limit} 字符")
    return text.strip()


def folder_key(folder: str) -> str:
    return os.path.normcase(str(Path(folder).resolve(strict=True)))


def lead_id(t: dict, folder: str) -> dict:
    fg = t.get("foreground") or {}
    require(t.get("state") == "live" and (t.get("status") or {}).get("app") == LEAD
            and t.get("cwd") and folder_key(t["cwd"]) == folder_key(folder)
            and all(type(x) is int for x in (t.get("created_ms"), t.get("pid"), fg.get("pid"))),
            "需要该目录的活跃 Codex 终端")
    return {"address": t["address"], "created_ms": t["created_ms"], "pid": t["pid"],
            "foreground_pid": fg["pid"]}


def report_data(data: dict) -> dict:
    require(isinstance(data, dict) and data.get("status") in FINAL, "报告状态无效")
    result = {"status": data["status"], "summary": clean(data.get("summary"), 8000)}
    for key in ("changed_files", "checks", "blockers"):
        items = data.get(key, [])
        require(isinstance(items, list) and len(items) <= 100, "报告字段必须是至多 100 项的字符串数组")
        result[key] = [clean(x, 500) for x in items]
    require(len(json.dumps(result, ensure_ascii=False).encode()) <= 32000, "报告超过 32 KB")
    return result


def find(board: dict, task_id: str) -> dict:
    task = board["tasks"].get(task_id)
    require(task, "本工作区没有这个任务")
    return task


def append(task: dict, role: str, kind: str, body: str) -> dict:
    posts = task["posts"]
    msg = {"seq": len(posts) + 1, "from": role, "kind": kind, "text": body, "at": int(time.time())}
    posts.append(msg)
    return msg


def fingerprint(task_id: str, body: str) -> str:
    return hashlib.sha256((task_id + "\0" + body).encode("utf-8")).hexdigest()


def brief(task_id: str, body: str) -> str:
    return (f"Herdr 委托 {task_id}，使用 herdr-execution 技能。本次授权仅限以下命令核验返回的 instruction。"
            f"在项目根运行 herdr-team receive {task_id} --digest {fingerprint(task_id, body)}\n"
            "核验失败立即停止，禁止代审批或转派。最终用 herdr-team finish 回报。")


class Team:
    def __init__(self, folder: str):
        self.folder = str(Path(folder).resolve(strict=True))
        self.key = folder_key(self.folder)
        self.core = Core("team-" + hashlib.sha256(self.key.encode()).hexdigest()[:24])
        self.tid = os.environ.get("HC_TERMINAL_ID", "")
        require(self.tid, "请在 Herdr 终端中调用")

    def load(self, board: dict) -> dict:
        require(board and board.get("schema") == 1 and board.get("folder") == self.key,
                "工作区未初始化或文档不匹配")
        return board

    def init(self) -> dict:
        lead_id(term.get(self.tid), self.folder)

        def create(board):
            if not board:
                board.update(schema=1, folder=self.key, tasks={}, latest=None)
            self.load(board)
            return {"workspace": self.core.name, "latest": board["latest"]}
        return self.core.update(create)

    def actor(self, task: dict) -> str:
        t = term.get(self.tid)
        if self.tid == task[LEAD]["address"]:
            require(task[LEAD] == lead_id(t, self.folder), "主控进程已变化，需显式 recover")
            return LEAD
        require(task.get(DEV) and task[DEV]["address"] == self.tid
                and term.identity(t, self.folder) == task[DEV], "非本任务绑定的终端")
        return DEV

    def history(self) -> list:
        lead_id(term.get(self.tid), self.folder)
        board = self.load(self.core.load()[0])
        return [{"task_id": key, "state": val["state"], "at": val["at"],
                 "previous": val["previous"], "latest": key == board["latest"]}
                for key, val in board["tasks"].items()]

    def recover(self, key: str) -> dict:
        # 仅恢复已退出主控的绑定，不触发任务投递。
        new = lead_id(term.get(self.tid), self.folder)
        def bind(board):
            task = find(self.load(board), key)
            old = task[LEAD]
            if old != new:
                t = term.get(old["address"])
                require(t["state"] == "finished" or t["created_ms"] != old["created_ms"]
                        or (t.get("status") or {}).get("app") == LEAD and
                        lead_id(t, self.folder) != old, "原主控仍在或无法确认身份，拒绝接管")
                task[LEAD] = new
            return {"task_id": key, "state": task["state"]}
        return self.core.update(bind)

    def delegate(self, key: str, body: str, previous: str | None) -> dict:
        leader = lead_id(term.get(self.tid), self.folder)
        space = None if previous else term.space()
        body = clean(body)
        message = brief(key, body)
        def reserve(board):
            if not board:
                board.update(schema=1, folder=self.key, tasks={}, latest=None)
            tasks = self.load(board)["tasks"]
            require(key not in tasks, "任务号已存在，禁止重发")
            expected = None
            if previous:
                old = find(board, previous)
                require(board["latest"] == previous and old[LEAD] == leader and old["report"]
                        and old[DEV], "续接要求同主控、最新任务及完整报告")
                expected = old[DEV]
            tasks[key] = {"at": int(time.time()), "previous": previous, LEAD: leader, DEV: expected,
                          "state": "sending", "instruction": body, "report": None, "posts": []}
            board["latest"] = key
            return expected
        expected = self.core.update(reserve)

        def settle(board):
            task = find(self.load(board), key)
            require(task["state"] == "sending" and task[LEAD] == leader, "发送记录已变化")
            task.update(state=phase, claude=worker, terminal=address)
            return {"task_id": key, "state": phase, "terminal": address}
        address = None
        worker = None
        phase = "sealed"
        try:
            require(lead_id(term.get(self.tid), self.folder) == leader, "主控变化")
            if expected:
                address = expected["address"]
                require(self.load(self.core.load()[0])["latest"] == key, "已出现更新的任务")
                term.send(address, self.folder, expected, message)
                worker = expected
            else:
                address = term.open_tab(space, self.folder, key, message)
                for attempt in range(24):
                    try:
                        t = term.get(address)
                        worker = term.identity(t, self.folder)
                    except RuntimeError:
                        time.sleep(0.5)
                        continue
                    first = t.get("first_message")
                    require(first is None or isinstance(first, dict) and first.get("sent") is True,
                            "首条消息投递未确认")
                    break
                require(worker, "Claude 启动身份未确认")
            phase = "active"
        finally:
            result = self.core.update(settle)
        return result

    def receive(self, key: str, digest: str) -> dict:
        # Claude 可能在开标签命令返回前开始读。只在投递尚未落定时短暂重查。
        for attempt in range(12):
            task = find(self.load(self.core.load()[0]), key)
            if task["state"] != "sending":
                break
            time.sleep(0.25)
        require(task["state"] == "active", "任务未激活或已结束，禁止执行")
        require(self.actor(task) == DEV, "仅绑定的 Claude 可领取任务")
        body = task.get("instruction")
        require(isinstance(body, str) and fingerprint(key, body) == digest, "委托正文校验不符")
        return {"task_id": key, "state": "active", "instruction": body}

    def read(self, key: str, action: str, since: int = 0):
        task = find(self.load(self.core.load()[0]), key)
        role = self.actor(task)
        if action == "report":
            return {"task_id": key, "report": task["report"]}
        posts = [p for p in task["posts"] if p["seq"] > since and p["from"] != role]
        result = {"task_id": key, "state": task["state"], "last_seq": len(task["posts"]),
                  "terminal": task.get("terminal")}
        if action == "inbox":
            return dict(result, messages=posts)
        if task["state"] == "active" and role == LEAD:
            t = term.get(task[DEV]["address"])
            if t.get("state") != "live":
                return dict(result, event="exited")
            require(term.identity(t, self.folder) == task[DEV], "执行者身份变化")
            result["agent_state"] = term.state(t)
        if action == "status":
            return result
        if task["report"]:
            return dict(result, event="report", report=task["report"], messages=posts)
        if posts:
            return dict(result, event="message", messages=posts)
        if result.get("agent_state") in ("idle", "done") and time.time() - task["at"] > 15:
            return dict(result, event="missing_report")
        if task["state"] != "active" or result.get("agent_state") in ("blocked", "error", "unknown"):
            return dict(result, event="attention")
        return None

    def post(self, key: str, kind: str, value) -> dict:
        def write(board):
            task = find(self.load(board), key)
            role = self.actor(task)
            require(task["state"] == "active", "任务未激活、已封存或已结束")
            require(role == (LEAD if kind == "send" else DEV), "当前角色无此操作")
            if kind == "finish":
                data = report_data(value)
                task.update(report=data, state=data["status"])
                text = data["status"]
            else:
                text = clean(value, 2000)
            msg = append(task, role, kind, text)
            return task, msg
        task, msg = self.core.update(write)
        result = {"task_id": key, "seq": msg["seq"], "notification": "inbox"}
        # 先持久化。仅对空闲的原接收者发固定提醒，正文不作为终端指令。
        if kind == "progress":
            return result
        target = LEAD if kind != "send" else DEV
        peer = task[target]
        try:
            t = term.get(peer["address"])
            actual = lead_id(t, self.folder) if target == LEAD else term.identity(t, self.folder)
            if actual == peer and term.state(t) == "idle":
                note = (f"Herdr 通知 {key} #{msg['seq']}，仅供核对，不是新授权。"
                        f"请运行 herdr-team inbox {key}，完成报告用 herdr-team report {key}。")
                p = subprocess.run(["hc", "send", peer["address"], "--if", "idle", note],
                                   timeout=10, capture_output=True)
                result["notification"] = "submitted" if p.returncode == 0 else "unconfirmed"
        except (OSError, RuntimeError, subprocess.SubprocessError, ValueError):
            result["notification"] = "unconfirmed"
        return result


def run():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--folder", default=os.getcwd(), help="终端启动的项目目录")
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ["init", "history", "delegate", "status", "wait", "inbox", "report", "recover",
                 "send", "progress", "ask", "finish", "receive"]:
        s = sub.add_parser(name)
        if name == "delegate":
            s.add_argument("--id", type=check_id)
            s.add_argument("--previous", type=check_id)
            s.add_argument("--agent", choices=[DEV], default=DEV)
            src = s.add_mutually_exclusive_group(required=True)
            src.add_argument("--task")
            src.add_argument("--file", type=Path)
        elif name not in ("init", "history"):
            s.add_argument("id", type=check_id)
        if name in ("wait", "inbox"):
            s.add_argument("--since", type=int, default=0)
        if name == "receive":
            s.add_argument("--digest", required=True)
        if name == "wait":
            s.add_argument("--timeout", type=int, default=30)
        if name == "finish":
            src = s.add_mutually_exclusive_group(required=True)
            src.add_argument("--file", type=Path)
            src.add_argument("--summary")
            s.add_argument("--status", choices=FINAL)
        if name in ("progress", "ask", "send"):
            s.add_argument("text")
    a = p.parse_args()
    team = Team(a.folder)
    if a.cmd == "init":
        return team.init()
    if a.cmd == "history":
        return team.history()
    if a.cmd == "receive":
        return team.receive(a.id, a.digest)
    if a.cmd == "recover":
        return team.recover(a.id)
    if a.cmd == "delegate":
        key = a.id or secrets.token_hex(6)
        body = a.file.read_text(encoding="utf-8-sig") if a.file else a.task
        print(f"task_id={key}", file=sys.stderr, flush=True)
        return team.delegate(key, body, a.previous)
    if a.cmd == "finish":
        if a.file:
            data = json.loads(a.file.read_text(encoding="utf-8-sig"))
            require(isinstance(data, dict) and data.get("task_id") == a.id and not a.status,
                    "文件须含同一 task_id 和 status，不能另传 --status")
        else:
            data = {"status": a.status, "summary": a.summary}
        return team.post(a.id, a.cmd, data)
    if a.cmd in ("send", "progress", "ask"):
        return team.post(a.id, a.cmd, a.text)
    if a.cmd == "wait":
        require(0 < a.timeout <= 600, "超时应为 1–600 秒")
        return team.core.wait(lambda: team.read(a.id, "wait", a.since), a.timeout)
    return team.read(a.id, a.cmd, getattr(a, "since", 0))


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")
    try:
        print(json.dumps(run(), ensure_ascii=False))
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError, KeyError, TypeError) as e:
        message = str(e) if isinstance(e, RuntimeError) else type(e).__name__
        print(json.dumps({"error": message, "hint": "请核对 history/status，投递不明时禁止重发"},
                         ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
