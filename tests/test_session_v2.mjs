/**
 * Session v2 (AES-256-GCM) regression tests.
 * Run: node tests/test_session_v2.mjs   (Node ≥ 22.13 for crypto.subtle HKDF)
 */
import { sealSession, openSession, hasValidSecret } from "../site/functions/_lib/session.js";

const SECRET = "test-secret-0123456789abcdef0123456789abcdef"; // 43 chars
const encoder = new TextEncoder();

let failures = 0;
function check(name, cond) {
  console.log((cond ? "  ok  " : "  FAIL") + " - " + name);
  if (!cond) failures++;
}

// ---- helpers ----
const b64url = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// v1（舊版）格式重現：base64url(JSON) + "." + HMAC-SHA256（明文 payload）
async function sealV1(secret, payload) {
  const body = btoa(unescape(encodeURIComponent(JSON.stringify(payload))))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return body + "." + b64url(sig);
}

async function main() {
  console.log("test_session_v2.mjs");

  // 1. hasValidSecret fail-closed
  check("hasValidSecret: 空 secret 拒絕", !hasValidSecret(""));
  check("hasValidSecret: 11 字元拒絕", !hasValidSecret("test-secret"));
  check("hasValidSecret: 31 字元拒絕", !hasValidSecret("a".repeat(31)));
  check("hasValidSecret: 32 字元通過", hasValidSecret("a".repeat(32)));

  // 2. seal → open roundtrip
  const token = await sealSession(SECRET, { id: "u1", access_token: "tok123" });
  check("token 以 v2. 開頭", typeof token === "string" && token.startsWith("v2."));
  const parts = token.split(".");
  check("token 為 v2.iv.ct 三段", parts.length === 3);
  const opened = await openSession(SECRET, token);
  check("roundtrip 還原 payload", !!opened && opened.id === "u1" && opened.access_token === "tok123");
  check("open 後含未來的 exp", !!opened && typeof opened.exp === "number" && opened.exp > Date.now());

  // 3. cookie 中段不可解出明文（加密生效，不再是 base64+HMAC）
  let plaintextLeaked = false;
  try {
    const decoded = decodeURIComponent(escape(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"))));
    if (decoded.includes("access_token") || decoded.includes("tok123")) plaintextLeaked = true;
  } catch { /* 不是合法 UTF-8/base64 → 沒洩漏 */ }
  check("cookie 內容解不出明文 JSON", !plaintextLeaked);

  // 4. 過期拒絕（ttl=0）
  const expired = await sealSession(SECRET, { id: "u1" }, -1000);
  check("過期 session 拒絕", (await openSession(SECRET, expired)) === null);

  // 5. 竄改拒絕（任一 byte 改動 fail-closed）
  const tamperedCt = parts[0] + "." + parts[1] + "." + parts[2].slice(0, -2) + (parts[2].endsWith("AA") ? "BB" : "AA");
  check("竄改 ciphertext 拒絕", (await openSession(SECRET, tamperedCt)) === null);
  const tamperedIv = parts[0] + "." + (parts[1].slice(0, -2) + (parts[1].endsWith("AA") ? "BB" : "AA")) + "." + parts[2];
  check("竄改 iv 拒絕", (await openSession(SECRET, tamperedIv)) === null);

  // 6. v1 舊格式一律拒絕（強制重登，不留明文讀取路徑）
  const v1 = await sealV1(SECRET, { id: "u1", access_token: "tok123", exp: Date.now() + 86400000 });
  check("v1 格式拒絕", (await openSession(SECRET, v1)) === null);

  // 7. 短 secret fail-closed
  let threw = false;
  try {
    await sealSession("test-secret", { id: "u1" });
  } catch { threw = true; }
  check("短 secret sealSession 拋錯", threw);
  check("短 secret openSession 回 null", (await openSession("test-secret", token)) === null);

  // 8. 壞格式
  check("空字串拒絕", (await openSession(SECRET, "")) === null);
  check("無點號拒絕", (await openSession(SECRET, "garbage")) === null);
  check("v3 前綴拒絕", (await openSession(SECRET, "v3.aaaa.bbbb")) === null);

  if (failures) {
    console.log(`\n${failures} failure(s)`);
    process.exit(1);
  }
  console.log("\nall pass");
}

main();
