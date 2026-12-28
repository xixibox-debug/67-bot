"""generate_image 生圖佇列橋（OSLF 2026-12-24，D1 版）測試。

bot 經 site /api/image-queue（Bearer 同 dashboard sync 憑證）
寫 D1 佇列，Muse 端輪詢生成回寫，bot 輪詢取回附檔。
協定：docs/image-queue-bridge.md
"""
import ast
import base64
import asyncio
import json
import logging
import os
import pathlib
import re
import secrets
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = (ROOT / "main.py").read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT = {
    "AI_GENERATE_IMAGE_TOOL_NAME", "AI_IMAGE_QUEUE_URL_DEFAULT",
    "AI_IMAGE_PROMPT_MAX_CHARS", "AI_IMAGE_MAX_PER_TURN",
    "AI_IMAGE_COOLDOWN_SEC", "AI_IMAGE_POLL_INTERVAL_SEC",
    "AI_IMAGE_POLL_TIMEOUT_SEC", "AI_IMAGE_DOWNLOAD_MAX_BYTES",
    "AI_IMAGE_FLUX_URL", "AI_IMAGE_FLUX_WIDTH", "AI_IMAGE_FLUX_HEIGHT",
    "AI_IMAGE_FLUX_TIMEOUT_SEC", "_ai_image_flux",
    "AI_IMAGE_FLUX_MIN_BYTES", "AI_IMAGE_FLUX_STEPS",
    "_ai_image_flux_valid",
    "_ai_image_webp_to_jpeg",
    "AI_IMAGE_SDXL_URL", "AI_IMAGE_SD3_URL", "AI_IMAGE_SDXL_TURBO_URL",
    "AI_GENERATE_IMAGE_PROMPT", "GENERATE_IMAGE_TOOL",
    "_ai_image_last_at", "_ai_image_semaphore",
    "_ai_image_result", "_ai_image_queue_config",
    "_ai_image_filename", "execute_generate_image_tool",
}


def build_ns(api=None, keep_flux=False):
    ns = {"re": re, "time": time, "asyncio": asyncio, "os": os, "base64": base64, "aiohttp": None,
          "json": json, "secrets": secrets,
          "logger": logging.getLogger("t")}
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and any(
                isinstance(t, ast.Name) and t.id in WANT
                for t in node.targets):
            nodes.append(node)
        elif isinstance(node, ast.AnnAssign) and isinstance(
                node.target, ast.Name) and node.target.id in WANT:
            nodes.append(node)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in WANT:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]),
                 "main.py", "exec"), ns)
    if not keep_flux:
        async def _no_flux(prompt, **kw):
            return None
        ns["_ai_image_flux"] = _no_flux
    if api is not None:
        ns["_ai_image_queue_api"] = api
    ns["AI_IMAGE_POLL_INTERVAL_SEC"] = 0.01
    return ns


class Obj:
    def __init__(self, id):
        self.id = id


class TestGenerateImage(unittest.TestCase):
    def setUp(self):
        os.environ["HEARTBEAT_SECRET"] = "test-secret"
        os.environ.pop("DASHBOARD_SYNC_SECRET", None)
        os.environ.pop("IMAGE_QUEUE_URL", None)

    def run_tool(self, ns, args, invoker=Obj(1), guild=Obj(2)):
        return asyncio.run(
            ns["execute_generate_image_tool"](args, invoker, guild))

    def test_tool_schema_and_prompt(self):
        ns = build_ns()
        tool = ns["GENERATE_IMAGE_TOOL"]["function"]
        self.assertEqual(tool["name"], "generate_image")
        self.assertEqual(tool["parameters"]["required"], ["prompt"])
        self.assertIn("ONLY when the user explicitly asks",
                      ns["AI_GENERATE_IMAGE_PROMPT"])

    def test_config_secret_path(self):
        ns = build_ns()
        url, secret = ns["_ai_image_queue_config"]()
        self.assertEqual(url, "https://67.bot.cd/api/image-queue")
        self.assertEqual(secret, "test-secret")
        os.environ["DASHBOARD_SYNC_SECRET"] = "sync-secret"
        try:
            self.assertEqual(
                ns["_ai_image_queue_config"]()[1], "sync-secret")
        finally:
            os.environ.pop("DASHBOARD_SYNC_SECRET", None)

    def test_filename_whitelist(self):
        ns = build_ns()
        f = ns["_ai_image_filename"]
        self.assertEqual(f("https://x/y.png"), "generated.png")
        self.assertEqual(f("https://x/y.JPEG?a=1"), "generated.jpg")
        self.assertEqual(f("https://x/y.exe"), "generated.png")
        self.assertEqual(f(""), "generated.png")

    def test_webp_to_jpeg(self):
        import io
        from PIL import Image
        ns = build_ns()
        buf = io.BytesIO()
        Image.new("RGB", (8, 8), (255, 0, 0)).save(buf, format="WEBP")
        out = ns["_ai_image_webp_to_jpeg"](buf.getvalue())
        self.assertTrue(out.startswith(b"\xff\xd8\xff"))
        self.assertIsNone(ns["_ai_image_webp_to_jpeg"](b"\xff\xd8\xffx"))
        # RGBA 半透明紅合成白底，像素非灰（2026-12-28 灰圖）
        buf = io.BytesIO()
        Image.new("RGBA", (16, 16), (255, 0, 0, 128)).save(
            buf, format="WEBP")
        out = ns["_ai_image_webp_to_jpeg"](buf.getvalue())
        px = Image.open(io.BytesIO(out)).convert("RGB").getpixel((8, 8))
        self.assertGreater(px[0], 200)
        self.assertLess(px[1], 180)
        self.assertNotEqual(px[0], px[1])

    def test_validation(self):
        ns = build_ns()
        text, payload = self.run_tool(ns, {"prompt": "  "})
        self.assertIn('"ok": false', text)
        self.assertIsNone(payload)
        text, _ = self.run_tool(ns, {"prompt": "x" * 2001})
        self.assertIn("too long", text)

    def test_no_secret_unavailable(self):
        os.environ.pop("HEARTBEAT_SECRET", None)
        ns = build_ns()
        text, payload = self.run_tool(ns, {"prompt": "a cat"})
        self.assertIn("not configured", text)
        self.assertIsNone(payload)

    def test_done_flow(self):
        calls = []

        async def api(method, payload=None, params=None):
            calls.append((method, payload, params))
            if method == "POST":
                return 200, {"ok": True, "status": "pending"}
            return 200, {"ok": True, "status": "done",
                         "result_url": "https://cdn.example/a.webp"}

        ns = build_ns(api)
        text, payload = self.run_tool(ns, {"prompt": "a cat"})
        self.assertIn('"ok": true', text)
        self.assertEqual(payload, {
            "url": "https://cdn.example/a.webp",
            "filename": "generated.webp"})
        create = calls[0][1]
        self.assertEqual(create["action"], "create")
        self.assertEqual(create["prompt"], "a cat")
        self.assertEqual(create["guild_id"], 2)
        self.assertEqual(create["user_id"], 1)

    def test_busy_and_failed_and_cooldown(self):
        async def busy(method, payload=None, params=None):
            return 429, {"error": "queue_busy"}

        ns = build_ns(busy)
        text, _ = self.run_tool(ns, {"prompt": "a cat"})
        self.assertIn("busy", text)

        async def failed(method, payload=None, params=None):
            if method == "POST":
                return 200, {"ok": True}
            return 200, {"ok": True, "status": "failed",
                         "error": "content policy"}

        ns = build_ns(failed)
        text, payload = self.run_tool(ns, {"prompt": "a cat"})
        self.assertIn("content policy", text)
        self.assertIsNone(payload)
        # 成功建佇列後同使用者冷卻內再打 → cooldown 錯誤
        text, _ = self.run_tool(ns, {"prompt": "a dog"})
        self.assertIn("cooldown", text)

    def test_flux_primary_and_fallback(self):
        ns = build_ns()
        self.assertTrue(ns["AI_IMAGE_FLUX_URL"].endswith(
            "black-forest-labs/flux-3-image-klein"))
        w, h = ns["AI_IMAGE_FLUX_WIDTH"], ns["AI_IMAGE_FLUX_HEIGHT"]
        self.assertTrue(512 <= w <= 1568 and w % 16 == 0)
        self.assertTrue(512 <= h <= 1568 and h % 16 == 0)
        self.assertLessEqual(w * h, 1062400)
        self.assertNotIn('"seed"', SRC.split("_ai_image_flux")[1][:2500])
        async def flux_ok(prompt, **kw):
            return b"\xff\xd8\xffjpegdata"
        ns["_ai_image_flux"] = flux_ok
        text, payload = self.run_tool(ns, {"prompt": "a cat"})
        self.assertIn('"ok": true', text)
        self.assertEqual(payload["filename"], "generated.jpg")
        self.assertTrue(payload["data"].startswith(b"\xff\xd8"))


    def test_sd_fallback_chain_order(self):
        # FLUX-3 被 filter → SDXL → SD3 → Turbo → 佇列
        ns = build_ns()
        self.assertTrue(ns["AI_IMAGE_SDXL_URL"].endswith(
            "stabilityai/stable-diffusion-xl"))
        self.assertTrue(ns["AI_IMAGE_SD3_URL"].endswith(
            "stabilityai/stable-diffusion-3-medium"))
        self.assertTrue(ns["AI_IMAGE_SDXL_TURBO_URL"].endswith(
            "stabilityai/sdxl-turbo"))
        calls = []
        async def seq(prompt, url=None, label="flux", state=None):
            calls.append(label)
            return b"\xff\xd8sd3" if label == "sd3" else None
        ns["_ai_image_flux"] = seq
        async def api(method, payload=None, params=None):
            raise AssertionError("queue must not be used")
        ns["_ai_image_queue_api"] = api
        text, payload = self.run_tool(ns, {"prompt": "a cat"})
        self.assertIn('"ok": true', text)
        self.assertEqual(calls, ["flux", "sdxl", "sd3"])
        # 參數格式：SDXL text_prompts、SD3 aspect_ratio、Turbo steps2
        self.assertIn('"text_prompts"', SRC)
        self.assertIn('"aspect_ratio": "1:1"', SRC)
        self.assertIn('"sampler": "K_EULER_ANCESTRAL"', SRC)
        self.assertIn('data.get("image")', SRC)

    def test_flux_black_placeholder_rejected(self):
        # 2026-12-26：CONTENT_FILTERED 黑圖 6428B 被當成功交付
        ns = build_ns(keep_flux=True)
        valid = ns["_ai_image_flux_valid"]
        self.assertFalse(valid(b"\xff\xd8\xff" + b"\x00" * 6425))
        self.assertFalse(valid(b"notanimage" + b"x" * 20000))
        self.assertTrue(valid(b"\xff\xd8\xff" + b"x" * 20000))
        self.assertEqual(ns["AI_IMAGE_FLUX_STEPS"], 16)
        self.assertIn("finishReason", SRC)
        self.assertIn("size={len(raw)}B", SRC)

        import base64 as b64mod
        black = b64mod.b64encode(
            b"\xff\xd8\xff" + b"\x00" * 6425).decode()
        good = b64mod.b64encode(
            b"\xff\xd8\xff" + b"x" * 20000).decode()
        responses = [
            {"artifacts": [{"base64": black,
                            "finishReason": "CONTENT_FILTERED"}]},
            {"artifacts": [{"base64": good,
                            "finishReason": "SUCCESS"}]},
        ]
        sent = []

        class Resp:
            status = 200
            async def __aenter__(self):
                return self
            async def __aexit__(self, *a):
                return False
            async def json(self):
                return responses.pop(0)

        class Session:
            def __init__(self, timeout=None):
                pass
            async def __aenter__(self):
                return self
            async def __aexit__(self, *a):
                return False
            def post(self, url, json=None, headers=None):
                sent.append(json)
                return Resp()

        class FakeAiohttp:
            ClientSession = Session
            @staticmethod
            def ClientTimeout(total=None):
                return total

        ns["aiohttp"] = FakeAiohttp
        os.environ["NVIDIA_API_KEY"] = "test-key"
        try:
            out = asyncio.run(ns["_ai_image_flux"]("a cat"))
            self.assertIsNone(out)  # filtered → fallback
            out = asyncio.run(ns["_ai_image_flux"]("a cat"))
            self.assertTrue(out.startswith(b"\xff\xd8"))
        finally:
            os.environ.pop("NVIDIA_API_KEY", None)
        # 極簡 payload：prompt+steps=16+width/height，無 cfg/guidance/samples/seed
        self.assertEqual(set(sent[0]),
                         {"prompt", "steps", "width", "height"})
        self.assertEqual(sent[0]["steps"], 16)

    def test_flux3_minimal_payload_no_flux2(self):
        # flux.2 已下線移除；flux-3 不送 cfg/guidance
        self.assertNotIn("flux.2-klein-4b", SRC)
        self.assertNotIn("AI_IMAGE_FLUX2", SRC)

    def test_prompt_constraint_and_fallback_retry(self):
        self.assertIn("fallback_prompt", SRC)
        self.assertIn("do NOT invent or add age", SRC)
        self.assertNotIn("detailed visual description", SRC)
        ns = build_ns()
        calls = []
        async def seq(prompt, url=None, label="flux", state=None):
            calls.append(prompt)
            if len(calls) == 1:
                if state is not None:
                    state["filtered"] = True
                return None
            return b"\xff\xd8\xffok"
        ns["_ai_image_flux"] = seq
        text, payload = self.run_tool(ns, {
            "prompt": "long prompt", "fallback_prompt": "a cat"})
        self.assertIn('"ok": true', text)
        self.assertEqual(calls, ["long prompt", "a cat"])

    def test_poll_timeout_is_600(self):
        # 2026-12-26：輪詢空窗+同意卡常逾舊 240s 上限，拉長到 600s
        ns = build_ns()
        self.assertEqual(ns["AI_IMAGE_POLL_TIMEOUT_SEC"], 600.0)
        self.assertIn("several minutes", ns["AI_GENERATE_IMAGE_PROMPT"])

    def test_timeout_expires(self):
        actions = []

        async def pending(method, payload=None, params=None):
            if method == "POST":
                actions.append(payload["action"])
                return 200, {"ok": True}
            return 200, {"ok": True, "status": "pending"}

        ns = build_ns(pending)
        ns["AI_IMAGE_POLL_TIMEOUT_SEC"] = 0.05
        text, payload = self.run_tool(ns, {"prompt": "a cat"})
        self.assertIn("timed out", text)
        self.assertIn("no image was attached", text)
        self.assertIsNone(payload)
        self.assertEqual(actions, ["create", "expire"])

    def test_wiring_in_source(self):
        # 工具提供/allowlist/dispatch/交付/呼叫端全接上
        self.assertIn("offered_tools.append(GENERATE_IMAGE_TOOL)", SRC)
        self.assertIn(
            "allowed_tools.add(AI_GENERATE_IMAGE_TOOL_NAME)", SRC)
        self.assertIn("elif name == AI_GENERATE_IMAGE_TOOL_NAME:", SRC)
        self.assertIn('file_slot["images"] = pending_images', SRC)
        self.assertEqual(
            SRC.count("allow_generate_image_tool=not image_urls,"), 6)
        self.assertIn("allow_generate_image_tool=True,", SRC)
        self.assertEqual(SRC.count("download_ai_image_files("), 3)
        self.assertIn('"generate_image": "Generating image"', SRC)
        # 圖沒附上修復：magic 副檔名、遠端 URL fallback、跨模型保留
        self.assertIn('filename="generated" + _ext', SRC)
        self.assertIn("discord.MediaGalleryItem(media=m)", SRC)
        # 圖在本文區 watermark 上方，且 render 重建（展開/收合）帶著
        _seg = SRC.split("def render_segment")[1]
        self.assertLess(_seg.index("if image_media:"),
                        _seg.index("ui.Container(ui.TextDisplay(wm_text))"))
        self.assertEqual(SRC.count("image_media=_ai_image_gallery_media("), 3)
        self.assertIn('(file_slot or {}).get("images")', SRC)
        # D1 版：bot 端不直連 Turso 佇列
        self.assertNotIn("ai_image_queue_insert", SRC)


if __name__ == "__main__":
    unittest.main()
