/**
 * Low-risk security hardening regressions (2026-12-22):
 * 1. malformed cookie %-encoding must not throw (was 500 everywhere)
 * 2. JSON null / array / scalar POST bodies -> bad_json 400 (was 500)
 * 3. economy amounts clamped to ECONOMY_AMOUNT_MAX
 * 5. me.js: timing-safe state, no upstream error echo, no-store,
 *    logout POST-only + same-origin (CSRF)
 * Run: node tests/test_sec_low.mjs
 */
import { getCookie, sealSession } from "../site/functions/_lib/session.js";
import { onRequestPost as heartbeatPost } from "../site/functions/api/heartbeat.js";
import { onRequestPost as healthPost } from "../site/functions/api/health.js";
import { onRequestPost as autoReplyPost } from "../site/functions/api/auto-reply.js";
import {
  ECONOMY_AMOUNT_MAX,
  validateWorkJobs,
  parseWorkJobsLenient,
} from "../site/functions/api/economy.js";
import {
  onRequestGet as meGet,
  onRequestPost as mePost,
} from "../site/functions/api/me.js";
import { onRequestPost as authLogoutPost } from "../site/functions/api/auth-logout.js";

const SECRET = "test-secret-0123456789abcdef0123456789abcdef";
let failures = 0;
function check(name, cond) {
  console.log((cond ? "  ok  " : "  FAIL") + " - " + name);
  if (!cond) failures++;
}

function post(url, body, headers = {}) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function main() {
  console.log("test_sec_low.mjs");

  // 1. malformed cookie
  const badCookieReq = new Request("https://67.example/api/me", {
    headers: { Cookie: "session=%E0%A4%A; oauth_state=%; other=a%20b" },
  });
  let threw = false;
  let val = null;
  try {
    val = getCookie(badCookieReq, "session");
    getCookie(badCookieReq, "oauth_state");
  } catch {
    threw = true;
  }
  check("畸形 cookie 不 throw", !threw);
  check("畸形 cookie 回 raw 值（交由驗證拒絕）", val === "%E0%A4%A");
  check("正常 cookie 仍 decode", getCookie(badCookieReq, "other") === "a b");

  // 2. JSON null / non-object bodies
  const hbEnv = { STATUS_KV: { get: async () => null, put: async () => {}, delete: async () => {} }, HEARTBEAT_SECRET: "hb-secret" };
  for (const bad of ["null", "[]", '"x"', "123", "true"]) {
    const r1 = await heartbeatPost({ request: post("https://67.example/api/heartbeat", bad), env: hbEnv });
    check(`heartbeat body=${bad} -> 400`, r1.status === 400);
    const r2 = await healthPost({ request: post("https://67.example/api/health", bad), env: hbEnv });
    check(`health body=${bad} -> 400`, r2.status === 400);
  }
  // auto-reply sits behind session auth; with a valid session, null body -> 400
  const session = await sealSession(SECRET, { id: "u1", access_token: "tok" });
  const r3 = await autoReplyPost({
    request: post("https://67.example/api/auto-reply", "null", { Cookie: `session=${session}` }),
    env: { SESSION_SECRET: SECRET },
  });
  check("auto-reply body=null（已登入）-> 400 bad_json", r3.status === 400);

  // 3. economy clamp
  const huge = validateWorkJobs([
    { id: "delivery", success_prob: 90, pay_min: 10 ** 15, pay_max: 10 ** 16 },
  ]);
  check("work pay clamp 至上限", huge.ok && huge.value[0].pay_min === ECONOMY_AMOUNT_MAX && huge.value[0].pay_max === ECONOMY_AMOUNT_MAX);
  const normal = validateWorkJobs([
    { id: "delivery", success_prob: 90, pay_min: 50, pay_max: 500 },
  ]);
  check("正常 pay 不受影響", normal.ok && normal.value[0].pay_max === 500);
  const lenient = parseWorkJobsLenient([
    { id: "coding", success_prob: 90, pay_min: 0, pay_max: 999999999999 },
  ]);
  const coding = lenient.find((j) => j.id === "coding");
  check("stored 舊值讀取時 clamp", coding.pay_max === ECONOMY_AMOUNT_MAX);

  // 5. me.js logout CSRF + no-store
  const meEnv = { SESSION_SECRET: SECRET };
  const getLogout = await meGet({
    request: new Request("https://67.example/api/me?go=logout"),
    env: meEnv,
  });
  check("GET logout -> 405", getLogout.status === 405);
  check("GET logout 不清 session cookie", !getLogout.headers.get("set-cookie"));
  check("GET logout no-store", getLogout.headers.get("cache-control") === "no-store");

  const crossPost = await mePost({
    request: post("https://67.example/api/me?go=logout", "", { Origin: "https://evil.example" }),
    env: meEnv,
  });
  check("跨站 POST logout -> 403", crossPost.status === 403);
  check("跨站 POST logout 不清 cookie", !crossPost.headers.get("set-cookie"));

  const samePost = await mePost({
    request: post("https://67.example/api/me?go=logout", "", { Origin: "https://67.example" }),
    env: meEnv,
  });
  check("同站 POST logout -> 302 /", samePost.status === 302 && samePost.headers.get("location") === "https://67.example/");
  check("同站 POST logout 清 cookie", (samePost.headers.get("set-cookie") || "").includes("session="));
  check("POST logout no-store", samePost.headers.get("cache-control") === "no-store");

  const authCross = await authLogoutPost({
    request: post("https://67.example/api/auth-logout", "", { Origin: "https://evil.example" }),
    env: {},
  });
  check("auth-logout 跨站 POST -> 403", authCross.status === 403);

  // me.js status JSON no-store (+ malformed session cookie -> loggedIn:false, not 500)
  const status = await meGet({
    request: new Request("https://67.example/api/me", { headers: { Cookie: "session=%E0%A4%A" } }),
    env: meEnv,
  });
  const statusJson = await status.json();
  check("畸形 session cookie -> loggedIn:false", status.status === 200 && statusJson.loggedIn === false);
  check("me JSON no-store", status.headers.get("cache-control") === "no-store");

  // me.js OAuth: wrong state -> 400; token-exchange failure does not echo upstream body
  const badState = await meGet({
    request: new Request("https://67.example/api/me?code=abc&state=deadbeef", {
      headers: { Cookie: "oauth_state=cafebabe" },
    }),
    env: { SESSION_SECRET: SECRET, DISCORD_CLIENT_ID: "cid", DISCORD_CLIENT_SECRET: "csecret" },
  });
  check("state 不符 -> 400", badState.status === 400);

  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: "invalid_grant", secret_detail: "UPSTREAM-LEAK" }), { status: 400 });
  try {
    const tokenFail = await meGet({
      request: new Request("https://67.example/api/me?code=abc&state=cafebabe", {
        headers: { Cookie: "oauth_state=cafebabe" },
      }),
      env: { SESSION_SECRET: SECRET, DISCORD_CLIENT_ID: "cid", DISCORD_CLIENT_SECRET: "csecret" },
    });
    const text = await tokenFail.text();
    check("token exchange 失敗 -> 400 通用訊息", tokenFail.status === 400 && text === "Token exchange failed");
    check("token exchange 不外洩上游 body", !text.includes("UPSTREAM-LEAK"));
    check("token exchange 錯誤 no-store", tokenFail.headers.get("cache-control") === "no-store");
  } finally {
    globalThis.fetch = realFetch;
  }

  console.log(failures ? `\n${failures} FAILURES` : "\nall ok");
  process.exit(failures ? 1 : 0);
}

main();
