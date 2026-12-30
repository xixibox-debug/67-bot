"""67+AI 狀態訊息（Connecting/Thinking/Generating/Tool）不得提及提問者的回歸測試。

背景：狀態訊息初次 send（Connecting）有帶 mention_author=False +
AI_NO_PING_MENTIONS，不會 ping；但每 5 秒更新階段的 progress_msg.edit()
原本沒帶 allowed_mentions，Discord 在 edit 時以預設值重新判定提及，
把 reply 的 replied-user 提及重新套上（黃底 + ping），所以 Thinking/
Generating 會提及、Connecting 不會。本測試鎖住 send 與 edit 兩處都帶
AI_NO_PING_MENTIONS，並確認最終回答仍帶提及。
"""
import ast
import pathlib
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)


def _find_func(name):
    for node in ast.walk(TREE):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            return node
    raise AssertionError(f"function {name} not found")


def _kw(call, name):
    for kw in call.keywords:
        if kw.arg == name:
            return kw.value
    return None


def _is_name(node, name):
    return isinstance(node, ast.Name) and node.id == name


class StatusSendEditAuditTest(unittest.TestCase):
    def test_progress_view_only_used_in_progress_loop(self):
        """_ai_progress_view 的所有呼叫點都必須在 _ai_progress_loop 內（主流程與 follow-up 共用）
        （狀態訊息只有一個 send 點與一個 edit 點，沒有第二條路徑）。"""
        owner = _find_func("_ai_progress_loop")
        inside = {id(n) for n in ast.walk(owner)}
        uses = [
            n for n in ast.walk(TREE)
            if isinstance(n, ast.Call) and _is_name(n.func, "_ai_progress_view")
        ]
        self.assertEqual(len(uses), 2, "expected exactly send + edit call sites")
        for u in uses:
            self.assertIn(id(u), inside)

    def test_status_send_no_ping(self):
        owner = _find_func("_ai_progress_loop")
        sends = [
            n for n in ast.walk(owner)
            if isinstance(n, ast.Call) and _is_name(n.func, "send")
        ]
        self.assertEqual(len(sends), 1)
        call = sends[0]
        self.assertTrue(_is_name(_kw(call, "allowed_mentions"), "AI_NO_PING_MENTIONS"))
        ma = _kw(call, "mention_author")
        self.assertIsInstance(ma, ast.Constant)
        self.assertIs(ma.value, False)

    def test_status_edit_no_ping(self):
        """回歸點：edit 必須帶 allowed_mentions=AI_NO_PING_MENTIONS。"""
        owner = _find_func("_ai_progress_loop")
        edits = [
            n for n in ast.walk(owner)
            if isinstance(n, ast.Call)
            and isinstance(n.func, ast.Attribute) and n.func.attr == "edit"
        ]
        self.assertEqual(len(edits), 1)
        self.assertTrue(
            _is_name(_kw(edits[0], "allowed_mentions"), "AI_NO_PING_MENTIONS"),
            "progress_msg.edit must pass allowed_mentions=AI_NO_PING_MENTIONS",
        )

    def test_final_answers_still_ping(self):
        """最終回答三個分支 + follow-up 回答仍帶 AI_PING_MENTIONS 與
        mention_author=True（不得被本次修復波及）。"""
        kw_sites = 0
        dict_sites = 0
        for node in ast.walk(TREE):
            _am = _kw(node, "allowed_mentions") if isinstance(node, ast.Call) else None
            if isinstance(node, ast.Call) and (
                _is_name(_am, "AI_PING_MENTIONS")
                or (isinstance(_am, ast.Call)
                    and _is_name(_am.func, "_ai_edit_mentions"))
            ):
                kw_sites += 1
            if isinstance(node, ast.Dict):
                for k, v in zip(node.keys, node.values):
                    if isinstance(k, ast.Constant) and k.value == "allowed_mentions" \
                            and _is_name(v, "AI_PING_MENTIONS"):
                        dict_sites += 1
        # 答案 edit 帶 _ai_edit_mentions(owner) 明確原作者 id
        # 保留黃底（OSLF 2026-12-29）；最終回答帶 AI_PING_MENTIONS
        self.assertGreaterEqual(kw_sites + SRC.count('_ai_edit_mentions('), 3)
        self.assertGreaterEqual(dict_sites, 3)
        self.assertNotIn("_ai_answer_mentions", SRC)
        self.assertIn('"mention_author": True', SRC)


class PayloadRuntimeTest(unittest.TestCase):
    """以真 discord.py 驗證 payload：edit 帶 AI_NO_PING_MENTIONS 時
    allowed_mentions 存在且 parse 為空、replied_user 不為 True；
    不帶時整個 key 缺席（Discord 預設重新判定 = 原 bug）。"""

    def _constants(self):
        import discord
        ns = {"discord": discord}
        for node in TREE.body:
            if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(
                node.targets[0], ast.Name
            ) and node.targets[0].id in ("AI_NO_PING_MENTIONS", "AI_PING_MENTIONS"):
                exec(compile(ast.Module(body=[node], type_ignores=[]), "<const>", "exec"), ns)
        return ns["AI_NO_PING_MENTIONS"], ns["AI_PING_MENTIONS"]

    def test_payloads(self):
        try:
            import discord  # noqa: F401
            from discord.http import handle_message_parameters
        except ImportError:
            self.skipTest("discord.py not installed")
        no_ping, ping = self._constants()
        self.assertIs(no_ping.replied_user, False)
        self.assertIs(ping.replied_user, True)

        # 初次 send（Connecting）：mention_author=False 注入 replied_user=False
        p = handle_message_parameters(allowed_mentions=no_ping, mention_author=False)
        self.assertEqual(p.payload["allowed_mentions"], {"parse": [], "replied_user": False})

        # edit（修復後）：allowed_mentions 存在、parse 空、replied_user 非 True
        p = handle_message_parameters(allowed_mentions=no_ping)
        self.assertIn("allowed_mentions", p.payload)
        self.assertEqual(p.payload["allowed_mentions"]["parse"], [])
        self.assertIsNot(p.payload["allowed_mentions"].get("replied_user"), True)

        # edit（修復前）：整個 key 缺席 -> Discord 預設重新判定（bug 機制）
        p = handle_message_parameters()
        self.assertNotIn("allowed_mentions", p.payload)

        # 最終回答：replied_user=True 明確送出
        p = handle_message_parameters(allowed_mentions=ping, mention_author=True)
        self.assertEqual(p.payload["allowed_mentions"], {"parse": [], "replied_user": True})


if __name__ == "__main__":
    unittest.main()


class AnswerEditChannelTest(unittest.TestCase):
    def test_expand_uses_message_edit_channel(self):
        # 展開/收合與逾期同走 message.edit；interaction edit 通道掉黃底
        self.assertIn("async def _ai_answer_message_edit", SRC)
        self.assertIn("await interaction.response.defer()", SRC)
        self.assertIn("await msg.edit(view=view", SRC)
        self.assertGreaterEqual(SRC.count("_ai_answer_message_edit("), 4)
