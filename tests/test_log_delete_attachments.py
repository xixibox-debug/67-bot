"""delete/edit log 附件顯示 + 原文 code block（OSLF 2026-12-24）。

刪圖片訊息原本只顯示 (empty)，且原文用單行 inline code 包。
修：附件資訊（檔名/類型/大小/URL）另加一塊，原文改三反引號整塊；
附件存進 log_message_cache，raw delete/edit 也拿得到。
"""
import ast
import json
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = (ROOT / "main.py").read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT = {"_log_fmt_content", "_log_attachment_dicts", "_log_fmt_attachments"}


def build_ns():
    ns = {"json": json}
    nodes = [
        n for n in TREE.body
        if isinstance(n, ast.FunctionDef) and n.name in WANT
    ]
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
    return ns


class Att:
    filename = "cat.png"
    content_type = "image/png"
    url = "https://cdn.example/cat.png"
    size = 204800


class LogDeleteAttachments(unittest.TestCase):
    def setUp(self):
        self.ns = build_ns()

    def test_attachment_object(self):
        out = self.ns["_log_fmt_attachments"]([Att()])
        self.assertIn("cat.png", out)
        self.assertIn("image/png", out)
        self.assertIn("200 KB", out)
        self.assertIn("https://cdn.example/cat.png", out)

    def test_attachment_raw_dict_and_json_cache(self):
        raw = [{"filename": "a.jpg", "content_type": "image/jpeg",
                "url": "https://cdn.example/a.jpg", "size": 512}]
        self.assertIn("a.jpg", self.ns["_log_fmt_attachments"](raw))
        self.assertIn("512 B", self.ns["_log_fmt_attachments"](raw))
        cached = json.dumps(self.ns["_log_attachment_dicts"](raw))
        self.assertIn("a.jpg", self.ns["_log_fmt_attachments"](cached))

    def test_no_attachments_empty(self):
        self.assertEqual(self.ns["_log_fmt_attachments"]([]), "")
        self.assertEqual(self.ns["_log_fmt_attachments"](None), "")
        self.assertEqual(self.ns["_log_fmt_attachments"]("not json"), "")

    def test_content_still_empty_marker(self):
        self.assertEqual(self.ns["_log_fmt_content"](""), "(empty)")

    def test_views_use_code_block_not_inline(self):
        self.assertIn('f"```\\n{content}\\n```"', SRC)
        self.assertIn('f"```\\n{old_content}\\n```"', SRC)
        self.assertIn('f"```\\n{new_content}\\n```"', SRC)
        self.assertNotIn('f"`\\n{content}\\n`"', SRC)

    def test_cache_stores_attachments(self):
        self.assertIn("attachments TEXT DEFAULT ''", SRC)
        self.assertIn("ADD COLUMN attachments", SRC)
        self.assertIn("_log_fmt_attachments(getattr(message, \"attachments\", None))", SRC)
        self.assertIn("_log_fmt_attachments(row.get(\"attachments\"))", SRC)


if __name__ == "__main__":
    unittest.main()
