/**
 * 生圖佇列橋 site API（/api/image-queue，D1）測試。
 * Fake D1 backed by in-memory SQLite (node:sqlite)。
 * Run: node tests/test_image_queue.mjs
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import * as imageQueue from "../site/functions/api/image-queue.js";
import { csrfOriginError } from "../site/functions/_middleware.js";

const sqlite = new DatabaseSync(":memory:");
const fakeDb = {
  prepare(sql) {
    let args = [];
    const stmt = {
      bind(...a) { args = a; return stmt; },
      async run() {
        const info = sqlite.prepare(sql).run(...args);
        return { meta: { changes: Number(info.changes) } };
      },
      async first() {
        return sqlite.prepare(sql).get(...args) ?? null;
      },
      async all() {
        return { results: sqlite.prepare(sql).all(...args) };
      },
    };
    return stmt;
  },
};
const env = { DB: fakeDb, HEARTBEAT_SECRET: "s3cret" };
const H = { authorization: "Bearer s3cret" };

async function post(body, headers = H, e = env) {
  const res = await imageQueue.onRequestPost({
    request: new Request("https://67.bot.cd/api/image-queue", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    env: e,
  });
  return { status: res.status, data: await res.json() };
}
async function get(qs, headers = H, e = env) {
  const res = await imageQueue.onRequestGet({
    request: new Request(`https://67.bot.cd/api/image-queue${qs}`, {
      headers,
    }),
    env: e,
  });
  return { status: res.status, data: await res.json() };
}

// auth + D1 未綁定
assert.equal((await get("?id=abcd1234", {})).status, 401);
assert.equal((await get("?action=pending", {})).status, 401);
assert.equal(
  (await get("?id=abcd1234", H, { HEARTBEAT_SECRET: "s3cret" })).status,
  503);

// pending-count 免 auth、只回數量（不洩 prompt/id），D1 未綁仍 503
let pc = await get("?action=pending-count", {});
assert.equal(pc.status, 200);
assert.deepEqual(pc.data, { ok: true, pending: 0 });
assert.equal(
  (await get("?action=pending-count", {}, { HEARTBEAT_SECRET: "s3cret" }))
    .status,
  503);

// create → pending → claim（原子，第二次搶輸）→ complete → GET
let r = await post({ action: "create", id: "req00001", prompt: "a cat",
                     guild_id: 2, user_id: 1 });
assert.equal(r.status, 200);
assert.equal(r.data.status, "pending");
r = await get("?action=pending");
assert.equal(r.data.items.length, 1);
assert.equal(r.data.items[0].prompt, "a cat");
assert.deepEqual(
  (await get("?action=pending-count", {})).data,
  { ok: true, pending: 1 });
r = await post({ action: "claim", id: "req00001" });
assert.equal(r.data.claimed, true);
// claimed 不算 pending
assert.deepEqual(
  (await get("?action=pending-count", {})).data,
  { ok: true, pending: 0 });
r = await post({ action: "claim", id: "req00001" });
assert.equal(r.data.claimed, false);
r = await post({ action: "complete", id: "req00001",
                 result_url: "http://insecure/x.png" });
assert.equal(r.status, 400);
r = await post({ action: "complete", id: "req00001",
                 result_url: "https://cdn.example/x.png" });
assert.equal(r.data.ok, true);
r = await get("?id=req00001");
assert.equal(r.data.status, "done");
assert.equal(r.data.result_url, "https://cdn.example/x.png");
// 終態不被覆寫
r = await post({ action: "fail", id: "req00001", error: "late" });
assert.equal(r.data.ok, false);
assert.equal((await get("?id=req00001")).data.status, "done");

// fail / expire / not_found / bad input
await post({ action: "create", id: "req00002", prompt: "a dog" });
await post({ action: "fail", id: "req00002", error: "policy" });
r = await get("?id=req00002");
assert.equal(r.data.status, "failed");
assert.equal(r.data.error, "policy");
await post({ action: "create", id: "req00003", prompt: "a bird" });
await post({ action: "expire", id: "req00003" });
assert.equal((await get("?id=req00003")).data.status, "expired");
assert.equal((await get("?id=nope0000")).status, 404);
assert.equal((await post({ action: "create", id: "bad id!",
                           prompt: "x" })).status, 400);
assert.equal((await post({ action: "create", id: "req00004",
                           prompt: "" })).status, 400);
assert.equal((await post({ action: "nope", id: "req00004" })).status, 400);

// 佇列上限 3 → 429
for (const id of ["busy0001", "busy0002", "busy0003"]) {
  assert.equal(
    (await post({ action: "create", id, prompt: "x" })).status, 200);
}
assert.equal(
  (await post({ action: "create", id: "busy0004", prompt: "x" })).status,
  429);

// CSRF 豁免（Bearer secret、bot/Muse 無 Origin）
assert.equal(csrfOriginError(new Request(
  "https://67.bot.cd/api/image-queue", { method: "POST" })), null);

console.log("test_image_queue: all passed");
