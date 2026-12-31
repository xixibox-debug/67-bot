"""67+AI Markdown 勾選框渲染（OSLF 2026-12-31）測試。

[ ] 轉 □、[x]／[X] 轉 ☑，code block / inline code 內保留字面，
連結不受影響；主流程與 follow-up 交付端都要接。AST 抽取，
不 import 整支 bot。
"""
import ast
import pathlib
import re
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)


def build_ns():
    ns = {"re": re}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in (
                    "_CODE_SPAN_RE", "_TASK_CHECKBOX_RE"):
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) \
                and node.name == "render_task_checkboxes":
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]),
                 "main.py", "exec"), ns)
    return ns


class CheckboxRenderTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.render = staticmethod(
            build_ns()["render_task_checkboxes"])

    def test_unchecked(self):
        self.assertEqual(
            self.render("- [ ] 買牛奶\n- [ ] 交報告"),
            "- □ 買牛奶\n- □ 交報告")

    def test_checked_symmetric(self):
        self.assertEqual(
            self.render("- [x] done\n- [X] DONE"),
            "- ☑ done\n- ☑ DONE")

    def test_code_preserved(self):
        self.assertEqual(
            self.render("`[ ]` 字面\n```\n- [ ] code\n```\n- [ ] 外面"),
            "`[ ]` 字面\n```\n- [ ] code\n```\n- □ 外面")

    def test_link_untouched(self):
        self.assertEqual(
            self.render("[文件](https://example.com) 與 [^1]"),
            "[文件](https://example.com) 與 [^1]")

    def test_empty_and_plain(self):
        self.assertEqual(self.render(""), "")
        self.assertEqual(self.render("沒有勾選框"), "沒有勾選框")

    def test_wired_main_and_followup(self):
        self.assertIn(
            "_display_reply = render_task_checkboxes(_display_reply)",
            SRC)
        self.assertIn(
            "_display = render_task_checkboxes(_display)", SRC)


if __name__ == "__main__":
    unittest.main()
