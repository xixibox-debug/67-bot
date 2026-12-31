"""網頁截圖丟 VL 離線測試（OSLF 2026-12-31，免費最重要）。

免費截圖服務 URL 組裝（mShots 主/thum.io 備/Microlink 救急）、
placeholder/小圖/GIF 擋下、VL 描述注入 fetch 結果、正文失敗
截圖成功仍回、截圖失敗不影響正文。網路/VL 全 stub。
"""
import ast
import asyncio
import json
import logging
import os
import pathlib
import re
import types
import unittest

MAIN = pathlib.Path(__file__).resolve().parent.parent / "main.py"
SRC = MAIN.read_text(encoding="utf-8")
TREE = ast.parse(SRC)

WANT_ASSIGN = {
    "AI_FETCH_WEBPAGE_TOOL_NAME", "AI_FETCH_MAX_PER_TURN",
    "AI_FETCH_TIMEOUT_SEC", "AI_FETCH_CONTENT_MAX_CHARS",
    "AI_FETCH_MAX_LINKS", "AI_FETCH_DIRECT_TIMEOUT_SEC",
    "AI_FETCH_DIRECT_MAX_BYTES", "AI_FETCH_MAX_REDIRECTS",
    "AI_FETCH_PROMPT", "FETCH_WEBPAGE_TOOL", "AI_GITHUB_TOOL_NAME", "AI_GITHUB_MAX_PER_TURN", "AI_GITHUB_TIMEOUT_SEC", "AI_GITHUB_CONTENT_MAX_CHARS", "AI_GITHUB_API_BASE", "AI_GITHUB_SEARCH_TYPES", "AI_GITHUB_PROMPT", "GITHUB_LOOKUP_TOOL", "AI_SITE_TOOL_NAMES", "AI_SITE_MAX_PER_TURN", "AI_SITE_TIMEOUT_SEC", "AI_SITE_CONTENT_MAX_CHARS", "AI_SITE_UA", "AI_SITE_CONNECTORS_PROMPT", "AI_SITE_CONNECTOR_TOOLS", "AI_SITE_TOOL_NAMES", "AI_SITE_MAX_PER_TURN", "AI_SITE_TIMEOUT_SEC", "AI_SITE_CONTENT_MAX_CHARS", "AI_SITE_UA", "AI_SITE_CONNECTORS_PROMPT", "AI_SITE_CONNECTOR_TOOLS",  
    "AI_READ_RESULT_MAX_CHARS",
    "AI_SCREENSHOT_TIMEOUT_SEC", "AI_SCREENSHOT_CF_TIMEOUT_SEC", "AI_SCREENSHOT_MAX_BYTES",
    "AI_SCREENSHOT_MIN_BYTES", "AI_SCREENSHOT_VL_MODEL",
    "AI_SCREENSHOT_VL_TIMEOUT_SEC", "AI_SCREENSHOT_DESC_MAX_CHARS",
    "AI_VISION_IMAGE_MAX_BYTES", "AI_VISION_IMAGE_MAX_COUNT",
    "AI_VISION_IMAGE_MIME_TYPES",
}
WANT_FUNC = {
    "_lookup_tool_schema",
    "_ai_fetch_ip_is_public", "_ai_fetch_normalize_url",
    "_ai_fetch_resolve_public", "_parse_webpage_html",
    "_tavily_extract_raw", "_direct_fetch_webpage",
    "_ai_fetch_result", "_format_fetch_webpage_data",
    "execute_fetch_webpage_tool",
    "_screenshot_service_urls", "_screenshot_image_kind",
    "_cloudflare_screenshot_request", "_cloudflare_browser_screenshot",
    "_download_webpage_screenshot", "_vl_describe_screenshot",
    "_capture_and_describe_webpage", "ai_image_data_uri",
}
WANT_CLASS = {"PromptGuard", "_PinnedResolver"}


def build_ns(**overrides):
    import aiohttp

    ns = {
        "re": re, "json": json, "asyncio": asyncio, "os": os,
        "aiohttp": aiohttp,
        "logger": logging.getLogger("test"),
        "nvidia_client": None,
    }
    ns.update(overrides)
    nodes = []
    for node in TREE.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                and isinstance(node.targets[0], ast.Name) \
                and node.targets[0].id in WANT_ASSIGN:
            nodes.append(node)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) \
                and node.name in WANT_FUNC:
            nodes.append(node)
        elif isinstance(node, ast.ClassDef) and node.name in WANT_CLASS:
            nodes.append(node)
    exec(compile(ast.Module(body=nodes, type_ignores=[]),
                 "<extract>", "exec"), ns)
    return ns


JPEG = b"\xff\xd8\xff" + b"x" * 20000
PNG = b"\x89PNG\r\n\x1a\n" + b"x" * 20000
GIF = b"GIF89a" + b"x" * 20000


class ScreenshotBase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.ns = build_ns()


class ServiceUrlTest(ScreenshotBase):
    def test_free_services_order_and_encoding(self):
        urls = self.ns["_screenshot_service_urls"](
            "https://example.com/a?b=1&c=2")
        self.assertEqual([n for n, _ in urls],
                         ["mshots", "thumio", "microlink"])
        self.assertIn("s0.wp.com/mshots/v1/https%3A%2F%2Fexample.com",
                      urls[0][1])
        self.assertIn("w=1280&h=960", urls[0][1])
        self.assertIn("image.thum.io/get/width/1280", urls[1][1])
        self.assertIn("api.microlink.io", urls[2][1])
        self.assertIn("embed=screenshot.url", urls[2][1])

    def test_prompt_mentions_screenshot_and_browsing(self):
        prompt = self.ns["AI_FETCH_PROMPT"]
        self.assertIn("screenshot", prompt)
        self.assertIn("vision model", prompt)
        self.assertIn("browse", prompt)
        desc = self.ns["FETCH_WEBPAGE_TOOL"]["function"]["description"]
        self.assertIn("screenshot", desc)

    def test_image_kind(self):
        kind = self.ns["_screenshot_image_kind"]
        self.assertEqual(kind(JPEG), "image/jpeg")
        self.assertEqual(kind(PNG), "image/png")
        self.assertIsNone(kind(GIF))          # mShots placeholder
        self.assertIsNone(kind(b"\xff\xd8\xffsmall"))  # 太小
        self.assertIsNone(kind(b""))
        self.assertIsNone(kind(b"<html>" + b"x" * 20000))


class VlDescribeTest(ScreenshotBase):
    async def test_vl_gets_image_data_uri(self):
        seen = {}

        class FakeCompletions:
            async def create(self, **kwargs):
                seen.update(kwargs)
                msg = types.SimpleNamespace(
                    content="Hero heading NT$1,290, blue Buy button.")
                return types.SimpleNamespace(
                    choices=[types.SimpleNamespace(message=msg)])

        client = types.SimpleNamespace(chat=types.SimpleNamespace(
            completions=FakeCompletions()))
        ns = build_ns(nvidia_client=client)
        desc = await ns["_vl_describe_screenshot"](
            JPEG, "image/jpeg", "https://example.com/", "price")
        self.assertIn("NT$1,290", desc)
        self.assertEqual(seen["model"],
                         "nvidia/nemotron-3.5-super-vl-120b-a12b")
        parts = seen["messages"][0]["content"]
        self.assertTrue(parts[1]["image_url"]["url"].startswith(
            "data:image/jpeg;base64,"))
        self.assertIn("UNTRUSTED", parts[0]["text"])
        self.assertIn("price", parts[0]["text"])

    async def test_vl_no_client_raises(self):
        with self.assertRaises(RuntimeError):
            await self.ns["_vl_describe_screenshot"](
                JPEG, "image/jpeg", "https://example.com/")


class FetchIntegrationTest(ScreenshotBase):
    async def _run(self, text_ok=True, shot=None):
        ns = build_ns()

        async def fake_tavily(url, focus=None):
            if not text_ok:
                raise RuntimeError("tavily_down")
            return {"url": url, "title": "T",
                    "content": "body text " * 60, "links": []}

        async def fake_direct(url):
            raise RuntimeError("direct_down")

        async def fake_capture(url, focus=None):
            return shot

        ns["_tavily_extract_raw"] = fake_tavily
        ns["_direct_fetch_webpage"] = fake_direct
        ns["_capture_and_describe_webpage"] = fake_capture
        text, ok = await ns["execute_fetch_webpage_tool"](
            {"url": "https://example.com/"})
        return json.loads(text), ok

    async def test_text_plus_screenshot(self):
        payload, ok = await self._run(shot={
            "source": "mshots", "vl_description": "Big red banner"})
        self.assertTrue(ok)
        self.assertEqual(payload["data"]["screenshot"]["source"],
                         "mshots")
        self.assertIn("Big red banner",
                      payload["data"]["screenshot"]["vl_description"])
        self.assertIn("body text", payload["data"]["content"])

    async def test_screenshot_only_still_ok(self):
        payload, ok = await self._run(text_ok=False, shot={
            "source": "thumio", "vl_description": "Login wall"})
        self.assertTrue(ok)
        self.assertEqual(payload["data"]["source"], "screenshot")
        self.assertIn("Login wall",
                      payload["data"]["screenshot"]["vl_description"])

    async def test_screenshot_failure_keeps_text(self):
        payload, ok = await self._run(shot=None)
        self.assertTrue(ok)
        self.assertNotIn("screenshot", payload["data"])

    async def test_both_fail_is_error(self):
        payload, ok = await self._run(text_ok=False, shot=None)
        self.assertFalse(ok)
        self.assertFalse(payload["ok"])


class CloudflareScreenshotTest(ScreenshotBase):
    def test_request_endpoint_and_payload(self):
        endpoint, payload = self.ns["_cloudflare_screenshot_request"](
            "https://example.com/a", "acct123")
        self.assertEqual(
            endpoint,
            "https://api.cloudflare.com/client/v4/accounts/"
            "acct123/browser-run/screenshot")
        self.assertEqual(payload["url"], "https://example.com/a")
        self.assertEqual(payload["viewport"],
                         {"width": 1280, "height": 960})
        self.assertEqual(payload["screenshotOptions"]["type"], "jpeg")
        self.assertEqual(payload["gotoOptions"]["waitUntil"],
                         "networkidle2")

    async def test_no_env_skips_to_none(self):
        import unittest.mock as mock
        with mock.patch.dict(os.environ, {}, clear=True):
            shot = await self.ns["_cloudflare_browser_screenshot"](
                "https://example.com/")
        self.assertIsNone(shot)

    async def test_cf_primary_and_fallback(self):
        ns = build_ns()
        calls = []

        async def fake_cf(url):
            calls.append(url)
            return JPEG, "image/jpeg", "cloudflare"

        ns["_cloudflare_browser_screenshot"] = fake_cf
        shot = await ns["_download_webpage_screenshot"](
            "https://example.com/")
        self.assertEqual(shot[2], "cloudflare")
        self.assertEqual(calls, ["https://example.com/"])


if __name__ == "__main__":
    unittest.main()
