/**
 * Offline tests for dashfix group A dashboard APIs:
 *  - ai-settings / warn wired to Turso (was KV-only), warn stats real
 *  - auto-reply: default enabled=1, builtin_off + rules in one save (B-14),
 *    snapshot version guard
 *  - log: paid rule touches coin_payments scope (B-4), version guard,
 *    payments list for the confirmation modal
 *
 * Harness: fake Turso /v2/pipeline backed by a real in-memory SQLite
 * (node:sqlite), Discord auth/channel fetches stubbed, sessions forged
 * with the real sealSession. Run: node tests/test_dashfix_a.mjs
 */
import { DatabaseSync } from "node:sqlite";
import { sealSession } from "../site/functions/_lib/session.js";
import * as ai from "../site/functions/api/ai-settings.js";
import * as warn from "../site/functions/api/warn.js";
import * as autoReply from "../site/functions/api/auto-reply.js";
import * as log from "../site/functions/api/log.js";

const db = new DatabaseSync(":memory:");
const stmtLog = []; // {sql, args} in execution order

function decodeArg(a) {
  if (!a || a.type === "null") return null;
  if (a.type === "integer" || a.type === "float") return Number(a.value);
  return a.value;
}

function handleStmt(sql, args) {
  const vals = (args || []).map(decodeArg);
  stmtLog.push({ sql, args: vals });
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

globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith("https://discord.com/api/users/@me/guilds")) {
    return Response.json([{ id: "123", owner: true, permissions: "32" }]);
  }
  if (/^https:\/\/discord\.com\/api\/v10\/guilds\/123\/channels/.test(u)) {
    return Response.json([{ id: "111111", type: 0 }, { id: "222222", type: 0 }, { id: "333333", type: 0 }]);
  }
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
  return new Response("not found", { status: 404 });
};

const ENV = {
  TURSO_DATABASE_URL: "https://fake.turso.io",
  TURSO_AUTH_TOKEN: "fake-token",
  SESSION_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
  DISCORD_BOT_TOKEN: "fake-bot-token",
};
const TOKEN = await sealSession("test-secret-0123456789abcdef0123456789abcdef", { id: "u1", access_token: "tok" });

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) passed++;
  else {
    failed++;
    console.error("FAIL:", name, extra ?? "");
  }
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

function q(sql, ...args) {
  return db.prepare(sql).all(...args);
}

// ---- AI settings: default ON, POST writes Turso + touches scope ----
{
  const g0 = await call(ai, "GET", "/api/ai-settings?guild_id=123");
  check("ai GET default enabled=1", g0.data.enabled === 1, g0.data);
  check("ai GET default only_selected=0", g0.data.only_selected === 0);
  const p = await call(ai, "POST", "/api/ai-settings", {
    guild_id: "123",
    enabled: 0,
    only_selected: 1,
    channel_id: "222222",
  });
  check("ai POST ok source=turso", p.status === 200 && p.data.source === "turso", p.data);
  const g1 = await call(ai, "GET", "/api/ai-settings?guild_id=123");
  check(
    "ai GET reflects save",
    g1.data.enabled === 0 && g1.data.only_selected === 1 && g1.data.channel_id === "222222",
    g1.data
  );
  check(
    "ai feature_toggles ai67=0",
    q("SELECT enabled FROM feature_toggles WHERE guild_id='123' AND feature='ai67'")[0]?.enabled === 0
  );
  check(
    "ai sync_meta ai_settings touched",
    q("SELECT scope FROM sync_meta WHERE guild_id='123' AND scope='ai_settings'").length === 1
  );
  // Discord-side change (bot push) is visible on GET
  db.prepare("UPDATE feature_toggles SET enabled=1 WHERE guild_id='123' AND feature='ai67'").run();
  db.prepare("UPDATE ai_settings SET only_selected=0, channel_id=NULL WHERE guild_id='123'").run();
  const g2 = await call(ai, "GET", "/api/ai-settings?guild_id=123");
  check("ai GET reflects Discord-side values", g2.data.enabled === 1 && g2.data.only_selected === 0 && g2.data.channel_id === "", g2.data);
}

// ---- Warn: settings to Turso, stats real from warns ----
{
  const p = await call(warn, "POST", "/api/warn", {
    guild_id: "123",
    settings: { dashboard_enabled: 1, reply_allowed: 0, reply_channel_id: "333333" },
  });
  check("warn POST ok", p.status === 200 && p.data.settings.reply_allowed === 0, p.data);
  check(
    "warn sync_meta warn touched",
    q("SELECT scope FROM sync_meta WHERE guild_id='123' AND scope='warn'").length === 1
  );
  const ins = db.prepare(
    "INSERT INTO warns (guild_id, target_id, warner_id, message, created_at) VALUES ('123', ?, ?, 'm', '2026-12-12T00:00:00Z')"
  );
  ins.run("u-target", "u-mod");
  ins.run("u-target", "u-mod2");
  ins.run("u-other", "u-mod");
  const g = await call(warn, "GET", "/api/warn?guild_id=123");
  check("warn settings roundtrip", g.data.settings.reply_channel_id === "333333" && g.data.settings.dashboard_enabled === 1, g.data);
  check("warn stats total=3", g.data.stats.total === 3, g.data.stats);
  check("warn stats highest", g.data.stats.highest_user_id === "u-target" && g.data.stats.highest_count === 2, g.data.stats);
  check("warn stats latest", g.data.stats.latest_from === "u-mod" && g.data.stats.latest_to === "u-other", g.data.stats);
}

// ---- Auto Reply: default ON; B-14 builtin_off + rules same save; version guard ----
{
  const g0 = await call(autoReply, "GET", "/api/auto-reply?guild_id=123");
  check("autoreply GET default enabled=1 (no row)", g0.data.enabled === 1, g0.data);
  const p = await call(autoReply, "POST", "/api/auto-reply", {
    guild_id: "123",
    builtin_off_request: 1,
    price: 36,
    rules: [{ keyword: "hello", mode: "reply", enabled: 1, responses: [{ t: "hi", w: 1 }] }],
  });
  check("autoreply builtin_off payment_pending", p.data.payment_pending === true, p.data);
  check(
    "B-14 rules saved in same request",
    q("SELECT keyword FROM auto_replies WHERE guild_id='123'").length === 1
  );
  check(
    "autoreply coin_payments pending queued",
    q("SELECT status FROM coin_payments WHERE guild_id='123' AND kind='autoreply67_off'")[0]?.status === "pending"
  );
  const g1 = await call(autoReply, "GET", "/api/auto-reply?guild_id=123");
  check("autoreply GET rules + version", g1.data.rules.length === 1 && typeof g1.data.version === "number", g1.data);
  const stale = await call(autoReply, "POST", "/api/auto-reply", {
    guild_id: "123",
    base_version: (g1.data.version || 0) + 999,
    rules: [],
  });
  check("autoreply stale snapshot 409", stale.status === 409 && stale.data.error === "version_conflict", stale.data);
  check("autoreply rules survive 409", q("SELECT keyword FROM auto_replies WHERE guild_id='123'").length === 1);
}

// ---- Log: 4th rule payment touches coin_payments after log_rules ----
{
  stmtLog.length = 0;
  const rules = [1, 2, 3, 4].map(() => ({
    id: 0,
    channel_id: "111111",
    kinds: ["join_leave"],
    enabled: 1,
  }));
  const p = await call(log, "POST", "/api/log", {
    guild_id: "123",
    action: "save",
    enabled: 1,
    rules,
  });
  check("log save ok payment pending", p.status === 200 && p.data.payment_status === "pending", p.data);
  check(
    "log coin_payments pending row",
    q("SELECT status FROM coin_payments WHERE guild_id='123' AND kind='log_rule_extra'")[0]?.status === "pending"
  );
  const scopes = stmtLog
    .filter((s) => /INSERT INTO sync_meta/i.test(s.sql))
    .map((s) => s.args[0]);
  check(
    "log touches log_rules then coin_payments",
    scopes.includes("coin_payments") &&
      scopes.indexOf("log_rules") < scopes.indexOf("coin_payments"),
    scopes
  );
  const g = await call(log, "GET", "/api/log?guild_id=123");
  check("log GET payments for modal", Array.isArray(g.data.payments) && g.data.payments.length >= 1, g.data.payments);
  const stale = await call(log, "POST", "/api/log", {
    guild_id: "123",
    action: "save",
    base_version: (g.data.version || 0) + 999,
    enabled: 1,
    rules: [],
  });
  check("log stale snapshot 409", stale.status === 409, stale.data);
  check("log rules survive 409", q("SELECT id FROM log_rules WHERE guild_id='123'").length === 4);
}

console.log(`dashfix_a js: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
