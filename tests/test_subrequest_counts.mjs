/**
 * Subrequest-count regression tests (Cloudflare free plan: 50/invocation).
 *
 * Root cause fixed here: ensure*Schema helpers ran one fetch per ALTER
 * column on EVERY call (profile ensure = 15 fetches, called 4-5x per
 * POST => 75 worst case, every normal save >50). ensureSchema now does
 * CREATEs+PRAGMA in one pipeline, ALTERs only missing columns in one
 * more, and memoizes per isolate. Also covered: log save per-rule
 * fetches, level-board import staging chunk size / export paging,
 * name-import per-name Discord searches, dashboard-sync per-key KV gets.
 *
 * Harness: fake Turso /v2/pipeline backed by real in-memory SQLite
 * (node:sqlite); every fetch (Turso + Discord + CDN) is counted.
 * Run: node tests/test_subrequest_counts.mjs
 */
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { sealSession } from "../site/functions/_lib/session.js";
import {
  ensureGuildBotProfileSchema,
  clearEnsureSchemaCache,
} from "../site/functions/_lib/turso.js";
import * as profile from "../site/functions/api/profile.js";
import * as log from "../site/functions/api/log.js";
import * as levelBoard from "../site/functions/api/level-board.js";
import { resolveNamesInGuild } from "../site/functions/api/level-names.js";
import * as dashboardSync from "../site/functions/api/dashboard-sync.js";

let db;
let fetchCount = 0;
let memberList = []; // Discord guild members for resolveNamesInGuild
let member = { nick: null, avatar: null, banner: null };

function decodeArg(a) {
  if (!a || a.type === "null") return null;
  if (a.type === "integer" || a.type === "float") return Number(a.value);
  return a.value;
}

function handleStmt(sql, args) {
  const vals = (args || []).map(decodeArg);
  const stmt = db.prepare(sql);
  if (/^\s*(SELECT|WITH|PRAGMA)/i.test(sql)) {
    const rows = stmt.all(...vals);
    const cols = rows.length
      ? Object.keys(rows[0])
      : stmt.columns().map((c) => c.name);
    return {
      type: "ok",
      response: {
        result: {
          cols: cols.map((c) => ({ name: c })),
          rows: rows.map((r) => cols.map((c) => ({ value: r[c] }))),
        },
      },
    };
  }
  const info = stmt.run(...vals);
  return {
    type: "ok",
    response: {
      result: { cols: [], rows: [], lastInsertRowid: Number(info.lastInsertRowid) },
    },
  };
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64"
);

globalThis.fetch = async (url, opts = {}) => {
  fetchCount++;
  const u = String(url);
  if (u.startsWith("https://fake.turso.io")) {
    const body = JSON.parse(opts.body);
    const results = [];
    for (const req of body.requests || []) {
      if (req.type === "close") continue;
      try {
        results.push(handleStmt(req.stmt.sql, req.stmt.args || []));
      } catch (e) {
        results.push({ type: "error", error: { message: String(e.message || e) } });
      }
    }
    return Response.json({ results });
  }
  if (u.startsWith("https://discord.com/api/users/@me/guilds")) {
    return Response.json([{ id: "123", owner: true, permissions: "32" }]);
  }
  if (u === "https://discord.com/api/v10/users/@me") {
    return Response.json({ id: "999", username: "67", discriminator: "0", avatar: "gav", banner: "gbn" });
  }
  if (u === "https://discord.com/api/v10/oauth2/applications/@me") {
    return Response.json({ description: "global bio" });
  }
  if (/\/guilds\/123\/members\/999$/.test(u)) {
    return Response.json(member);
  }
  if (/\/guilds\/123\/members\?limit=1000/.test(u)) {
    return Response.json(memberList);
  }
  if (/\/guilds\/123\/channels$/.test(u)) {
    return Response.json([{ id: "111111", type: 0 }]);
  }
  if ((opts.method || "GET") === "PATCH" && /\/guilds\/123\/members\/@me$/.test(u)) {
    const patch = JSON.parse(opts.body || "{}");
    if ("nick" in patch) member.nick = patch.nick;
    if ("avatar" in patch) member.avatar = patch.avatar ? "guildavatar1" : null;
    if ("banner" in patch) member.banner = patch.banner ? "guildbanner1" : null;
    return Response.json({ ok: true });
  }
  if (u.startsWith("https://cdn.discordapp.com/")) {
    return new Response(PNG, { headers: { "content-type": "image/png" } });
  }
  return new Response("not found", { status: 404 });
};

const ENV = {
  TURSO_DATABASE_URL: "https://fake.turso.io",
  TURSO_AUTH_TOKEN: "test-token",
  SESSION_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
  DISCORD_BOT_TOKEN: "bot-token",
};
const TOKEN = await sealSession("test-secret-0123456789abcdef0123456789abcdef", { id: "u1", access_token: "tok" });

function freshDb() {
  db = new DatabaseSync(":memory:");
  clearEnsureSchemaCache();
  fetchCount = 0;
  member = { nick: null, avatar: null, banner: null };
  memberList = [];
}

async function call(mod, method, path, body) {
  const headers = { Cookie: "session=" + TOKEN };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res =
    method === "GET"
      ? await mod.onRequestGet({ request: new Request("https://x" + path, init), env: ENV })
      : await mod.onRequestPost({ request: new Request("https://x" + path, init), env: ENV });
  return { status: res.status, data: await res.json() };
}

// ---- ensureSchema: steady state 1 fetch, repeat 0, old schema 2 ----
freshDb();
await ensureGuildBotProfileSchema(ENV);
assert.equal(fetchCount, 1, "cold ensure (fresh DB) = 1 pipeline");
await ensureGuildBotProfileSchema(ENV);
assert.equal(fetchCount, 1, "repeat ensure memoized = 0 more");

freshDb();
db.exec(
  "CREATE TABLE guild_bot_profile (guild_id TEXT PRIMARY KEY, nick TEXT);" +
    "CREATE TABLE paid_features (guild_id TEXT, feature TEXT, PRIMARY KEY (guild_id, feature));"
);
await ensureGuildBotProfileSchema(ENV);
assert.equal(fetchCount, 2, "old-schema ensure = CREATE/PRAGMA + one ALTER pipeline");
const cols = db.prepare("PRAGMA table_info(guild_bot_profile)").all().map((r) => r.name);
for (const c of ["bio", "ai_persona", "level_bg_url", "avatar_url", "banner_url"]) {
  assert.ok(cols.includes(c), "missing column added: " + c);
}
assert.ok(
  db.prepare("PRAGMA table_info(paid_features)").all().some((r) => r.name === "expires_at"),
  "paid_features.expires_at added"
);
console.log("ensureSchema ok");

// ---- profile POST worst case (was 75) ----
freshDb();
db.exec(
  "CREATE TABLE paid_features (guild_id TEXT, feature TEXT, expires_at INTEGER DEFAULT 0, PRIMARY KEY (guild_id, feature));" +
    "INSERT INTO paid_features VALUES ('123', '67profile', 0);"
);
fetchCount = 0;
let res = await call(profile, "POST", "/api/profile", {
  guild_id: "123",
  name: "Nick",
  bio: "Hello",
  enabled: 1,
  font_id: 1,
  effect_id: 1,
  colors: [0xffffff],
  avatar_url: "https://cdn.discordapp.com/avatars/999/newav.png?size=256",
  banner_url: "https://cdn.discordapp.com/banners/999/newbn.png?size=600",
  ai_persona: "persona",
  level_bg_url: "https://cdn.discordapp.com/attachments/1/2/bg.png",
  level_board_bg_url: "https://cdn.discordapp.com/attachments/1/2/board.png",
  level_watermark: 1,
  level_accent: "#ff9f9f",
});
assert.equal(res.status, 200, JSON.stringify(res.data));
assert.equal(res.data.ok, true);
assert.ok(fetchCount <= 20, `profile POST subrequests ${fetchCount} <= 20 (was 75)`);
console.log("profile POST subrequests:", fetchCount);

fetchCount = 0;
res = await call(profile, "GET", "/api/profile?guild_id=123");
assert.equal(res.status, 200);
assert.equal(res.data.paid, true);
assert.ok(fetchCount <= 10, `profile GET subrequests ${fetchCount} <= 10 (was 36)`);
console.log("profile GET subrequests:", fetchCount);

// ---- log save: 20 new rules, 17 paid (was 12+3*20=72) ----
freshDb();
fetchCount = 0;
const rules = Array.from({ length: 20 }, () => ({
  channel_id: "111111",
  kinds: ["join_leave"],
  enabled: 1,
}));
res = await call(log, "POST", "/api/log", {
  guild_id: "123",
  action: "save",
  enabled: 1,
  rules,
});
assert.equal(res.status, 200, JSON.stringify(res.data));
assert.equal(res.data.payment_status, "pending");
assert.equal(res.data.rules.length, 20);
assert.ok(fetchCount <= 15, `log save subrequests ${fetchCount} <= 15 (was ~72)`);
const payments = db
  .prepare("SELECT note FROM coin_payments WHERE kind = 'log_rule_extra' ORDER BY id")
  .all();
assert.equal(payments.length, 17, "17 paid rules queued");
const ruleIds = db.prepare("SELECT id FROM log_rules ORDER BY id").all().map((r) => String(r.id));
assert.deepEqual(
  payments.map((p) => p.note),
  ruleIds.slice(3),
  "payment notes reference the new rule ids (last_insert_rowid)"
);
console.log("log save subrequests:", fetchCount);

// ---- level-board import 10000 entries (staging was 250 pipelines) ----
freshDb();
fetchCount = 0;
const entries = Array.from({ length: 10000 }, (_, i) => ({
  user_id: String(100000000000000000n + BigInt(i)),
  level: 2,
  xp: 10,
  count_67: 1,
}));
res = await call(levelBoard, "POST", "/api/level-board", {
  guild_id: "123",
  mode: "replace",
  entries,
});
assert.equal(res.status, 200, JSON.stringify(res.data).slice(0, 200));
assert.equal(res.data.imported, 10000);
assert.ok(fetchCount <= 20, `level-board import subrequests ${fetchCount} <= 20`);
assert.equal(
  db.prepare("SELECT COUNT(*) AS c FROM levels WHERE guild_id = '123'").get().c,
  10000
);
console.log("level-board import subrequests:", fetchCount);

// ---- level-board export paging (was 1000/page) ----
fetchCount = 0;
res = await call(levelBoard, "GET", "/api/level-board?guild_id=123");
assert.equal(res.status, 200);
assert.equal(res.data.count, 10000);
assert.ok(fetchCount <= 8, `level-board GET subrequests ${fetchCount} <= 8 (10000 rows)`);
console.log("level-board GET subrequests:", fetchCount);

// ---- name import resolution (was 1 Discord fetch per name) ----
freshDb();
memberList = Array.from({ length: 200 }, (_, i) => ({
  user: { id: String(200000000000000000n + BigInt(i)), username: "user" + i, global_name: null },
  nick: null,
}));
fetchCount = 0;
const rows = Array.from({ length: 200 }, (_, i) => ({
  username: "user" + i,
  level: 1,
  xp: 0,
}));
const resolved = await resolveNamesInGuild(ENV, "123", rows);
assert.equal(resolved.matched.length, 200);
assert.equal(resolved.unmatched.length, 0);
assert.equal(fetchCount, 1, "200 names resolved with 1 member-list fetch");
console.log("resolveNames subrequests:", fetchCount);

// ---- dashboard-sync bulk KV (was list + get per key) ----
{
  const store = new Map();
  for (let i = 0; i < 60; i++) {
    store.set("auto_reactions:g" + i, JSON.stringify({ rules: [{ trigger: "hi", emoji: "🔥" }] }));
    store.set("time_messages:g" + i, JSON.stringify({ items: [] }));
  }
  let kvOps = 0;
  const kv = {
    async list({ prefix }) {
      kvOps++;
      return {
        keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      };
    },
    async get(keys) {
      kvOps++;
      if (Array.isArray(keys)) return new Map(keys.map((k) => [k, store.get(k) ?? null]));
      return store.get(keys) ?? null;
    },
  };
  const env = { STATUS_KV: kv, HEARTBEAT_SECRET: "s3cret" };
  const r = await dashboardSync.onRequestGet({
    request: new Request("https://x/api/dashboard-sync", {
      headers: { Authorization: "Bearer s3cret" },
    }),
    env,
  });
  assert.equal(r.status, 200);
  const data = await r.json();
  assert.equal(Object.keys(data.auto_reactions).length, 60);
  assert.ok(kvOps <= 4, `dashboard-sync KV ops ${kvOps} <= 4 (was 122)`);
  console.log("dashboard-sync KV ops:", kvOps);
}

console.log("ALL SUBREQUEST COUNT TESTS PASSED");
