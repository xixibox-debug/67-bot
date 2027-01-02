"""67+AI LaTeX 公式（OSLF 2027-01-02「做轉圖」+同日修正）測試。

只有單獨一段的大 display 公式用 Pillow 自排版渲染 PNG
（DejaVu Serif 專用）放 MediaGallery；句中公式（inline /
句中 display / 單獨小公式）轉 Unicode 配 backtick；金額
不誤傷、code 內不轉；缺字退文字；每則最多 4 張。
"""
import ast
import asyncio
import logging
import os
import pathlib
import random
import re
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN_PREFIX = (
    "AI_TABLE_FONT", "AI_LATEX_FONT", "_LATEX_", "_SUBSCRIPT_MAP",
    "_SUPERSCRIPT_MAP", "_CJK_RE", "_CODE_SPAN_RE", "_THOUGHT_LINE_RE",
    "_AI_STEP_LINE_RE", "_SEARCH_FAILED_LINE_RE", "AI_SEARCH_FAILED_LINE",
    "AI_INFO_EMOJI_ID", "AI_UP_EMOJI_ID", "AI_ANSWER_BUTTON_TTL",
)
WANT_FUNC_PREFIX = (
    "_lx_", "_latex_", "latex_to_unicode", "render_latex",
    "find_latex", "prepare_latex", "_to_superscript", "_to_subscript",
    "_split_code_spans", "parse_md_segments", "_md_", "split_ai_reply",
    "render_table_png", "_load_", "_bold_font", "_parse_bold",
    "_pick_font", "build_ai_reply_views", "_ai_answer_state",
    "_ai_answer_header_items", "_fmt_", "_strip_leading",
)
WANT_CLASS = {"_LatexParser", "AIAnswerLayoutView", "_AIAnswerInfoButton"}

# 本機測試字體（主機 /home/container/fonts/ 同名檔；CI 無字體時
# 渲染測試 skip，Unicode 轉換測試照跑）
_LOCAL_FONT = pathlib.Path(
    "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf")
_LOCAL_FONT_BOLD = pathlib.Path(
    "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf")


def _stub_discord():
    """本機無 discord.py 時的最小 stub（CI 有真 discord.py 走真路徑）。"""
    import types
    class _NS(types.SimpleNamespace):
        def __getattr__(self, name):
            return type(name, (), {})
    discord = _NS()
    ui = types.SimpleNamespace()

    class Item:
        def __init__(self, *a, **kw):
            self.children = list(a)
            self.content = kw.get("content")
            self.kw = kw
            self.accessory = kw.get("accessory")
        def to_components(self):
            return repr((type(self).__name__, self.content, self.kw,
                         [getattr(c, "to_components", lambda: repr(c))()
                          for c in self.children],
                         repr(self.accessory)))
    class LayoutView(Item):
        def __init__(self, *a, **kw):
            super().__init__()
            self.children = []
        def add_item(self, item):
            self.children.append(item)
    class Button(Item):
        def __init__(self, *a, **kw):
            super().__init__(*a, **kw)
            self.label = kw.get("label")
            self.disabled = False
            self.style = kw.get("style")
            self.emoji = None
            self.custom_id = None
    class TextDisplay(Item):
        def __init__(self, content):
            super().__init__()
            self.content = content
    ui.LayoutView, ui.Button, ui.TextDisplay = LayoutView, Button, TextDisplay
    ui.MediaGallery = type("MediaGallery", (Item,), {})
    ui.Separator = type("Separator", (Item,), {})
    ui.Container = type("Container", (Item,), {})
    ui.Section = type("Section", (Item,), {})
    ui.ActionRow = type("ActionRow", (Item,), {})
    discord.MediaGalleryItem = lambda media=None, description=None, **kw: \
        types.SimpleNamespace(media=media, description=description)
    discord.File = lambda fp, filename=None: types.SimpleNamespace(
        fp=fp, filename=filename)
    discord.SeparatorSpacing = types.SimpleNamespace(small=1, large=2)
    discord.PartialEmoji = lambda name=None, id=None: (name, id)
    discord.ButtonStyle = types.SimpleNamespace(primary=1, secondary=2)
    discord.Forbidden = type("Forbidden", (Exception,), {})
    return discord, ui


def build_ns():
    try:
        import discord
        from discord import ui
    except ImportError:
        discord, ui = _stub_discord()

    class _StubFollowupButton(ui.Button):
        def __init__(self, label, idx):
            super().__init__(label=label)

    ns = {"discord": discord, "ui": ui, "time": time, "random": random,
          "re": re, "os": os, "asyncio": asyncio,
          "logger": logging.getLogger("test-latex"),
          "AIFollowupButton": _StubFollowupButton}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id.startswith(WANT_ASSIGN_PREFIX):
            nodes.append(node)
        elif isinstance(node, ast.AnnAssign) \
                and isinstance(node.target, ast.Name) \
                and node.target.id.startswith(WANT_ASSIGN_PREFIX):
            nodes.append(node)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name.startswith(WANT_FUNC_PREFIX):
            nodes.append(node)
        elif isinstance(node, ast.ClassDef) and node.name in WANT_CLASS:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
    if _LOCAL_FONT.exists():
        ns["AI_LATEX_FONT"] = str(_LOCAL_FONT)
    return ns


def _png_size(data: bytes):
    import struct
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    w, h = struct.unpack(">II", data[16:24])
    return w, h


class LatexUnicodeTest(unittest.TestCase):
    def setUp(self):
        self.ns = build_ns()

    def test_inline_conversion_table(self):
        r = self.ns["render_latex_inline"]
        self.assertEqual(r(r"$\frac{a}{b}$"), "`a/b`")
        self.assertEqual(r(r"$\frac{x+1}{y-1}$"), "`(x+1)/(y-1)`")
        self.assertEqual(r(r"$\sqrt{x}$"), "`√x`")
        self.assertEqual(r(r"$\sqrt{x+1}$"), "`√(x+1)`")
        self.assertEqual(r(r"$\alpha + \pi \leq \infty$"), "`α + π ≤ ∞`")
        self.assertEqual(r(r"$x_{i}^{2}$"), "`xᵢ²`")
        self.assertEqual(r(r"$a_{n+1}$"), "`aₙ₊₁`")
        self.assertEqual(r(r"$\int_0^\infty e^{-x} dx$"), "`∫₀^∞ e⁻ˣ dx`")
        self.assertEqual(r(r"\(\text{cm}^2\)"), "`cm²`")
        self.assertEqual(r(r"$\left(\frac{1}{2}\right)$"), "`(1/2)`")

    def test_currency_not_hurt(self):
        r = self.ns["render_latex_inline"]
        self.assertEqual(r("價格 $100 和 $200"), "價格 $100 和 $200")
        self.assertEqual(r("costs $100 and $200 total"),
                         "costs $100 and $200 total")
        self.assertEqual(r("只要 $5"), "只要 $5")

    def test_code_not_converted(self):
        r = self.ns["render_latex_inline"]
        self.assertEqual(r(r"`$\frac{a}{b}$`"), r"`$\frac{a}{b}$`")
        self.assertEqual(r("```\n$$x^2$$\n```"), "```\n$$x^2$$\n```")

    def test_display_left_for_image(self):
        r = self.ns["render_latex_inline"]
        # 句中 display 與 inline 都轉文字配 backtick
        self.assertEqual(r(r"前 $$x^2$$ 後 $y^2$"),
                         "前 `x²` 後 `y²`")
        self.assertEqual(r(r"結果是 $$\frac{1}{2}$$ 沒錯"),
                         "結果是 `1/2` 沒錯")
        # 單獨一段小公式不轉圖，轉文字配 backtick
        self.assertEqual(r("$$x=1$$"), "`x=1`")
        self.assertEqual(r("前文\n\n$$x=1$$\n\n後文"),
                         "前文\n\n`x=1`\n\n後文")
        # 單獨一段大公式（結構或長度>=24）保留給轉圖
        big = r"$$\int_0^\infty e^{-x} dx$$"
        self.assertEqual(r(f"前文\n\n{big}\n\n後文"),
                         f"前文\n\n{big}\n\n後文")
        long_f = "$$a+b+c+d+e+f+g+h+i+j+k+l+m$$"
        self.assertEqual(r(long_f), long_f)
        self.assertEqual(
            self.ns["find_latex_display_formulas"](
                "前\n\n$$\\frac{a}{b}$$\n\n中 $$x=1$$ 句中"
                "\n\n\\[\\sqrt{y}\\]\n\n`$$c$$`"),
            [r"\frac{a}{b}", r"\sqrt{y}"])

    def test_oslf_integral_instance_is_big_standalone(self):
        # OSLF 實例：LaTeX 混 Unicode 上標 x²、xᵃ
        f = r"\int_0^{\infty} \frac{dx}{(1+x²)(1+xᵃ)}, \qquad a \in \mathbb{R}"
        text = f"計算這個積分：\n\n$${f}$$\n\n答案如下。"
        self.assertEqual(
            self.ns["find_latex_display_formulas"](text), [f])
        # Unicode 退回路徑：\qquad 間距、\in、\mathbb{R}→ℝ、
        # 既有上標原樣
        uni = self.ns["latex_to_unicode"](f)
        self.assertIn("a ∈ ℝ", uni)
        self.assertIn("x²", uni)
        self.assertIn("xᵃ", uni)

    def test_matrix_unicode_fallback_text(self):
        u = self.ns["latex_to_unicode"]
        self.assertEqual(
            u(r"\begin{pmatrix} a & b \\ c & d \end{pmatrix}"),
            "[a b; c d]")
        self.assertIn("x", u(r"\begin{cases} x & a \\ y & b \end{cases}"))


class LatexRenderTest(unittest.TestCase):
    def setUp(self):
        try:
            from PIL import Image  # noqa: F401
        except ImportError:
            self.skipTest("Pillow not installed")
        if not _LOCAL_FONT.exists() and not os.path.exists(
                "/home/container/fonts/DejaVuSerif.ttf"):
            self.skipTest("no DejaVuSerif font available")
        self.ns = build_ns()

    def test_render_png_magic_and_sizes(self):
        render = self.ns["render_latex_png"]
        w, h = _png_size(render(r"x^2"))
        self.assertGreater(w, 20)
        self.assertGreater(h, 20)
        # 分數比單行高、根號/上下標不爆尺寸
        _w2, h_frac = _png_size(render(r"\frac{a+b}{c+d}"))
        self.assertGreater(h_frac, h)
        _png_size(render(r"\sqrt{x^2+1}"))
        _png_size(render(r"\sqrt[3]{x}"))
        _png_size(render(r"x_i^2 + a_{n+1}"))
        _png_size(render(r"\sum_{i=1}^{n} i = \frac{n(n+1)}{2}"))
        _png_size(render(r"\int_0^\infty \frac{\ln x}{1+x^2}\,dx"))
        _png_size(render(r"\lim_{x \to 0} \frac{\sin x}{x} = 1"))
        _png_size(render(r"\left(\frac{1}{2}\right)^2"))
        _png_size(render(r"\begin{pmatrix} a & b \\ c & d \end{pmatrix}"))
        _png_size(render(r"\begin{cases} x & a \\ y & b \end{cases}"))

    def test_missing_glyph_raises_for_fallback(self):
        # DejaVu Serif 缺 ∅：渲染 raise，呼叫端退 Unicode
        with self.assertRaises(Exception):
            self.ns["render_latex_png"](r"A = \emptyset")
        # ∈ Serif 有字，正常渲染
        _png_size(self.ns["render_latex_png"](r"x \in A"))
        # 字體檔不存在（OSLF 還沒放）→ raise 退文字，不報錯到回答
        self.ns["AI_LATEX_FONT"] = "/nonexistent/DejaVuSerif.ttf"
        self.ns["_LATEX_GLYPH_CACHE"].clear()
        with self.assertRaises(Exception):
            self.ns["render_latex_png"](r"x^2")

    def test_prepare_cap_four_and_fallback_none(self):
        # 六個單獨一段大公式：前 4 張渲染、超過上限 None
        text = "\n\n".join(
            f"$$\\frac{{{c}}}{{2}}$$" for c in "abcdef")
        pngs = asyncio.run(self.ns["prepare_latex_pngs"](text))
        self.assertEqual(len(pngs), 6)
        self.assertTrue(all(p and p[:4] == b"\x89PNG" for p in pngs[:4]))
        self.assertEqual(pngs[4:], [None, None])
        # 缺字大公式 → None（退文字），不整批失敗
        pngs = asyncio.run(self.ns["prepare_latex_pngs"](
            "$$A = \\emptyset \\cup B \\cup C \\cup D$$\n\n$$\\frac{y}{2}$$"))
        self.assertIsNone(pngs[0])
        self.assertTrue(pngs[1][:4] == b"\x89PNG")
        # 句中/小公式不轉圖 → []，不渲染
        self.assertEqual(
            asyncio.run(self.ns["prepare_latex_pngs"]("純文字 $x$")), [])
        self.assertEqual(asyncio.run(self.ns["prepare_latex_pngs"](
            "句中 $$\\frac{1}{2}$$ 公式")), [])
        self.assertEqual(asyncio.run(self.ns["prepare_latex_pngs"](
            "$$x=1$$")), [])

    def test_render_oslf_integral_instance(self):
        # OSLF 實例渲染：\qquad、\in、\mathbb{R}、Unicode 上標
        f = r"\int_0^{\infty} \frac{dx}{(1+x²)(1+xᵃ)}, \qquad a \in \mathbb{R}"
        w, h = _png_size(self.ns["render_latex_png"](f))
        self.assertGreater(w, 200)
        self.assertGreater(h, 40)

    def test_view_gallery_position_and_rebuild(self):
        ns = self.ns
        png = ns["render_latex_png"](r"\frac{1}{2}")
        views = ns["build_ai_reply_views"](
            "前文\n\n$$\\frac{1}{2}$$\n\n後文", "-# watermark",
            progress_text="-# steps", think_secs=3,
            latex_pngs=[png])
        self.assertEqual(len(views), 1)
        view, files = views[0]
        self.assertEqual([f.filename for f in files], ["latex-0.png"])
        payload = str(view.to_components())
        self.assertIn("attachment://latex-0.png", payload)
        self.assertLess(payload.index("前文"),
                        payload.index("attachment://latex-0.png"))
        self.assertLess(payload.index("attachment://latex-0.png"),
                        payload.index("後文"))
        # 展開重建（info button render callback）圖還在
        render = view._render if hasattr(view, "_render") else None
        if render is not None:
            rebuilt = render(0)
            self.assertIn("attachment://latex-0.png",
                          str(rebuilt.to_components()))

    def test_view_fallback_unicode_no_dollars(self):
        ns = self.ns
        # 單獨一段大公式渲染失敗 → 文字配 backtick
        views = ns["build_ai_reply_views"](
            "前\n\n$$\\begin{pmatrix} a & b \\\\ c & d "
            "\\end{pmatrix}$$\n\n後",
            "-# watermark", latex_pngs=[None])
        view, files = views[0]
        self.assertEqual(files, [])
        payload = str(view.to_components())
        self.assertIn("`[a b; c d]`", payload)
        self.assertNotIn("$$", payload)
        # 句中 display 直接文字配 backtick，不吃公式圖
        views = ns["build_ai_reply_views"](
            r"矩陣 $$\begin{pmatrix} a & b \\ c & d \end{pmatrix}$$ 完",
            "-# watermark", latex_pngs=[])
        view, files = views[0]
        self.assertEqual(files, [])
        self.assertIn("`[a b; c d]`", str(view.to_components()))


if __name__ == "__main__":
    unittest.main()
