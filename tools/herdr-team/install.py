"""安装独立 CLI 副本及技能，保留被替换文件的首次备份。"""
import os
from pathlib import Path
import shlex
import shutil
import sys

src = Path(__file__).resolve().parent
home = Path.home()
dest = home / ".local/share/herdr-team"
launcher = home / ".local/bin/herdr-team.cmd"


def replace(target: Path, data: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        if target.read_bytes() == data:
            return
        backup = dest / "original" / target.relative_to(home)
        if not backup.exists():
            backup.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(target, backup)
    tmp = target.with_suffix(target.suffix + ".new")
    with tmp.open("xb") as f:
        f.write(data)
    os.replace(tmp, target)


if __name__ == "__main__":
    if os.name != "nt" or sys.version_info < (3, 12):
        sys.exit("请用 Windows Python 3.12 或更高版本安装")
    for name in ("team.py", "terminals.py", "core/swarm.py"):
        replace(dest / name, (src / name).read_bytes())
    replace(dest / "LICENSE", (src.parents[1] / "LICENSES/herdr-swarm-kit-MIT.txt").read_bytes())
    replace(launcher, ('@echo off\r\n"' + sys.executable + '" -B -X utf8 "' +
                       str(dest / "team.py") + '" %*\r\n').encode("mbcs"))
    # 绕开 cmd 对 PowerShell / Git Bash 消息参数的二次解析。
    exe = Path(sys.executable).as_posix()
    ps = "& '" + exe.replace("'", "''") + "' -B -X utf8 \"$HOME/.local/share/herdr-team/team.py\" @args\nexit $LASTEXITCODE\n"
    replace(launcher.with_suffix(".ps1"), ps.encode("utf-8-sig"))
    shell = '#!/bin/sh\nexec ' + shlex.quote(exe) + ' -B -X utf8 "$HOME/.local/share/herdr-team/team.py" "$@"\n'
    replace(launcher.with_suffix(""), shell.encode())
    for folder, name in [(".agents", "herdr-collaboration"), (".claude", "herdr-execution")]:
        replace(home / folder / "skills" / name / "SKILL.md", (src / (name + ".md")).read_bytes())
    replace(home / ".agents/skills/herdr-collaboration/templates/execution-report.md",
            (src / "execution-report.md").read_bytes())
    print("已安装 herdr-team 和两个 Skill")
