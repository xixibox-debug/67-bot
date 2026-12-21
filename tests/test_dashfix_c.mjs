/**
 * Dashfix C（Customize Profile）dashboard 迴歸測試（B-9/B-10）。
 * - 付費判定只認 feature='67profile' + expires_at，未知/KV/別名不放行
 * - avatar/banner/bio 真的存 Turso 並 PATCH Discord；重整（GET）看得到
 * - 關閉 enabled 還原 Discord 外觀；GET 不再 soft-on
 * Harness: stub global fetch（Discord + Turso /v2/pipeline），
 * session 用真 sealSession 偽造。Run: node tests/test_dashfix_c.mjs
 */
import assert from "node:assert/strict";
import {
  onRequestGet,
  onRequestPost,
  isProfilePaid,
  profilePaidExpiresOk,
  normalizeStyle,
  validateProfileImageValue,
} from "../site/functions/api/profile.js";
import { sealSession } from "../site/functions/_lib/session.js";

// ---------------------------------------------------------------- fake state
const GID = "123";
const BOT_ID = "999";
let paidRows = []; // [{feature, expires_at}]
let profileRow = null; // object by column name
let member = { nick: null, avatar: null, banner: null };
let discordPatches = [];

const PROFILE_COLS = [
  "nick", "bio", "font_id", "effect_id", "colors_json", "enabled",
  "updated_at", "updated_by", "ai_persona", "level_bg_url",
  "level_watermark", "level_accent", "level_board_bg_url",
  "avatar_url", "banner_url",
];
//INSERT 欄序（profile.js saveTursoProfile）：
// guild_id, nick, bio, font_id, effect_id, colors_json, enabled,
// updated_at, updated_by, ai_persona, level_bg_url, level_watermark,
// level_accent, level_board_bg_url, avatar_url, banner_url
const SAVE_COLS = [
  "guild_id", "nick", "bio", "font_id", "effect_id", "colors_json",
  "enabled", "updated_at", "updated_by", "ai_persona", "level_bg_url",
  "level_watermark", "level_accent", "level_board_bg_url",
  "avatar_url", "banner_url",
];

function decodeArg(a) {
  if (!a || a.type === "null") return null;
  if (a.type === "integer" || a.type === "float") return Number(a.value);
  return a.value;
}
function stmtResult(cols, rows) {
  return {
    type: "ok",
    response: {
      result: {
        cols: cols.map((c) => ({ name: c })),
        rows: rows.map((r) => r.map((v) => ({ value: v }))),
      },
    },
  };
}
function handleStmt(sql, args) {
  const vals = (args || []).map(decodeArg);
  if (/^\s*(CREATE|ALTER)\s/i.test(sql)) return stmtResult([], []);
  if (/^\s*PRAGMA table_info\((\w+)\)/i.test(sql)) {
    // ensureSchema 查欄位：回報表已具備全部欄位（不需 ALTER）
    const table = sql.match(/PRAGMA table_info\((\w+)\)/i)[1];
    const cols = {
      guild_bot_profile: ["guild_id", ...PROFILE_COLS],
      paid_features: ["guild_id", "feature", "expires_at"],
      sync_meta: ["scope", "guild_id", "updated_at", "source"],
    }[table] || [];
    return stmtResult(
      ["cid", "name", "type", "notnull", "dflt_value", "pk"],
      cols.map((c, i) => [i, c, "TEXT", 0, null, 0])
    );
  }
  if (/FROM paid_features/i.test(sql)) {
    // 嚴格比對 SQL 內的 feature 字面值（舊碼用參數逐個別名查）
    assert.match(sql, /feature = '67profile'/);
    const row = paidRows.find((r) => r.feature === "67profile");
    return stmtResult(["expires_at"], row ? [[row.expires_at]] : []);
  }
  if (/SELECT[\s\S]*FROM guild_bot_profile/i.test(sql)) {
    if (!profileRow) return stmtResult(PROFILE_COLS, []);
    return stmtResult(PROFILE_COLS, [PROFILE_COLS.map((c) => profileRow[c] ?? null)]);
  }
  if (/INSERT INTO guild_bot_profile/i.test(sql)) {
    profileRow = {};
    SAVE_COLS.forEach((c, i) => { profileRow[c] = vals[i]; });
    return stmtResult([], []);
  }
  if (/INSERT INTO sync_meta/i.test(sql)) return stmtResult([], []);
  throw new Error("unhandled sql: " + sql);
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64"
);

globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
  if (u.includes("/v2/pipeline")) {
    const body = JSON.parse(opts.body);
    const results = body.requests
      .filter((r) => r.type === "execute")
      .map((r) => handleStmt(r.stmt.sql, r.stmt.args));
    return json({ results });
  }
  if (u.endsWith("/users/@me/guilds")) {
    return json([{ id: GID, owner: true, permissions: "8" }]);
  }
  if (u.endsWith("/users/@me")) {
    return json({ id: BOT_ID, username: "67", discriminator: "0",
      global_name: "67", avatar: "globalavatar", banner: "globalbanner" });
  }
  if (u.includes("/oauth2/applications/@me")) return json({ description: "app bio" });
  if (u.includes(`/guilds/${GID}/members/@me`) && opts.method === "PATCH") {
    const patch = JSON.parse(opts.body);
    discordPatches.push(patch);
    if ("nick" in patch) member.nick = patch.nick;
    if ("avatar" in patch) member.avatar = patch.avatar ? "guildavatar1" : null;
    if ("banner" in patch) member.banner = patch.banner ? "guildbanner1" : null;
    return json({ ...member });
  }
  if (u.includes(`/guilds/${GID}/members/${BOT_ID}`)) return json({ ...member });
  if (u.startsWith("https://cdn.discordapp.com/")) {
    return new Response(PNG, { headers: { "content-type": "image/png" } });
  }
  throw new Error("unhandled fetch: " + u);
};

const env = {
  SESSION_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
  DISCORD_BOT_TOKEN: "bot-token",
  TURSO_DATABASE_URL: "libsql://fake.turso.io",
  TURSO_AUTH_TOKEN: "fake",
  STATUS_KV: { get: async () => JSON.stringify({ "67profile": true }) },
};
const session = await sealSession(env.SESSION_SECRET, { id: "u1", access_token: "tok" });
const req = (method, body) => ({
  request: new Request(
    "https://example.com/api/profile" + (method === "GET" ? `?guild_id=${GID}` : ""),
    {
      method,
      headers: { cookie: `session=${session}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }
  ),
  env,
});
const baseBody = {
  guild_id: GID, name: "Nick", bio: "Hello bio", enabled: 1,
  font_id: 1, effect_id: 1, colors: [0xffffff],
  avatar_url: "", banner_url: "",
};

// ---- helpers ----
assert.equal(profilePaidExpiresOk(0), true);
assert.equal(profilePaidExpiresOk(null), true);
assert.equal(profilePaidExpiresOk(Math.floor(Date.now() / 1000) - 5), false);
assert.equal(normalizeStyle(999, 999, []).font_id, 11);
assert.equal(normalizeStyle(999, 999, []).effect_id, 1);
assert.equal(validateProfileImageValue("https://evil.example.com/x.png"),
  "image_must_be_discord_cdn");
assert.equal(validateProfileImageValue("data:image/png;base64,aGVsbG8="),
  "image_header_mismatch");
console.log("helpers ok");

// ---- paywall: alias / expired / unknown (KV says paid) all fail closed ----
for (const rows of [
  [{ feature: "profile", expires_at: 0 }],
  [{ feature: "customize_profile", expires_at: 0 }],
  [{ feature: "67profile", expires_at: Math.floor(Date.now() / 1000) - 60 }],
  [],
]) {
  paidRows = rows;
  assert.equal(await isProfilePaid(env, GID), false, JSON.stringify(rows));
  const res = await onRequestPost(req("POST", baseBody));
  assert.equal(res.status, 403, JSON.stringify(rows));
}
assert.equal(discordPatches.length, 0, "未付費絕不 PATCH Discord");
console.log("paywall fail-closed ok");

// ---- paid: avatar/banner/bio persist + PATCH ----
paidRows = [{ feature: "67profile", expires_at: 0 }];
profileRow = null;
member = { nick: null, avatar: null, banner: null };
discordPatches = [];
const avatarData = "data:image/png;base64," + PNG.toString("base64");
let res = await onRequestPost(req("POST", {
  ...baseBody,
  avatar_url: avatarData,
  banner_url: "https://cdn.discordapp.com/banners/999/abc.png?size=600",
}));
assert.equal(res.status, 200);
let data = await res.json();
assert.equal(data.ok, true);
assert.equal(data.applied.nick, true);
assert.equal(data.applied.bio, true);
assert.equal(data.applied.avatar, true);
assert.equal(data.applied.banner, true);
const mainPatch = discordPatches.find((p) => "bio" in p);
assert.equal(mainPatch.bio, "Hello bio", "bio 要進 PATCH");
const imgPatch = discordPatches.find((p) => "avatar" in p);
assert.ok(imgPatch.avatar.startsWith("data:image/png;base64,"));
assert.ok(imgPatch.banner.startsWith("data:image/png;base64,"),
  "CDN banner URL 要抓下來轉 data URI 上傳");
// stored 換成 Discord guild CDN URL，重整看得到
assert.match(profileRow.avatar_url, /guilds\/123\/users\/999\/avatars\/guildavatar1\.png/);
assert.match(profileRow.banner_url, /guilds\/123\/users\/999\/banners\/guildbanner1\.png/);
res = await onRequestGet(req("GET"));
data = await res.json();
assert.equal(data.paid, true);
assert.equal(data.enabled, 1);
assert.match(data.avatar_url, /guildavatar1/);
assert.match(data.banner_url, /guildbanner1/);
console.log("paid apply + persist ok");

// ---- disable: revert + no soft-on ----
discordPatches = [];
res = await onRequestPost(req("POST", {
  ...baseBody, enabled: 0,
  avatar_url: profileRow.avatar_url, banner_url: profileRow.banner_url,
}));
data = await res.json();
assert.equal(data.applied.reverted, true);
const revert = discordPatches.find((p) => p.avatar === null);
assert.ok(revert, "關閉要 PATCH 清除 avatar/banner/nick/bio");
assert.equal(revert.nick, null);
assert.equal(revert.bio, null);
assert.equal(revert.banner, null);
assert.equal(revert.display_name_font_id, 11);
res = await onRequestGet(req("GET"));
data = await res.json();
assert.equal(data.enabled, 0, "有自訂 nick/bio 也不得 soft-on 回開啟");
console.log("disable revert + no soft-on ok");

// ---- disabled save: pending avatar persists, no Discord PATCH, no re-revert ----
discordPatches = [];
res = await onRequestPost(req("POST", {
  ...baseBody, enabled: 0, avatar_url: avatarData, banner_url: "",
}));
data = await res.json();
assert.equal(data.ok, true);
assert.equal(discordPatches.length, 0,
  "未開啟存檔不 PATCH（也不重複 revert）");
assert.equal(profileRow.avatar_url, avatarData, "待套用 avatar 要存 Turso");
res = await onRequestGet(req("GET"));
data = await res.json();
assert.equal(data.avatar_url, avatarData, "重整後待套用 avatar 還在");
assert.equal(data.enabled, 0);
console.log("disabled pending persist ok");

// ---- paywall: unpaid GET masks level/persona, POST still 403 ----
paidRows = [];
profileRow = { ...profileRow, ai_persona: "secret persona",
  level_bg_url: "https://x/bg.png", level_board_bg_url: "https://x/board.png",
  level_watermark: 0, level_accent: "#aabbcc", enabled: 1 };
res = await onRequestGet(req("GET"));
data = await res.json();
assert.equal(data.paid, false);
assert.equal(data.ai_persona, "", "未付費不回傳 persona");
assert.equal(data.level_bg_url, "", "未付費不回傳 level bg");
assert.equal(data.level_board_bg_url, "");
assert.equal(data.level_accent, "");
assert.equal(data.level_watermark, 1);
discordPatches = [];
res = await onRequestPost(req("POST", { ...baseBody, ai_persona: "x" }));
assert.equal(res.status, 403, "未付費存 persona/level 仍擋");
assert.equal(discordPatches.length, 0);
console.log("paywall mask + post block ok");

console.log("ALL DASHFIX C JS TESTS PASSED");
