"""改编自 herdr-swarm-kit 的 Core、load、update 和 cmd_wait。许可见 LICENSES。"""
import json
import subprocess
import threading
import time


class RpcError(RuntimeError):
    def __init__(self, err: dict):
        self.kind = (err.get("data") or {}).get("kind")
        super().__init__(f"Herdr Core 请求失败 ({self.kind})")


class Core:
    def __init__(self, name: str):
        self.name = name

    def call(self, method: str, params: dict) -> dict:
        # 单次会话有硬超时，避免 Windows 管道读写无限阻塞。
        requests = [{"jsonrpc": "2.0", "id": n, "method": m, "params": p}
                    for n, (m, p) in enumerate([("hello", {}), (method, params)], 1)]
        proc = subprocess.run(["hc", "connect"], encoding="utf-8",
                              input="".join(json.dumps(r, ensure_ascii=False) + "\n" for r in requests),
                              capture_output=True, timeout=8, check=True)
        for line in proc.stdout.splitlines():
            msg = json.loads(line)
            if "error" in msg:
                raise RpcError(msg["error"])
            if msg.get("id") == 2:
                return msg["result"]
        raise RuntimeError("Core 未返回结果，写入可能已完成，请先查询")

    def load(self) -> tuple[dict | None, int]:
        r = self.call("doc.get", {"name": self.name})
        return r["value"], r["version"]

    def update(self, change):
        # change 只能改变内存数据。重试版本冲突时不能再次发消息或开终端。
        for _ in range(20):
            board, version = self.load()
            board = {} if board is None else board
            result = change(board)
            if len(json.dumps(board, ensure_ascii=False).encode()) > 990000:
                raise RuntimeError("文档容量不足，保留现有数据，停止写入")
            try:
                self.call("doc.set", {"name": self.name, "version": version, "value": board})
                return result
            except RpcError as e:
                if e.kind != "conflict":
                    raise
            time.sleep(0.05)
        raise RuntimeError("文档持续冲突，操作未完成")

    def wait(self, check, timeout: float) -> dict:
        # 订阅后再读，定时重读兜底。Windows select 不能监听进程管道。
        deadline = time.monotonic() + timeout
        changed = threading.Event()
        with subprocess.Popen(["hc", "events", "--doc", self.name, "--json"],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
            def watch():
                for line in proc.stdout:
                    changed.set()
                changed.set()

            thread = threading.Thread(target=watch, daemon=True)
            thread.start()
            try:
                while True:
                    changed.clear()
                    result = check()
                    if result is not None:
                        return result
                    left = deadline - time.monotonic()
                    if left <= 0:
                        return {"event": "timeout"}
                    if proc.poll() is not None:
                        raise RuntimeError("事件订阅中断，可再次 wait")
                    changed.wait(min(left, 3))
            finally:
                if proc.poll() is None:
                    proc.kill()
                proc.wait(timeout=3)
                thread.join(timeout=2)
