"""transcript.recent 的合成数据单元测试（不读取真实会话与配置）。"""

from __future__ import annotations

import json
import pathlib
import tempfile
import unittest

from transcript import MAX_TAIL_BYTES, recent


def _write_jsonl(path: pathlib.Path, records: list[object]) -> None:
    lines = [
        json.dumps(record, ensure_ascii=False) if isinstance(record, (dict, list)) else str(record)
        for record in records
    ]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _codex_user(text: str) -> dict:
    return {
        "timestamp": "2027-01-01T00:00:00Z",
        "type": "response_item",
        "payload": {
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": text}],
        },
    }


def _codex_assistant(text: str, phase: str | None = "final_answer") -> dict:
    payload: dict = {
        "type": "message",
        "role": "assistant",
        "content": [{"type": "output_text", "text": text}],
    }
    if phase is not None:
        payload["phase"] = phase
    return {"type": "response_item", "payload": payload}


def _claude_user(content: object, **extra: object) -> dict:
    record: dict = {"type": "user", "message": {"role": "user", "content": content}}
    record.update(extra)
    return record


def _claude_assistant(content: object, **extra: object) -> dict:
    record: dict = {
        "type": "assistant",
        "message": {"role": "assistant", "content": content},
    }
    record.update(extra)
    return record


class TranscriptTestCase(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory()))

    def _file(self, name: str, records: list[object]) -> pathlib.Path:
        path = self.tmp / name
        _write_jsonl(path, records)
        return path


class CodexFormatTests(TranscriptTestCase):
    def test_keeps_only_user_input_text_and_final_answer(self) -> None:
        path = self._file(
            "codex.jsonl",
            [
                {"timestamp": "t", "type": "session_meta", "payload": {"id": "x"}},
                {
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "developer",
                        "content": [{"type": "input_text", "text": "开发者指令不应出现"}],
                    },
                },
                {
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "system",
                        "content": [{"type": "input_text", "text": "系统提示不应出现"}],
                    },
                },
                _codex_user("请帮我修复冒泡排序的边界问题"),
                _codex_assistant("我先查看代码。", phase="commentary"),
                {
                    "type": "event_msg",
                    "payload": {"type": "agent_message", "message": "事件流不应出现"},
                },
                _codex_assistant("已修复冒泡排序的边界条件。"),
            ],
        )
        self.assertEqual(
            recent(path, "codex"),
            "用户：请帮我修复冒泡排序的边界问题\n助手：已修复冒泡排序的边界条件。",
        )

    def test_excludes_environment_context_and_agents_instructions(self) -> None:
        agents_text = (
            "# AGENTS.md instructions for D:\\project\\demo\n\n"
            "<INSTRUCTIONS>\n仓库规范内容不应出现\n</INSTRUCTIONS>"
        )
        path = self._file(
            "codex-context.jsonl",
            [
                _codex_user("<environment_context>\n  <cwd>/x/y</cwd>\n</environment_context>"),
                _codex_user(agents_text),
                _codex_user("真正的问题是什么"),
                _codex_assistant("真正的回答"),
            ],
        )
        self.assertEqual(recent(path, "codex"), "用户：真正的问题是什么\n助手：真正的回答")

    def test_ignores_assistant_without_final_answer_phase(self) -> None:
        path = self._file(
            "codex-no-final.jsonl",
            [
                _codex_user("只有提问没问题"),
                _codex_assistant("没有 phase 的回复不应出现", phase=None),
                _codex_assistant("commentary 回复不应出现", phase="commentary"),
            ],
        )
        self.assertEqual(recent(path, "codex"), "用户：只有提问没问题")

    def test_content_item_types_are_role_specific(self) -> None:
        path = self._file(
            "codex-item-types.jsonl",
            [
                {
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "user",
                        "content": [{"type": "output_text", "text": "用户里的 output_text 忽略"}],
                    },
                },
                {
                    "type": "response_item",
                    "payload": {
                        "type": "message",
                        "role": "assistant",
                        "phase": "final_answer",
                        "content": [{"type": "input_text", "text": "助手里的 input_text 忽略"}],
                    },
                },
            ],
        )
        self.assertEqual(recent(path, "codex"), "")

    def test_multiple_final_answers_in_one_turn_keep_last(self) -> None:
        path = self._file(
            "codex-multi-final.jsonl",
            [
                _codex_user("第一问"),
                _codex_assistant("中间回答"),
                _codex_assistant("最终回答"),
                _codex_user("第二问"),
                _codex_assistant("第二答"),
            ],
        )
        self.assertEqual(
            recent(path, "codex"),
            "用户：第一问\n助手：最终回答\n\n用户：第二问\n助手：第二答",
        )


class ClaudeFormatTests(TranscriptTestCase):
    def test_keeps_only_text_blocks_from_user_and_assistant(self) -> None:
        path = self._file(
            "claude.jsonl",
            [
                {"type": "system", "subtype": "init", "content": "系统记录不应出现"},
                _claude_user("解释一下 FOC 的电流环"),
                _claude_assistant(
                    [
                        {"type": "thinking", "thinking": "内部思考不应出现"},
                        {"type": "text", "text": "中间说明会被最终回复覆盖"},
                    ]
                ),
                _claude_user(
                    [{"type": "tool_result", "tool_use_id": "1", "content": "工具结果不应出现"}]
                ),
                _claude_assistant([{"type": "text", "text": "最终回复只保留这一条。"}]),
            ],
        )
        self.assertEqual(
            recent(path, "claude"),
            "用户：解释一下 FOC 的电流环\n助手：最终回复只保留这一条。",
        )

    def test_last_non_empty_assistant_text_wins_behind_tool_use(self) -> None:
        path = self._file(
            "claude-tool-loop.jsonl",
            [
                _claude_user("开始排查问题"),
                _claude_assistant([{"type": "text", "text": "先看代码"}]),
                _claude_assistant([{"type": "tool_use", "id": "t1", "name": "read", "input": {}}]),
                _claude_user([{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]),
                _claude_assistant([{"type": "thinking", "thinking": "继续想"}]),
                _claude_assistant([{"type": "text", "text": "最终结论"}]),
            ],
        )
        self.assertEqual(recent(path, "claude"), "用户：开始排查问题\n助手：最终结论")

    def test_excludes_meta_sidechain_slash_command_and_injection(self) -> None:
        path = self._file(
            "claude-filters.jsonl",
            [
                _claude_user("元信息不应出现", isMeta=True),
                _claude_user("侧链问题不应出现", isSidechain=True),
                _claude_user("<command-name>/clear</command-name>"),
                _claude_user("<local-command-stdout>本地输出不应出现</local-command-stdout>"),
                _claude_user(
                    "真实问题在这里\n<system-reminder>注入提醒不应出现</system-reminder>"
                ),
                _claude_assistant([{"type": "thinking", "thinking": "没有正文的思考"}], isMeta=True),
                _claude_assistant([{"type": "text", "text": "真实回答"}]),
            ],
        )
        self.assertEqual(recent(path, "claude"), "用户：真实问题在这里\n助手：真实回答")

    def test_string_content_supported_for_both_roles(self) -> None:
        path = self._file(
            "claude-strings.jsonl",
            [
                _claude_user("字符串形式的问题"),
                _claude_assistant("字符串形式的回答"),
            ],
        )
        self.assertEqual(recent(path, "claude"), "用户：字符串形式的问题\n助手：字符串形式的回答")


class CleaningTests(TranscriptTestCase):
    def test_removes_code_blocks_credentials_and_absolute_paths(self) -> None:
        message = (
            "请检查这段代码：\n"
            "```python\n"
            'print("hi")\n'
            "```\n"
            "路径在 C:\\Users\\tester\\project\\app.py 和 /home/tester/app.py，"
            "文档见 https://example.com/docs/guide\n"
            "API_KEY=sk-abcdefghijklmnopqrstuvwx\n"
            "password: hunter2\n"
            "正常的一行"
        )
        path = self._file(
            "clean.jsonl",
            [_codex_user(message), _codex_assistant("已查看")],
        )
        output = recent(path, "codex")
        self.assertIn("请检查这段代码", output)
        self.assertIn("<路径>", output)
        self.assertIn("文档见 https://example.com/docs/guide", output)
        self.assertIn("正常的一行", output)
        self.assertNotIn("```", output)
        self.assertNotIn('print("hi")', output)
        self.assertNotIn("C:\\Users", output)
        self.assertNotIn("/home/tester", output)
        self.assertNotIn("API_KEY", output)
        self.assertNotIn("sk-abc", output)
        self.assertNotIn("password", output)
        self.assertNotIn("hunter2", output)

    def test_removes_credential_value_line_without_keyword(self) -> None:
        message = "请使用下面的令牌\nghp_abcdefghijklmnopqrstuvxyz123\n后续说明"
        path = self._file("clean-token.jsonl", [_codex_user(message)])
        output = recent(path, "codex")
        self.assertIn("请使用下面的令牌", output)
        self.assertIn("后续说明", output)
        self.assertNotIn("ghp_", output)

    def test_keeps_inline_code_and_urls(self) -> None:
        message = "调用 `recent()` 前请阅读 https://example.com/a/b 的说明"
        path = self._file("clean-inline.jsonl", [_codex_user(message)])
        self.assertEqual(recent(path, "codex"), f"用户：{message}")

    def test_removes_paths_attached_to_chinese_text(self) -> None:
        message = "打开D:\\project\\demo\\README.md 查看 /usr/local/share/app 目录"
        path = self._file("clean-cn-path.jsonl", [_codex_user(message)])
        output = recent(path, "codex")
        self.assertNotIn("D:\\project", output)
        self.assertNotIn("/usr/local", output)
        self.assertIn("<路径>", output)


class TurnAndLengthTests(TranscriptTestCase):
    def test_keeps_at_most_three_recent_turns_in_order(self) -> None:
        records: list[object] = []
        for index in range(1, 6):
            records.append(_codex_user(f"第{index}问"))
            records.append(_codex_assistant(f"第{index}答"))
        path = self._file("three-turns.jsonl", records)
        self.assertEqual(
            recent(path, "codex"),
            "用户：第3问\n助手：第3答\n\n用户：第4问\n助手：第4答\n\n用户：第5问\n助手：第5答",
        )

    def test_total_length_limit_drops_oldest_turns_first(self) -> None:
        records: list[object] = []
        for index in range(1, 6):
            records.append(_codex_user(f"问题{index}：请帮我分析这个主题"))
            records.append(_codex_assistant("答" * 400))
        path = self._file("length.jsonl", records)
        output = recent(path, "codex")
        self.assertLessEqual(len(output), 1200)
        self.assertIn("问题5", output)
        self.assertIn("问题4", output)
        self.assertNotIn("问题3", output)
        self.assertLess(output.index("问题4"), output.index("问题5"))

    def test_long_newest_answer_is_truncated_not_question(self) -> None:
        question = "最新提问：请总结当前改动"
        path = self._file(
            "long-answer.jsonl",
            [_codex_user(question), _codex_assistant("答" * 3000)],
        )
        output = recent(path, "codex")
        self.assertLessEqual(len(output), 1200)
        self.assertTrue(output.startswith(f"用户：{question}\n助手："))
        self.assertTrue(output.endswith("…"))

    def test_overlong_newest_question_drops_answer(self) -> None:
        question = "最新提问起点" + "甲" * 2000
        path = self._file(
            "long-question.jsonl",
            [_codex_user(question), _codex_assistant("很长的回答" + "乙" * 500)],
        )
        output = recent(path, "codex")
        self.assertLessEqual(len(output), 1200)
        self.assertTrue(output.startswith("用户：最新提问起点"))
        self.assertTrue(output.endswith("…"))
        self.assertNotIn("助手：", output)

    def test_turn_without_assistant_reply(self) -> None:
        path = self._file("user-only.jsonl", [_codex_user("只问了问题")])
        self.assertEqual(recent(path, "codex"), "用户：只问了问题")


class ConfirmationAndEmptyTests(TranscriptTestCase):
    def test_confirmation_only_latest_question_returns_empty(self) -> None:
        confirmations = [
            "继续",
            "好的",
            "执行",
            "好的，继续",
            "继续吧",
            "收到！",
            "OK",
            "please continue",
            "嗯，继续执行",
        ]
        for index, confirmation in enumerate(confirmations):
            with self.subTest(confirmation=confirmation):
                path = self._file(
                    f"confirm-{index}.jsonl",
                    [
                        _codex_user("实现排序算法"),
                        _codex_assistant("已完成初版"),
                        _codex_user(confirmation),
                        _codex_assistant("继续处理中"),
                    ],
                )
                self.assertEqual(recent(path, "codex"), "")

    def test_non_confirmation_question_is_not_filtered(self) -> None:
        questions = ["继续执行这个模块", "好的，请把日志贴出来", "帮我执行单元测试"]
        for index, question in enumerate(questions):
            with self.subTest(question=question):
                path = self._file(
                    f"not-confirm-{index}.jsonl",
                    [_codex_user(question), _codex_assistant("收到回复")],
                )
                self.assertIn(f"用户：{question}", recent(path, "codex"))

    def test_no_valid_user_message_returns_empty(self) -> None:
        cases = {
            "only-assistant.jsonl": [_codex_assistant("没有用户提问")],
            "only-context.jsonl": [
                _codex_user("<environment_context>\n<shell>pwsh</shell>\n</environment_context>")
            ],
            "invalid-lines.jsonl": ["not json", "[1, 2, 3]", '{"broken": '],
        }
        for name, records in cases.items():
            with self.subTest(name=name):
                self.assertEqual(recent(self._file(name, records), "codex"), "")

    def test_empty_and_missing_file_return_empty(self) -> None:
        empty = self.tmp / "empty.jsonl"
        empty.write_text("", encoding="utf-8")
        self.assertEqual(recent(empty, "codex"), "")
        self.assertEqual(recent(self.tmp / "missing.jsonl", "claude"), "")

    def test_unknown_agent_raises_value_error(self) -> None:
        with self.assertRaises(ValueError):
            recent(self.tmp / "missing.jsonl", "unknown")


class TailReadingTests(TranscriptTestCase):
    def test_only_tail_is_read_and_truncated_first_line_is_skipped(self) -> None:
        giant = "乙" * (MAX_TAIL_BYTES // 2)  # UTF-8 下约 1.5 倍上限，确保越过尾部窗口
        path = self._file(
            "tail.jsonl",
            [
                _codex_user("早期问题标记"),
                _codex_assistant("早期回答标记"),
                _codex_assistant(giant),
                _codex_user("最近问题标记"),
                _codex_assistant("最近回答标记"),
            ],
        )
        self.assertGreater(path.stat().st_size, MAX_TAIL_BYTES)
        self.assertEqual(
            recent(path, "codex"),
            "用户：最近问题标记\n助手：最近回答标记",
        )

    def test_tail_window_keeps_multiple_recent_turns(self) -> None:
        records: list[object] = []
        for index in range(1, 5):
            records.append(_codex_user(f"尾部问题{index}"))
            records.append(_codex_assistant(f"尾部回答{index}"))
        path = self._file("tail-multi.jsonl", records)
        output = recent(path, "codex")
        self.assertIn("尾部问题2", output)
        self.assertIn("尾部问题4", output)
        self.assertNotIn("尾部问题1", output)


if __name__ == "__main__":
    unittest.main()
