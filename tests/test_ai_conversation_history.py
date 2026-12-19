"""67+AI Phase 2 持久對話歷史離線測試。

本機 SQLite（tmp DB）、抽取 main.py 節點執行；工具卡註記用真
discord.py 2.7.1 的 Embed / LayoutView 驗證。不新增任何指令。
"""
import ast
import logging
import os
import pathlib
import re
import sqlite3
import tempfile
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)
NOW = 1_800_000_000

WANT_ASSIGN = {
    "AI_CONV_MAX_MESSAGES", "AI_CONV_MAX_CHARS_PER_MSG",
    "AI_CONV_MAX_STORED_CHARS", "AI_CONV_PROMPT_TOKEN_BUDGET",
    "AI_CONV_PROMPT_TOKEN_BUDGET_WITH_CHAIN", "AI_CONV_KEEP_HEAD",
    "AI_CONV_KEEP_TAIL", "AI_CONV_SUMMARY_MAX_CHARS",
    "AI_CONV_IDLE_EXPIRE_SEC", "AI_CONV_GLOBAL_MAX_MESSAGES",
    "AI_CONV_GLOBAL_MAX_CONVERSATIONS", "AI_CONV_PRUNE_INTERVAL_SEC",
    "_AI_CONV_LAST_PRUNE", "_AI_CONV_INITED_PATHS", "_AI_CONV_SUMMARY_PREFIX",
    "_AI_CONV_TIME_GAP_NOTE", "AI_HISTORY_TIME_GAP_SEC",
    "AI_FILE_SUMMARY_MAX_CHARS",
}
WANT_FUNC = {
    "_ai_conv_key", "_ai_conv_conn", "ai_conv_estimate_tokens",
    "_ai_conv_trim_content", "_ai_conv_summarize",
    "_ai_conv_enforce_bounds", "_ai_conv_append_conn",
    "_ai_conv_maybe_prune", "ai_conv_append", "ai_conv_append_turn",
    "ai_conv_load", "ai_conv_source_ids",
    "ai_conv_build_prompt_messages", "ai_conv_prune", "ai_conv_clear",
    "ai_conv_tool_result_note", "ai_conv_assistant_text",
    "ai_answer_summary",
}


def build_ns(db_path):
    ns = {
        "sqlite3": sqlite3, "time": time, "re": re,
        "logger": logging.getLogger("test"), "DB_PATH": db_path,
    }
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in WANT_FUNC:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "<extract>", "exec"), ns)
    return ns


class ConversationHistoryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.db = os.path.join(self.tmp, "bot.db")
        self.ns = build_ns(self.db)

    def append(self, guild, user, role, content, **kw):
        kw.setdefault("created_at", NOW)
        kw.setdefault("db_path", self.db)
        return self.ns["ai_conv_append"](guild, user, role, content, **kw)

    def load(self, guild, user, **kw):
        kw.setdefault("now", NOW)
        kw.setdefault("db_path", self.db)
        return self.ns["ai_conv_load"](guild, user, **kw)

    def build(self, guild, user, **kw):
        kw.setdefault("now", NOW)
        kw.setdefault("db_path", self.db)
        return self.ns["ai_conv_build_prompt_messages"](guild, user, **kw)

    def test_200_message_cap_folds_oldest_into_bounded_summary(self):
        for i in range(250):
            self.assertTrue(self.append(
                111, 222, "user" if i % 2 == 0 else "assistant",
                f"message-{i} " + "x" * 50, source_msg_id=1000 + i))
        data = self.load(111, 222)
        self.assertEqual(len(data["messages"]), 200)
        self.assertIn("message-249", data["messages"][-1]["content"])
        self.assertNotIn("message-0 ", data["messages"][0]["content"])
        self.assertTrue(data["summary"])
        self.assertLessEqual(len(data["summary"]),
                             self.ns["AI_CONV_SUMMARY_MAX_CHARS"])

    def test_per_message_cap_and_role_validation_and_dedup(self):
        self.assertTrue(self.append(111, 222, "user", "字" * 5000,
                                    source_msg_id=42))
        data = self.load(111, 222)
        self.assertLessEqual(len(data["messages"][0]["content"]), 2000)
        self.assertIn("truncated", data["messages"][0]["content"])
        # 同一則 Discord 訊息不重複存；system/tool 原始訊息不存
        self.assertFalse(self.append(111, 222, "user", "again",
                                     source_msg_id=42))
        self.assertFalse(self.append(111, 222, "system", "secret prompt"))
        self.assertFalse(self.append(111, 222, "tool", "{}"))
        self.assertEqual(len(self.load(111, 222)["messages"]), 1)

    def test_stored_char_cap(self):
        self.ns["AI_CONV_MAX_STORED_CHARS"] = 5000
        for i in range(10):
            self.append(111, 222, "user", f"{i}" + "y" * 1999)
        data = self.load(111, 222)
        total = sum(len(m["content"]) for m in data["messages"])
        self.assertLessEqual(total, 5000)
        self.assertTrue(data["summary"])

    def test_token_estimate_cjk_heavier_than_ascii(self):
        est = self.ns["ai_conv_estimate_tokens"]
        self.assertGreater(est("字" * 100), est("a" * 100) * 2)

    def test_compression_token_bound_keeps_head_and_tail(self):
        for i in range(60):
            self.append(111, 222, "user" if i % 2 == 0 else "assistant",
                        f"訊息{i} " + "字" * 500, source_msg_id=2000 + i)
        for budget in (10000, 3000, 1000):
            msgs = self.build(111, 222, token_budget=budget)
            self.assertLessEqual(
                self.ns["ai_conv_estimate_tokens"](msgs), budget,
                f"budget={budget}")
            joined = "\n".join(m["content"] for m in msgs)
            self.assertIn("訊息59", joined)  # 尾段保留
            if budget >= 10000:
                self.assertIn("訊息0", joined)  # 頭段保留（預算夠時）
            if budget >= 3000:
                self.assertIn("Earlier persistent conversation summary", joined)
            # 中段不以全文 verbatim 出現
            self.assertNotIn("訊息30 " + "字" * 500, joined)

    def test_time_gap_note_fixed_text(self):
        self.append(111, 222, "user", "first", created_at=NOW)
        self.append(111, 222, "assistant", "second",
                    created_at=NOW + 3600)
        msgs = self.build(111, 222, now=NOW + 3600)
        notes = [m["content"] for m in msgs if "System note" in m["content"]]
        self.assertEqual(
            notes, ["[System note: a long time passed between messages.]"])

    def test_idle_expiry_deletes_conversation(self):
        self.append(111, 222, "user", "hello")
        self.assertEqual(len(self.load(111, 222, now=NOW + 29 * 86400)
                             ["messages"]), 1)
        expired = self.load(111, 222, now=NOW + 31 * 86400)
        self.assertEqual(expired, {"summary": "", "messages": []})
        conn = sqlite3.connect(self.db)
        self.assertEqual(conn.execute(
            "SELECT COUNT(*) FROM ai_conversation_messages").fetchone()[0], 0)
        conn.close()

    def test_global_prune_bounds(self):
        for user in (1, 2, 3):
            for i in range(10):
                self.append(111, user, "user", f"u{user}-{i}",
                            created_at=NOW + user)
        self.ns["AI_CONV_GLOBAL_MAX_MESSAGES"] = 10
        self.ns["AI_CONV_GLOBAL_MAX_CONVERSATIONS"] = 2
        stats = self.ns["ai_conv_prune"](now=NOW + 10, db_path=self.db)
        conn = sqlite3.connect(self.db)
        msgs = conn.execute(
            "SELECT COUNT(*) FROM ai_conversation_messages").fetchone()[0]
        convs = conn.execute(
            "SELECT COUNT(*) FROM ai_conversations").fetchone()[0]
        conn.close()
        self.assertLessEqual(msgs, 10)
        self.assertLessEqual(convs, 2)
        self.assertGreater(stats["deleted_messages"], 0)

    def test_prune_expires_idle_conversations(self):
        self.ns["_AI_CONV_LAST_PRUNE"] = NOW  # 避免 append 時自動修剪先跑
        self.append(111, 1, "user", "old", created_at=NOW - 40 * 86400)
        self.append(111, 2, "user", "new", created_at=NOW)
        stats = self.ns["ai_conv_prune"](now=NOW, db_path=self.db)
        self.assertEqual(stats["expired_conversations"], 1)
        self.assertEqual(self.load(111, 1)["messages"], [])
        self.assertEqual(len(self.load(111, 2)["messages"]), 1)

    def test_dm_guild_and_user_isolation(self):
        self.append(None, 222, "user", "dm hello")
        self.append(111, 222, "user", "guild hello")
        self.append(111, 333, "user", "other user")
        self.append(999, 222, "user", "other guild")
        self.assertEqual([m["content"] for m in self.load(0, 222)["messages"]],
                         ["dm hello"])
        self.assertEqual([m["content"] for m in self.load(None, 222)["messages"]],
                         ["dm hello"])
        self.assertEqual([m["content"] for m in self.load(111, 222)["messages"]],
                         ["guild hello"])
        self.assertEqual([m["content"] for m in self.load(111, 333)["messages"]],
                         ["other user"])
        self.assertEqual([m["content"] for m in self.load(999, 222)["messages"]],
                         ["other guild"])

    def test_exclude_source_ids_avoids_reply_chain_duplication(self):
        self.append(111, 222, "user", "in chain", source_msg_id=555)
        self.append(111, 222, "assistant", "older background",
                    source_msg_id=444)
        msgs = self.build(111, 222, exclude_source_ids={555})
        joined = "\n".join(m["content"] for m in msgs)
        self.assertNotIn("in chain", joined)
        self.assertIn("older background", joined)
        self.assertEqual(
            self.ns["ai_conv_source_ids"](111, 222, db_path=self.db),
            {"444", "555"})

    def test_append_turn_and_clear_backend(self):
        ok = self.ns["ai_conv_append_turn"](
            111, 222, "question", "answer", user_source_id=1,
            assistant_source_id=2, created_at=NOW, db_path=self.db)
        self.assertTrue(ok)
        self.assertEqual([m["role"] for m in self.load(111, 222)["messages"]],
                         ["user", "assistant"])
        self.assertFalse(self.ns["ai_conv_append_turn"](
            111, 222, "", "answer", created_at=NOW, db_path=self.db))
        self.assertEqual(
            self.ns["ai_conv_clear"](111, 222, db_path=self.db), 2)
        self.assertEqual(self.load(111, 222)["messages"], [])

    def test_file_answer_stores_summary_not_full_text(self):
        full = "摘要段落。\n\n" + "全文內容" * 5000
        stored = self.ns["ai_conv_assistant_text"](full, file_attached=True)
        self.assertIn("摘要段落", stored)
        self.assertIn("sent as a file attachment", stored)
        self.assertLessEqual(len(stored), 2000)
        self.assertNotIn("全文內容" * 100, stored)

    def test_tool_result_note_bounded_real_discord(self):
        try:
            import discord
            from discord import ui
        except ImportError:
            self.skipTest("discord.py not installed")
        self.assertEqual(discord.__version__, "2.7.1")
        emb = discord.Embed(title="Balance", description="x" * 2000)
        emb.add_field(name="User", value="<@222>")
        view = ui.LayoutView(timeout=None)
        view.add_item(ui.Container(ui.TextDisplay("card text " * 200)))
        note = self.ns["ai_conv_tool_result_note"]([emb], [view])
        self.assertIn("Tool result shown in Discord", note)
        self.assertLess(len(note), 600)
        self.assertEqual(self.ns["ai_conv_tool_result_note"]([], []), "")


class IntegrationOrderingTest(unittest.TestCase):
    """組裝順序：ban 先擋；system（語言/persona/開發者）在歷史之前；
    持久歷史在回覆鏈之前；本則問題最後；不新增指令。"""

    def test_main_flow_ordering(self):
        ban = SRC.index("if trigger_ai and ai_ban_is_banned(message.author.id):")
        persistent = SRC.index("_persistent_history = ai_conv_build_prompt_messages(")
        self.assertLess(ban, persistent)
        merge = SRC.index(
            "conversation_history = _persistent_history + \\")
        self.assertLess(persistent, merge)
        # channel clues filter out persistent/chain messages
        self.assertIn("str(msg.id) in _persistent_source_ids", SRC)
        self.assertIn("exclude_source_ids=_reply_chain_ids | {message.id}", SRC)
        system_lang = SRC.index("ai_language_prompt(message.author.id)", merge)
        # Phase A2：persona 在 untrusted context 組裝處，不在 system
        persona = SRC.index("_ai_untrusted_context_message([", merge)
        developer = SRC.index("ai_developer_context(message.author.id)", merge)
        extend = SRC.index("ai_messages.extend(conversation_history)")
        current = SRC.index('"content": _user_payload(clean_for_model, image_urls)')
        self.assertLess(system_lang, extend)
        self.assertLess(persona, extend)
        self.assertIn("guild_persona.strip()", SRC[persona:extend])
        self.assertNotIn("guild_persona", SRC[system_lang:persona])
        self.assertLess(developer, extend)
        self.assertLess(extend, current)

    def test_followup_ordering_and_storage(self):
        ban = SRC.index("if ai_ban_is_banned(author.id):")
        history = SRC.index("_fu_history = ai_conv_build_prompt_messages(")
        label = SRC.index(
            '{"role": "user", "content": MentionResolver.resolve(label, guild)}')
        self.assertLess(ban, history)
        self.assertLess(history, label)
        self.assertIn("*_fu_history,", SRC)
        # ai_messages 內 system（語言/開發者）在 *_fu_history 之前
        system = SRC.index('"role": "system",', history)
        fu = SRC.index("*_fu_history,", history)
        self.assertLess(system, fu)
        self.assertIn("ai_language_prompt(author.id)", SRC[system:fu])
        self.assertIn("ai_developer_context(author.id)", SRC[system:fu])

    def test_store_only_after_delivery_three_branches(self):
        self.assertEqual(SRC.count("_store_ai_turn(sent)"), 3)
        self.assertIn("[image attached]", SRC)
        self.assertIn("ai_conv_tool_result_note(", SRC)

    def test_no_new_commands(self):
        for name in ('name="ai-clear"', 'name="ai-history"',
                     "name='ai-clear'", "name='ai-history'"):
            self.assertNotIn(name, SRC)

    def test_local_only_no_turso(self):
        # 持久歷史表只出現在本機建表/查詢，不進 Turso 同步清單字串
        for line in SRC.splitlines():
            if "ai_conversation" in line:
                self.assertNotIn("turso", line.lower())


if __name__ == "__main__":
    unittest.main()
