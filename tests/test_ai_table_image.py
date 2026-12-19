"""67+AI 表格轉圖修復（OSLF 2026-12-19）測試。

cell 自動換行、輸出長寬各 ×2、**粗體** 用 Bold 字型（找不到合成加粗）。
"""
import ast
import io
import os
import pathlib
import re
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "AI_TABLE_FONT_LATIN", "AI_TABLE_FONT_CJK", "AI_TABLE_FONT",
    "AI_TABLE_FONT_LATIN_BOLD", "AI_TABLE_FONT_CJK_BOLD",
    "_CJK_RE", "_EMOJI_CHARS", "_EMOJI_SPLIT_RE", "_EMOJI_CHAR_RE",
    "_BOLD_MD_RE",
}
WANT_FUNC = {
    "_bold_font_candidates", "_load_font_from", "_load_table_fonts",
    "_load_table_font_set", "_pick_font", "_parse_bold_runs",
    "render_table_png",
}


def build_ns(bold=True):
    ns = {"os": os, "re": re}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in WANT_FUNC:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), "main.py", "exec"), ns)
    # 本地測試字型（託管主機路徑在本機不存在）
    noto = "/usr/share/fonts/truetype/noto"
    dejavu = "/usr/share/fonts/truetype/dejavu"
    if os.path.exists(f"{noto}/NotoSans-Regular.ttf"):
        ns["AI_TABLE_FONT_LATIN"] = f"{noto}/NotoSans-Regular.ttf"
        ns["AI_TABLE_FONT_CJK"] = f"{noto}/NotoSans-Regular.ttf"
        ns["AI_TABLE_FONT"] = f"{noto}/NotoSans-Regular.ttf"
        ns["AI_TABLE_FONT_LATIN_BOLD"] = f"{noto}/NotoSans-Bold.ttf" if bold else "/nonexistent/Bold.ttf"
        ns["AI_TABLE_FONT_CJK_BOLD"] = f"{noto}/NotoSans-Bold.ttf" if bold else "/nonexistent/Bold.ttf"
    elif os.path.exists(f"{dejavu}/DejaVuSans.ttf"):
        ns["AI_TABLE_FONT_LATIN"] = f"{dejavu}/DejaVuSans.ttf"
        ns["AI_TABLE_FONT_CJK"] = f"{dejavu}/DejaVuSans.ttf"
        ns["AI_TABLE_FONT"] = f"{dejavu}/DejaVuSans.ttf"
        ns["AI_TABLE_FONT_LATIN_BOLD"] = f"{dejavu}/DejaVuSans-Bold.ttf" if bold else "/nonexistent/Bold.ttf"
        ns["AI_TABLE_FONT_CJK_BOLD"] = f"{dejavu}/DejaVuSans-Bold.ttf" if bold else "/nonexistent/Bold.ttf"
    return ns


def png_size(data):
    from PIL import Image
    img = Image.open(io.BytesIO(data))
    return img.size


class TestBoldParse(unittest.TestCase):
    def test_runs(self):
        ns = build_ns()
        self.assertEqual(
            ns["_parse_bold_runs"]("一般 **粗體** 結尾"),
            [("一般 ", False), ("粗體", True), (" 結尾", False)])
        self.assertEqual(
            ns["_parse_bold_runs"]("標題", force_bold=True),
            [("標題", True)])
        self.assertEqual(
            ns["_parse_bold_runs"]("`code`"), [("code", False)])

    def test_bold_candidates(self):
        ns = build_ns()
        cands = ns["_bold_font_candidates"]("/home/container/fonts/NotoSans-Regular.ttf")
        self.assertIn("/home/container/fonts/NotoSans-Bold.ttf", cands)
        cands = ns["_bold_font_candidates"]("/home/container/fonts/GoogleSans-Regular.ttf")
        self.assertIn("/home/container/fonts/GoogleSans-Bold.ttf", cands)


class TestRender(unittest.TestCase):
    HEADERS = ["部分", "策略", "原因"]
    ROWS = [
        ["租入機隊", "維持，不續租最老的幾架", "2年後退租，避免進入維修高峰期"],
        ["母公司購置機隊", "維持飛行，但開始預算大修",
         "10年機齡是結構檢查與引擎大修的分水嶺，**務必**提前編列預算"],
    ]

    def test_wrap_and_2x(self):
        ns = build_ns()
        png = ns["render_table_png"](self.HEADERS, self.ROWS)
        w, h = png_size(png)
        # 長寬各 ×2：3 欄邏輯寬至少 3*72+4=220 → 2x 後 >440；
        # 長文換行使高度超過舊版固定 32*3+4=100 的 2 倍
        self.assertGreater(w, 440)
        self.assertGreater(h, 200)
        self.assertEqual(w % 2, 0)

    def test_long_latin_word_breaks(self):
        ns = build_ns()
        png = ns["render_table_png"](
            ["A", "B"], [["supercalifragilisticexpialidocious" * 3, "x"]])
        w, h = png_size(png)
        self.assertGreater(h, 128)  # 有換行長高，不是單行切字

    def test_bold_font_and_synthetic_fallback(self):
        for bold in (True, False):
            ns = build_ns(bold=bold)
            png = ns["render_table_png"](["H"], [["**粗體 Bold** 一般"]])
            w, h = png_size(png)
            self.assertGreater(w, 0)
            self.assertGreater(h, 0)
        # 有 Bold 檔時真的載到粗體字型
        ns = build_ns(bold=True)
        _, _, latin_bold, cjk_bold = ns["_load_table_font_set"](36)
        if os.path.exists("/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf"):
            self.assertIsNotNone(latin_bold)
            self.assertIsNotNone(cjk_bold)

    def test_pixel_cap(self):
        ns = build_ns()
        rows = [["很長的內容" * 20] * 8 for _ in range(25)]
        png = ns["render_table_png"]([f"C{i}" for i in range(8)], rows)
        w, h = png_size(png)
        self.assertLessEqual(w * h, 10_500_000)


if __name__ == "__main__":
    unittest.main()
