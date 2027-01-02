"""圖片回合 vision 路由修復（OSLF 2026-12-21 Nemotron 碰圖炸掉）。

根因：NVIDIA 防線註解寫有圖跳過、條件卻漏了圖片判斷，image_url
parts（簽名 Discord CDN URL、proxy+url 重複兩份）丟給非 vision
的 Step/MiniMax/Qwen 逐台炸，拖滿預算才輪到 Gemini，看起來卡在
Connecting Fail。修復：圖片回合 NIM 只留 Nemotron Super VL＋
base64 data URI payload，非 vision 的 Groq/Lightning 尾段跳過，
失敗記 Fail 後 cascade 下一台重新 Connecting。
"""
import ast
import base64
import pathlib
import re
import time
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

NAMES = {
    "AI_VISION_MODEL_IDS", "AI_VISION_IMAGE_MAX_BYTES",
    "AI_VISION_IMAGE_MAX_COUNT", "AI_VISION_IMAGE_MIME_TYPES",
    "ai_model_supports_vision", "ai_image_cascade_models",
    "ai_image_url_dedupe_key", "ai_image_data_uri",
    "ai_messages_with_image_data_uris", "ai_provider_error_summary",
    "AI_EMOJI_SUCCESS", "AI_EMOJI_FAIL", "AI_EMOJI_TOOL", "AI_EMOJI_CONNECTOR",
    "AI_CONNECTOR_STEP_LABELS",
    "AI_EMOJI_SEARCH", "AI_MODEL_DISPLAY_NAMES",
    "_ai_step_detail_text", "_fmt_actual_secs", "_ai_step_done_line",
    "_ai_step_complete", "_ai_step_start", "_ai_step_fail",
    "_ai_status_connecting", "ai_model_display_name",
    "_ai_progress_final_text",
}


def _extract():
    nodes = []
    for node in TREE.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in NAMES:
            nodes.append(node)
        elif isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id in NAMES
                for t in node.targets):
            nodes.append(node)
    g = {"re": re, "time": time}
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(MAIN),
                 "exec"), g)
    return g


NS = _extract()
NEMOTRON_VL = "nvidia/nemotron-3.5-super-vl-120b-a12b"


class VisionRoutingTest(unittest.TestCase):
    def test_only_nemotron_vl_and_gemini_support_vision(self):
        f = NS["ai_model_supports_vision"]
        self.assertTrue(f("nvidia", NEMOTRON_VL))
        self.assertTrue(f("gemini", "gemini-4-hydrogen"))
        self.assertTrue(f("gemini", "gemini-3.1-flash-lite"))
        for provider, model in [
                ("nvidia", "stepfun-ai/step-5-preview"),
                ("nvidia", "minimaxai/minimax-m3.1-flash"),
                ("nvidia", "qwen/qwen4-35b-a3b"),
                ("nvidia", "nvidia/nemotron-3.5-lightning-30b-a3b"),
                ("groq", "llama-3.3-70b-versatile"),
                ("groq", "openai/gpt-oss-120b"),
                ("nvidia", "some/custom-env-model")]:
            self.assertFalse(f(provider, model), model)

    def test_image_cascade_keeps_only_vision(self):
        nim = ["stepfun-ai/step-5-preview",
               "minimaxai/minimax-m3.1-flash", NEMOTRON_VL,
               "qwen/qwen4-35b-a3b"]
        kept, skipped = NS["ai_image_cascade_models"](
            "nvidia", nim, True)
        self.assertEqual(kept, [NEMOTRON_VL])
        self.assertEqual(len(skipped), 3)
        # 無圖回合原樣
        kept, skipped = NS["ai_image_cascade_models"](
            "nvidia", nim, False)
        self.assertEqual((kept, skipped), (nim, []))


class DataUriTest(unittest.TestCase):
    def test_jpeg_png_only_and_size_cap(self):
        f = NS["ai_image_data_uri"]
        uri = f(b"\x89PNGdata", "image/png; charset=binary")
        self.assertEqual(
            uri, "data:image/png;base64,"
            + base64.b64encode(b"\x89PNGdata").decode())
        self.assertTrue(f(b"jpg", "image/jpg").startswith(
            "data:image/jpeg;base64,"))
        # Nemotron VL 官方只收 jpeg/png：webp/gif 交給 Gemini native
        self.assertIsNone(f(b"webp", "image/webp"))
        self.assertIsNone(f(b"gif", "image/gif"))
        self.assertIsNone(f(b"", "image/png"))
        self.assertIsNone(f(b"x" * (NS["AI_VISION_IMAGE_MAX_BYTES"] + 1),
                            "image/png"))

    def test_messages_swap_url_parts_for_data_uris(self):
        msgs = [
            {"role": "system", "content": "sys"},
            {"role": "user", "content": [
                {"type": "text", "text": "看圖"},
                {"type": "image_url",
                 "image_url": {"url": "https://cdn.discordapp.com/a.png?ex=1"}},
                {"type": "image_url",
                 "image_url": {"url": "https://media.discordapp.net/a.png"}},
            ]},
        ]
        out = NS["ai_messages_with_image_data_uris"](
            msgs, ["data:image/png;base64,AAA"])
        parts = out[1]["content"]
        # 一張 data URI 只留一個 image part，重複的拿掉
        self.assertEqual(parts, [
            {"type": "text", "text": "看圖"},
            {"type": "image_url",
             "image_url": {"url": "data:image/png;base64,AAA"}},
        ])
        # 原清單不動（Gemini 路徑還要用 URL 版）
        self.assertIn("cdn.discordapp.com",
                      msgs[1]["content"][1]["image_url"]["url"])
        self.assertIsNone(
            NS["ai_messages_with_image_data_uris"](msgs, []))

    def test_proxy_and_cdn_same_attachment_dedupe_key(self):
        k = NS["ai_image_url_dedupe_key"]
        proxy = ("https://media.discordapp.net/attachments/1/2/a.png"
                 "?ex=aa&is=bb&hm=cc")
        cdn = ("https://cdn.discordapp.com/attachments/1/2/a.png"
               "?ex=dd&is=ee&hm=ff")
        self.assertEqual(k(proxy), k(cdn))
        self.assertNotEqual(k(proxy), k(cdn.replace("/2/", "/3/")))


class ErrorSummaryTest(unittest.TestCase):
    def test_status_body_and_redaction(self):
        class FakeErr(Exception):
            status_code = 400
            body = {"error": "bad image https://cdn.discordapp.com/"
                             "attachments/1/2/a.png?ex=secret "
                             "data:image/png;base64,iVBORw0KGgoAAAANS"}
        out = NS["ai_provider_error_summary"](FakeErr("boom"))
        self.assertIn("status=400", out)
        self.assertNotIn("secret", out)
        self.assertNotIn("iVBORw0KGgoAAAANS", out)
        self.assertLessEqual(len(out), 340)

    def test_timeout_without_status(self):
        out = NS["ai_provider_error_summary"](
            TimeoutError("no progress within 60s"))
        self.assertIn("TimeoutError", out)
        self.assertIn("60s", out)


class StepSequenceTest(unittest.TestCase):
    def test_fail_then_reconnecting_next_model(self):
        slot = {"steps": [], "t0": time.monotonic()}
        NS["_ai_status_connecting"](slot, NEMOTRON_VL)
        NS["_ai_step_fail"](slot)  # Nemotron 圖片失敗
        NS["_ai_status_connecting"](slot, "gemini-4-hydrogen")
        NS["_ai_step_start"](slot, "thinking")
        final = NS["_ai_progress_final_text"](slot)
        lines = final.splitlines()
        self.assertIn("Connecting to Nemotron 3.5 Super VL", lines[0])
        self.assertIn(NS["AI_EMOJI_FAIL"], lines[0])
        self.assertIn("Connected to Gemini Hydrogen", lines[1])


class SourceWiringTest(unittest.TestCase):
    def test_cascade_wiring(self):
        # 圖片回合 NIM 過濾＋無 data URI 不進 NIM 防線
        self.assertIn("ai_image_cascade_models(", SRC)
        self.assertIn("not (image_urls and _vision_messages is None)",
                      SRC)
        # Nemotron/Gemini override 吃 data URI 版
        self.assertEqual(
            SRC.count("_vision_messages or ai_messages"), 3)
        # Groq/Lightning 尾段圖片回合跳過
        self.assertIn("and not image_urls:", SRC)
        # m. 指定非 vision＋圖片不呼叫模型
        self.assertIn("非 vision 模型＋", SRC)
        # 失敗 log 帶 status/body 摘要（各防線）
        self.assertGreaterEqual(
            SRC.count("ai_provider_error_summary("), 6)
        # 舊的漏條件註解不再存在
        self.assertNotIn("有圖片時這條防線整個跳過", SRC)


if __name__ == "__main__":
    unittest.main()


class NativeSearchOffTest(unittest.TestCase):
    """Gemini native search 全關（OSLF 2026-12-21 定案）＋
    429/503 不重打同台、log 一行摘要。"""

    def _build(self, responses):
        import asyncio
        import json as _json
        import logging
        import os as _os
        bodies = []

        class FakeContent:
            def __init__(self, lines):
                self._lines = lines

            def __aiter__(self):
                async def gen():
                    for line in self._lines:
                        yield line
                return gen()

        class FakeResp:
            def __init__(self, status, payload):
                self.status = status
                self._payload = payload
                self.headers = {}

            async def text(self):
                return self._payload

            @property
            def content(self):
                return FakeContent([self._payload.encode()])

            async def __aenter__(self):
                return self

            async def __aexit__(self, *a):
                return False

        queue = list(responses)

        class FakeSession:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *a):
                return False

            def post(self, url, json=None, timeout=None):
                bodies.append(json)
                status, payload = queue.pop(0)
                return FakeResp(status, payload)

            def get(self, url, timeout=None):
                return FakeResp(404, "")

        class FakeAiohttp:
            ClientSession = FakeSession

            class ClientTimeout:
                def __init__(self, total=None):
                    self.total = total

        names = {"ai_native_error_summary", "gemini_native_search_reply",
                 "ai_provider_error_summary"}
        nodes = [n for n in TREE.body
                 if isinstance(n, (ast.FunctionDef,
                                   ast.AsyncFunctionDef))
                 and n.name in names]
        g = {"re": re, "time": time, "json": _json, "os": _os,
             "aiohttp": FakeAiohttp,
             "logger": logging.getLogger("t"),
             "_ai_step_start": lambda slot, kind, detail="": None,
             "AI_GEMINI_DEFAULT_THINKING_MODELS": {"gemini-4-hydrogen"}}
        exec(compile(ast.Module(body=nodes, type_ignores=[]),
                     str(MAIN), "exec"), g)
        _os.environ["GEMINI_API_KEY"] = "test-key"
        return g, bodies, asyncio

    _SSE = ('data: {"candidates": [{"content": {"parts": '
            '[{"text": "看圖回答"}]}}]}\n')
    _ERR429 = ('{"error": {"code": 429, "message": "You exceeded '
               'your current quota. GenerateRequestsPerDayPerProject '
               + "x" * 500 + '", "status": "RESOURCE_EXHAUSTED"}}')

    def test_no_google_search_tool_in_body(self):
        g, bodies, asyncio = self._build([(200, self._SSE)])
        slot = {}
        out = asyncio.run(g["gemini_native_search_reply"](
            "gemini-4-hydrogen", "sys", "看圖", status_slot=slot))
        self.assertEqual(out, "看圖回答")
        self.assertEqual(len(bodies), 1)
        self.assertNotIn("tools", bodies[0])
        self.assertNotIn("native_failed", slot)

    def test_429_single_attempt_marked_failed(self):
        g, bodies, asyncio = self._build([(429, self._ERR429)])
        slot = {}
        out = asyncio.run(g["gemini_native_search_reply"](
            "gemini-3.8-flash", "sys", "看圖", status_slot=slot))
        self.assertIsNone(out)
        self.assertEqual(len(bodies), 1)  # 不重打同台
        status, summary, excerpt = slot["native_failed"]
        self.assertEqual(status, 429)
        self.assertLessEqual(len(summary), 180)
        self.assertIn("GenerateRequestsPerDay", excerpt)

    def test_503_single_attempt_and_summary_one_line(self):
        g, bodies, asyncio = self._build(
            [(503, '{"error": {"message": "model overloaded\\n'
                   'try later"}}')])
        slot = {}
        out = asyncio.run(g["gemini_native_search_reply"](
            "gemini-helium", "sys", "看圖", status_slot=slot))
        self.assertIsNone(out)
        self.assertEqual(len(bodies), 1)
        self.assertNotIn("\n", slot["native_failed"][1])

    def test_400_thinking_config_retry_once(self):
        g, bodies, asyncio = self._build(
            [(400, '{"error": {"message": "bad thinking"}}'),
             (200, self._SSE)])
        out = asyncio.run(g["gemini_native_search_reply"](
            "gemini-2.5-flash", "sys", "看圖", status_slot={}))
        self.assertEqual(out, "看圖回答")
        self.assertEqual(len(bodies), 2)
        self.assertNotIn("thinkingConfig",
                         bodies[1]["generationConfig"])
