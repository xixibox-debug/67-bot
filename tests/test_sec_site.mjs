/**
 * Site security patch tests (high/medium risk batch):
 *  1. Bio XSS escaping + safe backgroundImage URLs
 *  2. Level/board background SSRF guard (Discord CDN https only)
 *  3. Cross-guild channel/role injection guard on settings APIs
 *  4. status/guilds caches, guild-resources ?users= limits,
 *     leaderboard cache cap
 *  5. time-messages AUTOINCREMENT id allocation (no MAX(id) TOCTOU)
 *  6. _headers CSP + POST CSRF Origin check (middleware)
 *  7. log.js payment decision by total + paid_until
 *
 * Harness: fake Turso /v2/pipeline backed by in-memory SQLite,
 * Discord fetches stubbed. Run: node tests/test_sec_site.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { sealSession } from "../site/functions/_lib/session.js";
import { clearEnsureSchemaCache } from "../site/functions/_lib/turso.js";
import { validateGuildChannelRoleIds } from "../site/functions/_lib/guild-membership.js";
import * as profile from "../site/functions/api/profile.js";
import * as level from "../site/functions/api/level.js";
import * as welcome from "../site/functions/api/welcome.js";
import * as warn from "../site/functions/api/warn.js";
import * as autoBan from "../site/functions/api/auto-ban.js";
import * as aiSettings from "../site/functions/api/ai-settings.js";
import * as streaks from "../site/functions/api/streaks.js";
import * as log from "../site/functions/api/log.js";
import * as timeMessages from "../site/functions/api/time-messages.js";
import * as status from "../site/functions/api/status.js";
import * as guildsApi from "../site/functions/api/guilds.js";
import * as guildResources from "../site/functions/api/guild-resources.js";
import * as leaderboard from "../site/functions/api/leaderboard.js";
import { csrfOriginError, onRequest as middleware } from "../site/functions/_middleware.js";

let db;
const fetchLog = [];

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
    const cols = rows.length ? Object.keys(rows[0]) : stmt.columns().map((c) => c.name);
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

const CH = "111111111111111111";
const ROLE = "222222222222222222";
const CROSS = "999999999999999999";
const MEMBER = "333333333333333333";

const baseFetch = async (url, opts = {}) => {
  const u = String(url);
  fetchLog.push({ url: u, auth: opts.headers?.Authorization || "" });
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
  if (/\/guilds\/123\/channels$/.test(u)) {
    return Response.json([{ id: CH, type: 0 }, { id: "111111", type: 0 }]);
  }
  if (/\/guilds\/123\/roles$/.test(u)) {
    return Response.json([{ id: ROLE, name: "Reward", managed: false }]);
  }
  if (/\/guilds\/123\/emojis$/.test(u)) return Response.json([]);
  if (u.includes(`/guilds/123/members/${MEMBER}`)) {
    return Response.json({ nick: "MemberNick", user: { id: MEMBER, username: "member" } });
  }
  if (/\/guilds\/123\/members\//.test(u)) {
    return new Response("not found", { status: 404 });
  }
  if (u === "https://discord.com/api/v10/users/@me") {
    return Response.json({ id: "999", username: "67", discriminator: "0", avatar: "gav", banner: "gbn" });
  }
  if (u === "https://discord.com/api/v10/oauth2/applications/@me") {
    return Response.json({ description: "global bio" });
  }
  if (/\/guilds\/123\/members\/999$/.test(u)) {
    return Response.json({ nick: null, avatar: null, banner: null });
  }
  if ((opts.method || "GET") === "PATCH" && /\/guilds\/123\/members\/@me$/.test(u)) {
    return Response.json({ ok: true });
  }
  return new Response("not found", { status: 404 });
};
globalThis.fetch = baseFetch;

const ENV = {
  TURSO_DATABASE_URL: "https://fake.turso.io",
  TURSO_AUTH_TOKEN: "test-token",
  SESSION_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
  DISCORD_BOT_TOKEN: "bot-token",
};
const TOKEN = await sealSession(ENV.SESSION_SECRET, { id: "u1", access_token: "tok" });

function freshDb() {
  db = new DatabaseSync(":memory:");
  clearEnsureSchemaCache();
  fetchLog.length = 0;
}
async function call(mod, method, path, body, env = ENV) {
  const headers = { Cookie: "session=" + TOKEN };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res =
    method === "GET"
      ? await mod.onRequestGet({ request: new Request("https://x" + path, init), env })
      : await mod.onRequestPost({ request: new Request("https://x" + path, init), env });
  return { status: res.status, data: await res.json().catch(() => null) };
}

// ---------- 1. Bio XSS + backgroundImage ----------
{
  const src = fs.readFileSync(new URL("../site/guild-profile-app.js", import.meta.url), "utf8");
  const start = src.indexOf("function escapeHtml");
  const end = src.indexOf("function renderPreview");
  assert.ok(start >= 0 && end > start, "bio helpers found");
  const helpers = new Function(
    "CDN",
    src.slice(start, end) + "\nreturn { escapeHtml, formatBioHtml, safeImageUrl, cssImageUrl };"
  )(["cdn.discordapp.com", "media.discordapp.net", "cdn.discord.com"]);

  assert.equal(
    helpers.formatBioHtml('<img src=x onerror="alert(1)">'),
    "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;"
  );
  assert.equal(helpers.formatBioHtml("a & b < c > d 'q'"), "a &amp; b &lt; c &gt; d &#39;q&#39;");
  assert.equal(helpers.formatBioHtml("**bold** and *em*"), "<strong>bold</strong> and <em>em</em>");
  assert.ok(!helpers.formatBioHtml("<script>alert(1)</script>").includes("<script>"));
  // markdown cannot resurrect escaped markup
  assert.ok(!helpers.formatBioHtml("**<b>x</b>**").includes("<b>"));

  assert.equal(helpers.safeImageUrl("https://cdn.discordapp.com/banners/1/x.png?size=600"),
    "https://cdn.discordapp.com/banners/1/x.png?size=600");
  assert.equal(helpers.safeImageUrl("https://evil.example/x.png"), "");
  assert.equal(helpers.safeImageUrl("http://cdn.discordapp.com/x.png"), "");
  assert.equal(helpers.safeImageUrl('https://cdn.discordapp.com/x.png");background:red'), "");
  assert.equal(helpers.safeImageUrl("javascript:alert(1)"), "");
  assert.equal(helpers.safeImageUrl("data:text/html;base64,PHNjcmlwdD4="), "");
  assert.ok(helpers.safeImageUrl("data:image/png;base64,iVBORw0KGgo=").startsWith("data:image/png"));
  assert.equal(
    helpers.cssImageUrl("https://cdn.discordapp.com/x.png"),
    'url("https://cdn.discordapp.com/x.png")'
  );
  assert.equal(helpers.cssImageUrl("https://evil.example/x.png"), "");
  console.log("1 bio/backgroundImage ok");
}

// ---------- 2. Background SSRF guard ----------
{
  const v = profile.validateLevelBgUrl;
  assert.equal(v(""), null);
  assert.equal(v("https://cdn.discordapp.com/attachments/1/2/bg.png"), null);
  assert.equal(v("https://media.discordapp.net/attachments/1/2/bg.png"), null);
  for (const bad of [
    "https://example.com/bg.png",
    "http://cdn.discordapp.com/bg.png",
    "https://169.254.169.254/latest/meta-data/",
    "http://localhost:8080/admin",
    "https://cdn.discordapp.com.evil.example/bg.png",
    "https://sub.cdn.discordapp.com/bg.png",
    "https://user:pass@cdn.discordapp.com/bg.png",
    "https://cdn.discordapp.com:8443/bg.png",
    "data:image/png;base64,iVBORw0KGgo=",
    "not a url",
  ]) {
    assert.ok(v(bad), "rejected: " + bad);
  }

  // API: supplied non-CDN bg -> 400; legacy stored non-CDN bg carried
  // over (field absent) is dropped, unrelated save succeeds.
  freshDb();
  db.exec(
    "CREATE TABLE paid_features (guild_id TEXT, feature TEXT, expires_at INTEGER DEFAULT 0, PRIMARY KEY (guild_id, feature));" +
      "INSERT INTO paid_features VALUES ('123', '67profile', 0);"
  );
  let res = await call(profile, "POST", "/api/profile", {
    guild_id: "123", name: "Nick", bio: "hi", enabled: 1,
    level_bg_url: "https://example.com/bg.png",
  });
  assert.equal(res.status, 400, JSON.stringify(res.data));
  assert.equal(res.data.error, "level_bg_must_be_discord_cdn");

  res = await call(profile, "POST", "/api/profile", {
    guild_id: "123", name: "Nick", bio: "hi", enabled: 1,
    level_bg_url: "https://cdn.discordapp.com/attachments/1/2/bg.png",
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  db.prepare("UPDATE guild_bot_profile SET level_bg_url='https://169.254.169.254/x' WHERE guild_id='123'").run();
  res = await call(profile, "POST", "/api/profile", {
    guild_id: "123", name: "Nick2", bio: "hi", enabled: 1,
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const stored = db.prepare("SELECT level_bg_url FROM guild_bot_profile WHERE guild_id='123'").get();
  assert.equal(stored.level_bg_url, "", "legacy SSRF bg dropped on unrelated save");
  console.log("2 background SSRF ok");
}

// ---------- 3. Cross-guild injection ----------
{
  freshDb();
  const cases = [
    [level, { guild_id: "123", levelup: { channel_id: CROSS, enabled: 1 }, roles: [{ level: 1, role_id: ROLE }] }],
    [level, { guild_id: "123", levelup: { channel_id: CH, enabled: 1 }, roles: [{ level: 1, role_id: CROSS }] }],
    [welcome, { guild_id: "123", channel_id: CROSS, role_ids: [ROLE] }],
    [welcome, { guild_id: "123", channel_id: CH, role_ids: [CROSS] }],
    [warn, { guild_id: "123", settings: { reply_channel_id: CROSS } }],
    [autoBan, { guild_id: "123", enabled: 1, ban_channel_id: CROSS }],
    [autoBan, { guild_id: "123", enabled: 1, ban_channel_id: CH, notify_enabled: 1, notify_channel_id: CROSS }],
    [aiSettings, { guild_id: "123", channel_id: CROSS }],
    [streaks, { guild_id: "123", settings: { notify_channel_id: CROSS }, roles: [{ streak_count: 1, role_id: ROLE }] }],
    [streaks, { guild_id: "123", settings: { notify_channel_id: CH }, roles: [{ streak_count: 1, role_id: CROSS }] }],
  ];
  for (const [mod, body] of cases) {
    const res = await call(mod, "POST", "/api/x", body);
    assert.equal(res.status, 400, JSON.stringify(body) + " -> " + JSON.stringify(res.data));
    assert.ok(["invalid_channel", "invalid_role"].includes(res.data.error), res.data.error);
  }
  // Valid ids still save.
  for (const [mod, body] of [
    [level, { guild_id: "123", levelup: { channel_id: CH, enabled: 1 }, roles: [{ level: 1, role_id: ROLE }] }],
    [welcome, { guild_id: "123", channel_id: CH, role_ids: [ROLE] }],
    [warn, { guild_id: "123", settings: { reply_channel_id: CH } }],
    [autoBan, { guild_id: "123", enabled: 1, ban_channel_id: CH }],
    [aiSettings, { guild_id: "123", channel_id: CH }],
    [streaks, { guild_id: "123", settings: { notify_channel_id: CH }, roles: [{ streak_count: 1, role_id: ROLE }] }],
  ]) {
    const res = await call(mod, "POST", "/api/x", body);
    assert.equal(res.status, 200, JSON.stringify(body) + " -> " + JSON.stringify(res.data));
  }
  // Empty ids: no Discord list fetch needed.
  fetchLog.length = 0;
  const res = await call(aiSettings, "POST", "/api/ai-settings", { guild_id: "123", channel_id: "" });
  assert.equal(res.status, 200);
  assert.ok(!fetchLog.some((f) => f.url.includes("/channels")), "no channel fetch for empty id");

  // 429 handling: retry once on the bot token, then succeed;
  // persistent 429 on both credentials -> 502, fail-closed.
  let n = 0;
  globalThis.fetch = async (url) => {
    n++;
    if (n === 1) return Response.json({ retry_after: 0.01 }, { status: 429 });
    return Response.json([{ id: CH, type: 0 }]);
  };
  let err = await validateGuildChannelRoleIds(ENV, "123", "tok", { channelIds: [CH] });
  assert.equal(err, null);
  assert.equal(n, 2, "one retry after 429");

  n = 0;
  globalThis.fetch = async () => {
    n++;
    return Response.json({ retry_after: 0.01 }, { status: 429 });
  };
  err = await validateGuildChannelRoleIds(ENV, "123", "tok", { channelIds: [CH] });
  assert.equal(err.status, 502);
  assert.equal(err.error, "channels_unavailable");
  assert.ok(n <= 3, "bounded fetches on persistent 429: " + n);

  // 5xx then user-token fallback success.
  n = 0;
  globalThis.fetch = async (url, opts) => {
    n++;
    if (String(opts.headers.Authorization).startsWith("Bot")) {
      return new Response("err", { status: 503 });
    }
    return Response.json([{ id: ROLE, name: "R" }]);
  };
  err = await validateGuildChannelRoleIds(ENV, "123", "tok", { roleIds: [ROLE] });
  assert.equal(err, null);
  globalThis.fetch = baseFetch;
  console.log("3 cross-guild ok");
}

// ---------- 4. Caches / enumeration limits ----------
{
  // status: guild stats cached, online computed fresh
  status.clearStatusGuildStatsCache();
  let discordGuildFetches = 0;
  const kv = new Map([["meta", JSON.stringify({ last_seen: Date.now(), guilds: 7 })], ["events", "[]"]]);
  const statusEnv = {
    ...ENV,
    STATUS_KV: { get: async (k) => kv.get(k) ?? null },
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("/users/@me/guilds")) {
      discordGuildFetches++;
      return Response.json([{ id: "1", approximate_member_count: 10 }]);
    }
    return origFetch(url, opts);
  };
  let r1 = await status.onRequestGet({ request: new Request("https://x/api/status"), env: statusEnv });
  let d1 = await r1.json();
  kv.set("meta", JSON.stringify({ last_seen: Date.now() - 60 * 60 * 1000, guilds: 7 }));
  let r2 = await status.onRequestGet({ request: new Request("https://x/api/status"), env: statusEnv });
  let d2 = await r2.json();
  assert.equal(discordGuildFetches, 1, "status guild stats fetched once");
  assert.equal(d1.online, true);
  assert.equal(d2.online, false, "online flag not served stale from cache");
  assert.equal(d2.servers, 1);
  globalThis.fetch = origFetch;

  // guilds: bot ids cached/shared, user list fetched per request
  guildsApi.clearBotGuildIdsCache();
  let botFetches = 0, userFetches = 0;
  globalThis.fetch = async (url, opts) => {
    const auth = opts?.headers?.Authorization || "";
    if (String(url).includes("/users/@me/guilds") && auth.startsWith("Bot")) {
      botFetches++;
      return Response.json([{ id: "123" }]);
    }
    if (String(url).includes("/users/@me/guilds")) {
      userFetches++;
      return Response.json([{ id: "123", name: "G", icon: null, owner: true, permissions: "32" }]);
    }
    return origFetch(url, opts);
  };
  for (let i = 0; i < 2; i++) {
    const res = await guildsApi.onRequestGet({
      request: new Request("https://x/api/guilds", { headers: { Cookie: "session=" + TOKEN } }),
      env: ENV,
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.guilds[0].botActive, true);
  }
  assert.equal(botFetches, 1, "bot guild ids cached");
  assert.equal(userFetches, 2, "user guild list never shared/cached");
  globalThis.fetch = origFetch;

  // guild-resources ?users=: member-only, capped at 10
  freshDb();
  const ids = [MEMBER, ...Array.from({ length: 14 }, (_, i) => String(400000000000000000n + BigInt(i)))];
  const res = await call(guildResources, "GET",
    "/api/guild-resources?guild_id=123&users=" + ids.join(","));
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.users.length, 10, "users capped at 10");
  assert.equal(res.data.users[0].name, "MemberNick");
  assert.equal(res.data.users[1].name, null, "non-member not resolved");
  assert.ok(!fetchLog.some((f) => /\/api\/v10\/users\//.test(f.url)),
    "global /users/{id} endpoint never called");

  // leaderboard cache cap
  freshDb();
  leaderboard.clearLeaderboardCache();
  for (let i = 0; i < 105; i++) {
    const gid = String(100000000000000000n + BigInt(i));
    const r = await leaderboard.onRequestGet({
      request: new Request("https://x/api/leaderboard?guild_id=" + gid),
      env: ENV,
    });
    assert.equal(r.status, 200);
  }
  assert.ok(leaderboard.leaderboardCacheSize() <= 100,
    "leaderboard cache bounded: " + leaderboard.leaderboardCacheSize());
  console.log("4 caches/enumeration ok");
}

// ---------- 5. time-messages AUTOINCREMENT ----------
{
  freshDb();
  let res = await call(timeMessages, "POST", "/api/time-messages", {
    guild_id: "123", enabled: 1,
    items: [
      { time: "09:00", channel_id: CH, message: "a", tz: 8 },
      { time: "10:00", channel_id: CH, message: "b", tz: 8 },
    ],
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.items.length, 2);
  const [idA, idB] = res.data.items.map((i) => i.id);
  assert.ok(idA > 0 && idB > 0 && idA !== idB, "real distinct ids returned");

  // Re-save with returned ids: update in place, no churn/duplicates.
  res = await call(timeMessages, "POST", "/api/time-messages", {
    guild_id: "123", enabled: 1,
    items: [
      { id: idA, time: "09:30", channel_id: CH, message: "a2", tz: 8 },
      { id: idB, time: "10:00", channel_id: CH, message: "b", tz: 8 },
    ],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.items.map((i) => i.id), [idA, idB]);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM announcements").get().c, 2);

  // Foreign id cannot overwrite another guild's announcement.
  db.prepare("INSERT INTO announcements (id, time, message, channel_id, tz) VALUES (900, '08:00', 'other guild', '555555555555555555', 0)").run();
  res = await call(timeMessages, "POST", "/api/time-messages", {
    guild_id: "123", enabled: 1,
    items: [
      { id: idA, time: "09:30", channel_id: CH, message: "a2", tz: 8 },
      { id: idB, time: "10:00", channel_id: CH, message: "b", tz: 8 },
      { id: 900, time: "11:00", channel_id: CH, message: "hijack attempt", tz: 8 },
    ],
  });
  assert.equal(res.status, 200);
  const other = db.prepare("SELECT message, channel_id FROM announcements WHERE id=900").get();
  assert.equal(other.message, "other guild", "foreign announcement untouched");
  assert.equal(res.data.items.length, 3);
  assert.ok(!res.data.items.some((i) => i.id === 900));
  console.log("5 time-messages ok");
}

// ---------- 6. Headers + CSRF ----------
{
  const headersFile = fs.readFileSync(new URL("../site/_headers", import.meta.url), "utf8");
  assert.ok(headersFile.includes("Content-Security-Policy:"));
  assert.ok(headersFile.includes("script-src 'self' 'unsafe-inline'"), "inline scripts allowed");
  const cspLine = headersFile.split("\n").find((l) => l.includes("Content-Security-Policy:")) || "";
  assert.ok(!cspLine.includes("unsafe-eval"), "no unsafe-eval in CSP");
  assert.ok(headersFile.includes("frame-ancestors 'none'"));
  assert.ok(headersFile.includes("object-src 'none'"));
  assert.ok(headersFile.includes("X-Content-Type-Options: nosniff"));
  assert.ok(headersFile.includes("fonts.googleapis.com"));
  assert.ok(headersFile.includes("fontshare.com"));

  const req = (method, path, headers = {}) =>
    new Request("https://67.example" + path, { method, headers });
  assert.equal(csrfOriginError(req("GET", "/api/log", { Origin: "https://evil.example" })), null);
  assert.equal(csrfOriginError(req("POST", "/api/log", { Origin: "https://67.example" })), null);
  assert.equal(csrfOriginError(req("POST", "/api/log", { Origin: "https://evil.example" })), "csrf_origin_mismatch");
  assert.equal(csrfOriginError(req("POST", "/api/log", { Origin: "null" })), "csrf_origin_mismatch");
  assert.equal(csrfOriginError(req("POST", "/api/log", { "Sec-Fetch-Site": "cross-site" })), "csrf_origin_mismatch");
  assert.equal(csrfOriginError(req("POST", "/api/log", { "Sec-Fetch-Site": "same-origin" })), null);
  assert.equal(csrfOriginError(req("POST", "/api/log")), null, "non-browser client allowed");
  // Bot secret endpoints exempt even with a foreign/absent Origin.
  assert.equal(csrfOriginError(req("POST", "/api/heartbeat", { Origin: "https://evil.example" })), null);
  assert.equal(csrfOriginError(req("POST", "/api/dashboard-sync", { Origin: "https://evil.example" })), null);
  assert.equal(csrfOriginError(req("POST", "/api/health")), null);

  // Middleware adds security headers to API responses.
  const res = await middleware({
    request: req("GET", "/api/status"),
    next: async () => new Response("{}", { headers: { "content-type": "application/json" } }),
  });
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  console.log("6 headers/CSRF ok");
}

// ---------- 7. log payment by total + paid_until ----------
{
  const future = Math.floor(Date.now() / 1000) + 86400;
  const past = Math.floor(Date.now() / 1000) - 86400;
  async function seedAndSave(seedPaidUntil, incoming) {
    freshDb();
    // Create schema via a first save of 3 free rules.
    let res = await call(log, "POST", "/api/log", {
      guild_id: "123", action: "save", enabled: 1,
      rules: [1, 2, 3].map(() => ({ channel_id: "111111", kinds: ["join_leave"], enabled: 1 })),
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    // Add a 4th rule directly with the given paid_until.
    db.prepare(
      "INSERT INTO log_rules (guild_id, channel_id, kinds, enabled, paid_until, created_at, updated_at) VALUES ('123','111111','mute',1,?,0,0)"
    ).run(seedPaidUntil);
    const ids = db.prepare("SELECT id FROM log_rules ORDER BY id").all().map((r) => r.id);
    const before = db.prepare("SELECT COUNT(*) c FROM coin_payments WHERE kind='log_rule_extra'").get().c;
    res = await call(log, "POST", "/api/log", {
      guild_id: "123", action: "save", enabled: 1, rules: incoming(ids),
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const after = db.prepare("SELECT COUNT(*) c FROM coin_payments WHERE kind='log_rule_extra'").get().c;
    return { res, charged: after - before, ids };
  }
  const rule = (id, kind = "join_leave") => ({ ...(id ? { id } : {}), channel_id: "111111", kinds: [kind], enabled: 1 });

  // Replace a free rule, keep the paid rule: total 4 is still
  // covered by 3 free + 1 paid slot, so no charge (order in the
  // payload must not matter either way).
  let out = await seedAndSave(future, (ids) => [
    rule(null), rule(ids[0]), rule(ids[1]), rule(ids[3], "mute"),
  ]);
  assert.equal(out.charged, 0, "free replacement within coverage");
  assert.equal(out.res.data.rules.length, 4);

  // Delete the paid rule and add a replacement: slot does not transfer.
  out = await seedAndSave(future, (ids) => [
    rule(ids[0]), rule(ids[1]), rule(ids[2]), rule(null),
  ]);
  assert.equal(out.charged, 1, "deleted paid slot does not transfer");

  // Expired paid_until covers nothing: adding a 5th charges.
  out = await seedAndSave(past, (ids) => [
    rule(ids[0]), rule(ids[1]), rule(ids[2]), rule(ids[3], "mute"), rule(null),
  ]);
  assert.equal(out.charged, 1);

  // Within free limit: no charge. Duplicate existing id ignored.
  out = await seedAndSave(future, (ids) => [rule(ids[0]), rule(ids[0]), rule(ids[1])]);
  assert.equal(out.charged, 0);
  assert.equal(out.res.data.rules.length, 2, "duplicate id not duplicated");

  // Two new rules beyond coverage: both charged.
  out = await seedAndSave(future, (ids) => [
    rule(ids[0]), rule(ids[1]), rule(ids[2]), rule(ids[3], "mute"), rule(null), rule(null),
  ]);
  assert.equal(out.charged, 2);
  console.log("7 log payment ok");
}

console.log("ALL SEC SITE TESTS PASSED");
