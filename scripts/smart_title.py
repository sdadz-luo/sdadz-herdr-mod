"""注册或移除 Windows 智能标题钩子。保留其他设置，配置中只记录环境变量名。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tomllib

HOME = Path.home()
APP = Path(os.getenv("HERDR_APP_HOME", HOME / ".config/herdr-app"))
DATA = APP / "data/smart-title"
SCRIPT = APP / "mods/smart-title/title.py"
CODEX = Path(os.getenv("CODEX_HOME", HOME / ".codex"))
CLAUDE = Path(os.getenv("CLAUDE_CONFIG_DIR", HOME / ".claude"))


def hooks(agent: str, obj: dict, remove: bool) -> None:
    groups = obj.setdefault("hooks", {}).setdefault("Stop", [])
    exe = sys.executable
    if agent == "codex":
        quote = lambda s: "'" + str(s).replace("'", "''") + "'"
        entry = {"type": "command", "command": f'"{exe}" -B "{SCRIPT}" codex',
                 "commandWindows": f"& {quote(exe)} -B {quote(SCRIPT)} codex", "timeout": 5}
    else:
        entry = {"type": "command", "command": exe,
                 "args": ["-B", str(SCRIPT), agent], "timeout": 5}
    group = {"hooks": [entry]}
    if remove:
        if group in groups:
            groups.remove(group)
    elif group not in groups:
        if any(str(SCRIPT) in str(h.get("command", "")) or str(SCRIPT) in h.get("args", [])
               for g in groups for h in g["hooks"]):
            raise ValueError("已存在不同版本的智能标题钩子")
        groups.append(group)


def main(remove: bool) -> None:
    assert os.name == "nt" and SCRIPT.is_file()
    DATA.mkdir(parents=True, exist_ok=True)
    changes = {}
    for agent, path in [("codex", CODEX / "hooks.json"), ("claude", CLAUDE / "settings.json"),
                        ("keys", APP / "keys.json")]:
        raw = path.read_bytes() if path.exists() else b"{}"
        obj = json.loads(raw)
        if agent == "keys":
            keys = obj.setdefault("global", {})
            key = "ctrl-alt-t"
            if remove:
                if keys.get(key) == "mod.open:smart-title":
                    previous = json.loads((DATA / "previous.json").read_bytes())
                    if previous:
                        keys[key] = previous
                    else:
                        del keys[key]
            elif keys.get(key) != "mod.open:smart-title":
                if keys.get(key) not in (None, "mod.open:auto-title"):
                    raise ValueError("快捷键冲突")
                (DATA / "previous.json").write_text(json.dumps(keys.get(key)))
                keys[key] = "mod.open:smart-title"
        else:
            hooks(agent, obj, remove)
        if json.loads(raw) != obj:
            changes[path] = (raw, (json.dumps(obj, ensure_ascii=False, indent=2) + "\n").encode())
    if not remove:
        import requests
        cfg = tomllib.loads((CODEX / "config.toml").read_text(encoding="utf-8-sig"))
        p = cfg["model_providers"][cfg["model_provider"]]
        app = shutil.which("herdr-app")
        if not (app and p["base_url"].startswith("https://") and p["wire_api"] == "responses"
                and os.getenv(p["env_key"])):
            raise ValueError("需要 Herdr、HTTPS Responses 接口及环境变量凭据")
        config = {"url": p["base_url"].rstrip("/"), "key_name": p["env_key"], "app": app,
                  "codex": str(CODEX / "sessions"), "claude": str(CLAUDE / "projects")}
        (DATA / "config.json").write_text(json.dumps(config), encoding="utf8")
        # 只认旧服务明确标记为自己生成的标题。
        legacy = Path(os.environ["APPDATA"]) / "herdr-auto-title/manual-names.json.desktop"
        if legacy.exists():
            state = json.loads(legacy.read_bytes())
            for tab, name in state.get("owned_tabs", {}).items():
                f = DATA / ("owned-" + hashlib.sha256(tab.encode()).hexdigest())
                if not f.exists() and tab not in state.get("locked_tabs", {}):
                    f.write_text(name, encoding="utf8")
    for path, (raw, out) in changes.items():
        if path.exists() and path.read_bytes() != raw:
            raise RuntimeError("配置已被其他程序更新")
        tmp = path.with_suffix(".smart-title.tmp")
        with tmp.open("xb") as fh:
            fh.write(out)
        tmp.replace(path)
        print("已更新", path.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--remove", action="store_true")
    main(parser.parse_args().remove)
