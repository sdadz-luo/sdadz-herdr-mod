"""Herdr 本地终端适配。发送结果不明时上层封存，禁止重试。"""
import json
import os
from pathlib import Path
import re
import subprocess


def call(*argv: str) -> dict:
    try:
        out = subprocess.run(argv, capture_output=True, timeout=12, check=True, encoding="utf-8")
        data = json.loads(out.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        raise RuntimeError("Herdr 调用失败或结果不明，请检查终端，禁止重发") from None
    if not isinstance(data, dict):
        raise RuntimeError("无法识别 Herdr 响应")
    return data


def address(value) -> str:
    if isinstance(value, dict):
        value = value.get("id")
    if not isinstance(value, str) or not re.fullmatch(r"t[a-z0-9]+", value):
        raise RuntimeError("需要本机 Herdr 终端地址")
    return value


def get(tid: str) -> dict:
    t = call("hc", "get", address(tid), "--json")
    if t.get("address") != tid:
        raise RuntimeError("终端地址不符")
    return t


def space() -> str:
    tid = address(os.environ.get("HC_TERMINAL_ID"))
    spaces = call("herdr-app", "ls")["spaces"]
    matches = {s["id"] for s in spaces for tab in s["tabs"] for pane in tab["terminals"]
               if pane.get("terminal") == tid or
               isinstance(pane.get("terminal"), dict) and pane["terminal"].get("id") == tid}
    if len(matches) != 1:
        raise RuntimeError("无法定位唯一的发起工作区")
    return matches.pop()


def open_tab(space_id: str, folder: str, task_id: str, message: str) -> str:
    spec = dict(space=space_id, name=f"Claude · {task_id}", folder=folder,
                argv=["claude"], task=message, focus=False)
    data = call("herdr-app", "do", "tab.new", json.dumps(spec, ensure_ascii=False))
    return address(data.get("terminal"))


def state(t: dict) -> str:
    if t.get("state") != "live":
        return "exited"
    status = t.get("status")
    return status.get("state") or "unknown" if isinstance(status, dict) else "unknown"


def identity(t: dict, folder: str) -> dict:
    fg = t.get("foreground") or {}
    cwd = Path(t.get("cwd") or ".")
    if not (t.get("state") == "live" and cwd.is_absolute() and cwd.resolve() == Path(folder).resolve()
            and isinstance(t.get("status"), dict) and t["status"].get("app") == "claude-code"
            and str(fg.get("name")).lower() == "claude.exe"
            and all(type(i) is int for i in (t.get("pid"), t.get("created_ms"), fg.get("pid"), t.get("turn")))):
        raise RuntimeError("无法核实 Claude 进程、应用或目录")
    return dict(address=address(t["address"]), created_ms=t["created_ms"],
                pid=t["pid"], foreground_pid=fg["pid"])


def send(tid: str, folder: str, expected: dict, message: str) -> None:
    t = get(tid)
    status = state(t)
    if status not in ("done", "idle") or identity(t, folder) != expected:
        raise RuntimeError("身份变化或终端未就绪，停止续接")
    args = ["hc", "send", tid, message, "--json"]
    if status == "idle":
        args += ["--if", "idle"]
    else:
        # 0.1.23 没有 --if done，紧邻发送再核实一次，仍存在非原子窗口。
        now = get(tid)
        if state(now) != "done" or identity(now, folder) != expected or now["turn"] != t["turn"]:
            raise RuntimeError("续接前状态改变")
    result = call(*args)
    if (type(result.get("turn")) is not int or result["turn"] < 0
            or result.get("status") is not None and not isinstance(result["status"], str)
            or result.get("started") is not None and type(result["started"]) is not bool):
        raise RuntimeError("投递结果不明")
