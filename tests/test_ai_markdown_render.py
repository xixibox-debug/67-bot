"""67+AI Discord 不支援 Markdown 格式渲染（OSLF 2026-12-31）測試。

上標有對應 Unicode 小字才轉、沒有保留 ^；註腳 [^1] 轉 (1)；
==高亮== 轉 **粗體**；code block / inline code 內保留字面；
主流程與 follow-up 交付端都要接。AST 抽取，不 import 整支 bot。
"""
import ast
import pathlib
import re
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

_NAMES = (
    "_CODE_SPAN_RE", "_FOOTNOTE_DEF_RE", "_FOOTNOTE_REF_RE",
    "_HIGHLIGHT_RE", "_SUPERSCRIPT_MAP", "_SUPERSCRIPT_RE",
)
_FUNCS = ("_to_superscript", "render_unsupported_markdown")


def build_ns():
    ns = {"re": re}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in _NAMES:
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) \
                and node.name in _FUNCS:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]),
                 "main.py", "exec"), ns)
    return ns


class MarkdownRenderTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.render = staticmethod(
            build_ns()["render_unsupported_markdown"])

    def test_superscript_basic(self):
        self.assertEqual(self.render("x^2 與 10^-6 與 e^x"),
                         "x² 與 10⁻⁶ 與 eˣ")

    def test_superscript_grouped(self):
        self.assertEqual(self.render("x^(n+1) 與 x^{n-1}"),
                         "xⁿ⁺¹ 與 xⁿ⁻¹")

    def test_superscript_paired_and_chain(self):
        self.assertEqual(self.render("2^10^ 個"), "2¹⁰ 個")
        self.assertEqual(self.render("x^2+y^3"), "x²+y³")

    def test_superscript_unmappable_keeps_caret(self):
        # q / Q 沒有對應小字、斜線沒有、 小數點沒有：整組保留 ^
        self.assertEqual(self.render("a^q 與 a^Q"), "a^q 與 a^Q")
        self.assertEqual(self.render("x^(n/2)"), "x^(n/2)")
        self.assertEqual(self.render("x^2.5"), "x^2.5")

    def test_footnote_to_parentheses(self):
        self.assertEqual(
            self.render("結論[^1]與補充[^note]\n\n[^1]: 來源說明"),
            "結論(1)與補充(note)\n\n(1) 來源說明")

    def test_highlight_to_bold(self):
        self.assertEqual(self.render("這是==重要==事項"),
                         "這是**重要**事項")
        self.assertEqual(self.render("==**已粗**=="), "**已粗**")

    def test_comparison_untouched(self):
        self.assertEqual(self.render("a == b == c"), "a == b == c")

    def test_code_preserved(self):
        self.assertEqual(
            self.render("`x^2 ==a== [^1]` 字面\n```\ny^3\n```\nx^2"),
            "`x^2 ==a== [^1]` 字面\n```\ny^3\n```\nx²")

    def test_empty_and_plain(self):
        self.assertEqual(self.render(""), "")
        self.assertEqual(self.render("沒有特殊格式"), "沒有特殊格式")

    def test_wired_main_and_followup(self):
        self.assertIn(
            "_display = render_unsupported_markdown(_display)", SRC)
        self.assertIn("render_unsupported_markdown(\n"
                      "                    _display_reply)", SRC)


if __name__ == "__main__":
    unittest.main()
