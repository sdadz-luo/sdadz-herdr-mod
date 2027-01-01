"""动态标题用的会话摘要提取。

提供纯标准库函数 ``recent(path, agent)``：从 Codex 或 Claude Code 的会话
JSONL 文件尾部（最多 4 MiB）提取最近最多 3 轮用户提问与助手最终回复，
输出带中文标记的摘要，并做代码块、凭据行与本机绝对路径清洗。

不读取任何配置、不访问网络，只处理调用方传入的文件。
"""

from __future__ import annotations

import json
import os
import pathlib
import re
from typing import Callable, Optional

# 只读取文件尾部这么多字节，避免大文件整读
MAX_TAIL_BYTES = 4 * 1024 * 1024
# 最多保留的对话轮数（一轮 = 一次用户提问 + 其后的助手最终回复）
MAX_TURNS = 3
# 返回文本的总字符上限（含中文标记与分隔符）
MAX_TOTAL_CHARS = 1200
USER_PREFIX = "用户："
ASSISTANT_PREFIX = "助手："
TURN_SEPARATOR = "\n\n"
PATH_PLACEHOLDER = "<路径>"
ELLIPSIS = "…"

Message = tuple[str, str]  # (role, text)，role 为 "user" 或 "assistant"


# ---------------------------------------------------------------------------
# 读取 JSONL 尾部
# ---------------------------------------------------------------------------

def _read_tail_lines(path: pathlib.Path) -> list[str]:
    """读取文件最后 MAX_TAIL_BYTES 字节并按行拆分。文件缺失或不可读返回空列表。"""
    try:
        with open(path, "rb") as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            start = max(0, size - MAX_TAIL_BYTES)
            handle.seek(start)
            data = handle.read(MAX_TAIL_BYTES)
    except OSError:
        return []
    lines = data.decode("utf-8", errors="replace").splitlines()
    if start > 0 and lines:
        # 从中间截断读取时首行可能只有半个 JSON，直接丢弃
        lines = lines[1:]
    return lines


# ---------------------------------------------------------------------------
# 注入上下文剔除
# ---------------------------------------------------------------------------

# 这些标签包裹的是宿主自动注入的环境/指令上下文，不是真实对话内容
_INJECTED_TAGS = (
    "environment_context",
    "user_instructions",
    "permissions instructions",
    "skills_instructions",
    "collaboration_mode",
)
_INJECTED_BLOCK_RES = [
    re.compile(rf"<{re.escape(tag)}>.*?</{re.escape(tag)}>", re.S)
    for tag in _INJECTED_TAGS
]
_SYSTEM_REMINDER_RE = re.compile(r"<system-reminder>.*?</system-reminder>", re.S)
# Codex 会把 AGENTS.md 整段作为 user 消息注入，从标题一直删到 </INSTRUCTIONS>
_AGENTS_INSTRUCTIONS_RE = re.compile(
    r"^[ \t]*#\s*AGENTS\.md instructions\b.*?(?:</INSTRUCTIONS>|\Z)",
    re.S | re.M,
)
# Claude Code 斜杠命令与本地命令回显不是用户提问
_SKIPPED_USER_PREFIXES = (
    "<command-name>",
    "<local-command-",
    "<bash-stdout>",
    "<bash-stderr>",
    "Caveat: The messages below",
)


def _strip_injected_context(text: str) -> str:
    for pattern in _INJECTED_BLOCK_RES:
        text = pattern.sub("", text)
    text = _SYSTEM_REMINDER_RE.sub("", text)
    text = _AGENTS_INSTRUCTIONS_RE.sub("", text)
    return text.strip()


# ---------------------------------------------------------------------------
# 清洗：代码块、凭据行、本机绝对路径
# ---------------------------------------------------------------------------

# 围栏代码块（``` 或 ~~~，含未闭合到文件末尾的情况）
_FENCED_CODE_RE = re.compile(r"(?s)(```|~~~).*?(?:\1|\Z)")

# 形如 password: xxx / token=xxx / 密码：xxx 的凭据行整行丢弃
_CREDENTIAL_KEYWORD_RE = re.compile(
    r"(?i)(?:password|passwd|token|secret|api[_\-\s]?key|access[_\-\s]?key"
    r"|private[_\-\s]?key|credential|authorization|bearer"
    r"|密码|口令|密钥|令牌|凭据)\s*(?:[:=：]|是)"
)
# 常见凭据值形态（无关键词前缀时也能识别）
_CREDENTIAL_VALUE_RE = re.compile(
    r"(?i)(?:-----BEGIN [A-Z ]*PRIVATE KEY-----"
    r"|\bBearer\s+[A-Za-z0-9._\-]{8,}"
    r"|\bsk-[A-Za-z0-9_\-]{16,}"
    r"|\bgh[pousr]_[A-Za-z0-9]{20,}"
    r"|\bgithub_pat_[A-Za-z0-9_]{20,}"
    r"|\bxox[baprs]-[A-Za-z0-9\-]{10,}"
    r"|\bAKIA[0-9A-Z]{16}\b"
    r"|\bAIza[0-9A-Za-z_\-]{30,}"
    r"|https?://[^/\s:@]+:[^/\s@]+@)"
)

# 路径结束于空白、引号、括号或中英文标点，避免吞掉后文
_PATH_STOP = r"\s\"'<>|,;，。；：、）】》”’)\]"
# Windows 盘符路径，前置字符限制避免误伤 http:// 里的 "p:/"
_WIN_PATH_RE = re.compile(rf"(?<![A-Za-z0-9])[A-Za-z]:[\\/][^{_PATH_STOP}]*")
# UNC 路径 \\server\share
_UNC_PATH_RE = re.compile(rf"\\\\[A-Za-z0-9_.\-]+\\[^{_PATH_STOP}]*")
# POSIX 绝对路径：至少两段，且前面不能是 ASCII 单词字符、冒号或斜杠（放过 URL）
_POSIX_PATH_RE = re.compile(
    r"(?<![A-Za-z0-9_:./\\\-])/(?:[A-Za-z0-9_.@+\-]+/)+[A-Za-z0-9_.@+\-]*"
)


def _is_credential_line(line: str) -> bool:
    return bool(
        _CREDENTIAL_KEYWORD_RE.search(line) or _CREDENTIAL_VALUE_RE.search(line)
    )


def _strip_absolute_paths(line: str) -> str:
    line = _WIN_PATH_RE.sub(PATH_PLACEHOLDER, line)
    line = _UNC_PATH_RE.sub(PATH_PLACEHOLDER, line)
    line = _POSIX_PATH_RE.sub(PATH_PLACEHOLDER, line)
    return line


def _clean_text(text: str) -> str:
    text = _FENCED_CODE_RE.sub("", text)
    kept: list[str] = []
    for line in text.splitlines():
        if _is_credential_line(line):
            continue
        kept.append(_strip_absolute_paths(line))
    text = "\n".join(kept)
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


# ---------------------------------------------------------------------------
# 按格式提取消息
# ---------------------------------------------------------------------------

def _codex_texts(content: object, item_type: str) -> list[str]:
    if not isinstance(content, list):
        return []
    result: list[str] = []
    for item in content:
        if (
            isinstance(item, dict)
            and item.get("type") == item_type
            and isinstance(item.get("text"), str)
        ):
            result.append(item["text"])
    return result


def _extract_codex(obj: dict) -> Optional[Message]:
    """只认 response_item.message：user 的 input_text 与 assistant final_answer 的 output_text。"""
    if obj.get("type") != "response_item":
        return None
    payload = obj.get("payload")
    if not isinstance(payload, dict) or payload.get("type") != "message":
        return None
    role = payload.get("role")
    content = payload.get("content")
    if role == "user":
        parts = _codex_texts(content, "input_text")
        return ("user", "\n".join(parts)) if parts else None
    if role == "assistant":
        # 只要最终回复，commentary 等中间消息跳过
        if payload.get("phase") != "final_answer":
            return None
        parts = _codex_texts(content, "output_text")
        return ("assistant", "\n".join(parts)) if parts else None
    # system / developer 等角色不参与
    return None


def _claude_texts(content: object) -> list[str]:
    if isinstance(content, str):
        return [content]
    if not isinstance(content, list):
        return []
    result: list[str] = []
    for item in content:
        # 只取 text 块；thinking、tool_use、tool_result 等一律忽略
        if (
            isinstance(item, dict)
            and item.get("type") == "text"
            and isinstance(item.get("text"), str)
        ):
            result.append(item["text"])
    return result


def _extract_claude(obj: dict) -> Optional[Message]:
    """只认 type 为 user/assistant 的记录，排除 meta、侧链和工具结果。"""
    kind = obj.get("type")
    if kind not in ("user", "assistant"):
        return None
    if obj.get("isMeta") is True or obj.get("isSidechain") is True:
        return None
    message = obj.get("message")
    if not isinstance(message, dict):
        return None
    parts = _claude_texts(message.get("content"))
    text = "\n".join(parts)
    return (kind, text) if text else None


_EXTRACTORS: dict[str, Callable[[dict], Optional[Message]]] = {
    "codex": _extract_codex,
    "claude": _extract_claude,
}


def _iter_messages(
    path: pathlib.Path, extractor: Callable[[dict], Optional[Message]]
) -> list[Message]:
    messages: list[Message] = []
    for line in _read_tail_lines(path):
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        raw = extractor(obj)
        if raw is None:
            continue
        role, text = raw
        text = _strip_injected_context(text)
        if not text:
            continue
        if role == "user" and text.startswith(_SKIPPED_USER_PREFIXES):
            continue
        text = _clean_text(text)
        if text:
            messages.append((role, text))
    return messages


# ---------------------------------------------------------------------------
# 轮次组织与确认语判断
# ---------------------------------------------------------------------------

def _build_turns(messages: list[Message]) -> list[tuple[str, str]]:
    """按用户提问切分轮次，每轮只保留最后一条助手消息作为最终回复。"""
    turns: list[list[str]] = []
    for role, text in messages:
        if role == "user":
            turns.append([text, ""])
        elif turns:
            # 同一轮里前面可能有中间说明，后到的最终回复覆盖它
            turns[-1][1] = text
    return [(question, answer) for question, answer in turns]


# 纯确认语由这些词（可组合）构成，归一化后整句匹配才算确认
_CONFIRMATION_TOKENS = (
    "继续", "继续吧", "继续执行", "继续做", "继续干", "你继续", "请继续",
    "接着", "接着来", "接着干", "好的", "好吧", "好滴", "好嘞", "好",
    "行", "行吧", "可以", "可以的", "没问题", "执行", "执行吧",
    "开始", "开始吧", "来吧", "去吧", "确认", "收到", "明白", "了解",
    "知道了", "是的", "对的", "对", "嗯", "嗯嗯", "哦", "谢谢", "感谢",
    "辛苦", "加油", "请", "please",
    "ok", "okay", "yes", "yep", "yesplease", "sure", "goon", "go",
    "continue", "proceed", "thanks", "thx",
)
_CONFIRMATION_PUNCT_RE = re.compile(
    r"[\s，。、！？,.!?~～;；:：…\"'“”‘’()（）【】\[\]<>《》\-]+"
)
_CONFIRMATION_RE = re.compile(
    "^(?:"
    + "|".join(
        re.escape(token) for token in sorted(_CONFIRMATION_TOKENS, key=len, reverse=True)
    )
    + ")+$"
)


def _is_confirmation_only(text: str) -> bool:
    if len(text) > 40:
        return False
    normalized = _CONFIRMATION_PUNCT_RE.sub("", text).lower()
    if not normalized:
        return False
    return bool(_CONFIRMATION_RE.fullmatch(normalized))


# ---------------------------------------------------------------------------
# 长度控制与拼接
# ---------------------------------------------------------------------------

def _truncate(text: str, limit: int) -> str:
    if limit <= 0:
        return ""
    if len(text) <= limit:
        return text
    if limit == 1:
        return ELLIPSIS
    return text[: limit - 1] + ELLIPSIS


def _render_turn(question: str, answer: str) -> str:
    if answer:
        return f"{USER_PREFIX}{question}\n{ASSISTANT_PREFIX}{answer}"
    return f"{USER_PREFIX}{question}"


def _fit_newest(question: str, answer: str, budget: int) -> str:
    """最新一轮超长时优先保住提问，再给助手回复分配剩余额度。"""
    full = _render_turn(question, answer)
    if len(full) <= budget:
        return full
    question_room = budget - len(USER_PREFIX)
    if not answer:
        return USER_PREFIX + _truncate(question, question_room)
    # 给助手最少留出换行、标记和一个截断符
    min_assistant = len("\n" + ASSISTANT_PREFIX) + 1
    if len(question) > question_room - min_assistant:
        # 提问本身就占满额度，直接舍弃助手部分
        return USER_PREFIX + _truncate(question, question_room)
    used = len(USER_PREFIX) + len(question) + len("\n" + ASSISTANT_PREFIX)
    return f"{USER_PREFIX}{question}\n{ASSISTANT_PREFIX}{_truncate(answer, budget - used)}"


def _compose(turns: list[tuple[str, str]], budget: int = MAX_TOTAL_CHARS) -> str:
    """先保留最新问题。前轮答案可能很长，只取开头，给承接性提问保留上下文。"""
    parts = [_fit_newest(turns[-1][0], turns[-1][1], budget)]
    used = len(parts[0])
    for question, answer in reversed(turns[:-1]):
        rendered = _render_turn(question, answer)
        if len(parts) == 1 and used + len(TURN_SEPARATOR) + len(rendered) > budget:
            rendered = _render_turn(_truncate(question, 180), _truncate(answer, 160))
        needed = len(TURN_SEPARATOR) + len(rendered)
        if used + needed > budget:
            break
        parts.append(rendered)
        used += needed
    parts.reverse()
    return TURN_SEPARATOR.join(parts)


# ---------------------------------------------------------------------------
# 公开接口
# ---------------------------------------------------------------------------

def recent(path: pathlib.Path, agent: str) -> str:
    """提取最近对话摘要，供动态标题使用。

    Args:
        path: 会话 JSONL 文件路径（只读，不存在时返回空串）。
        agent: 会话格式，"codex" 或 "claude"；其他取值抛 ValueError。

    Returns:
        带「用户：」「助手：」标记的摘要，最多 3 轮、总长不超过 1200 字符。
        最新提问只是确认语（继续/好的/执行等）或没有有效用户消息时返回空串。
    """
    extractor = _EXTRACTORS.get(agent)
    if extractor is None:
        raise ValueError(f"unsupported agent: {agent!r}")
    messages = _iter_messages(pathlib.Path(path), extractor)
    turns = _build_turns(messages)
    if not turns:
        return ""
    turns = turns[-MAX_TURNS:]
    if _is_confirmation_only(turns[-1][0]):
        return ""
    return _compose(turns, MAX_TOTAL_CHARS)
