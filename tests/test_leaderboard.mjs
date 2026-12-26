/**
 * Public leaderboard API tests: shape, role-name resolution, member
 * name/avatar resolution, 60s cache, bad guild id, subrequest budget.
 * Run: node tests/test_leaderboard.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as leaderboard from "../site/functions/api/leaderboard.js";
import { clearEnsureSchemaCache } from "../site/functions/_lib/turso.js";

const GUILD = "1504668168830849165";
const env = {
  TURSO_DATABASE_URL: "libsql://fake.turso.io",
  TURSO_AUTH_TOKEN: "fake",
  DISCORD_BOT_TOKEN: "fake-bot-token",
};

let fetchCount = 0;

function pipelineResult(cols, rows) {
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

function handleTurso(body) {
  const results = [];
  for (const req of body.requests) {
    if (req.type === "close") continue;
    const sql = req.stmt.sql;
    if (/^PRAGMA table_info\(levels\)/i.test(sql)) {
      results.push(pipelineResult(
        ["cid", "name", "type", "notnull", "dflt_value", "pk"],
        [[0, "guild_id"], [1, "user_id"], [2, "xp"], [3, "level"], [4, "count_67"], [5, "updated_at"]]
      ));
    } else if (/FROM levels/i.test(sql) && /LIMIT/i.test(sql)) {
      results.push(pipelineResult(
        ["user_id", "xp", "level", "count_67"],
        [
          ["111111111111111111", 120, 53, 1234],
          ["222222222222222222", 40, 19, 866],
          ["333333333333333333", 0, 1, 0],
        ]
      ));
    } else if (/COUNT\(\*\)/i.test(sql)) {
      results.push(pipelineResult(["total", "updated_at"], [[11, 1766000000]]));
    } else if (/FROM level_roles/i.test(sql)) {
      results.push(pipelineResult(["level", "role_id"], [[5, "444444444444444444"], [10, "555555555555555555"]]));
    } else {
      results.push(pipelineResult([], []));
    }
  }
  return { results };
}

globalThis.fetch = async (url, opts = {}) => {
  fetchCount++;
  const u = String(url);
  if (u.includes("/v2/pipeline")) {
    return new Response(JSON.stringify(handleTurso(JSON.parse(opts.body))), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }
  if (u.endsWith(`/guilds/${GUILD}`)) {
    return Response.json({ id: GUILD, name: "Test Server", icon: "abc123" });
  }
  if (u.endsWith(`/guilds/${GUILD}/roles`)) {
    return Response.json([
      { id: "444444444444444444", name: "Level 5 Role", color: 0xff8fa3 },
      { id: "555555555555555555", name: "Level 10 Role", color: 0 },
    ]);
  }
  if (u.includes(`/guilds/${GUILD}/members?`)) {
    return Response.json([
      { nick: "TopNick", avatar: null, user: { id: "111111111111111111", username: "topuser", global_name: "Top", avatar: "hash1" } },
      { nick: null, avatar: "ghash", user: { id: "222222222222222222", username: "second", global_name: null, avatar: "hash2" } },
    ]);
  }
  return new Response("not found", { status: 404 });
};

function req(qs) {
  return { request: new Request(`https://67.bot.cd/api/leaderboard?${qs}`), env };
}

// Bad guild id -> 400, no fetch burned.
fetchCount = 0;
let res = await leaderboard.onRequestGet(req("guild_id=nope"));
assert.equal(res.status, 400);
assert.equal(fetchCount, 0);

// Happy path.
clearEnsureSchemaCache();
leaderboard.clearLeaderboardCache();
fetchCount = 0;
res = await leaderboard.onRequestGet(req(`guild_id=${GUILD}`));
assert.equal(res.status, 200);
const data = await res.json();
assert.equal(data.ok, true);
assert.equal(data.guild.name, "Test Server");
assert.match(data.guild.icon_url, /icons\/1504668168830849165\/abc123\.png/);
assert.equal(data.total, 11);
assert.equal(data.updated_at, 1766000000);
assert.equal(data.entries.length, 3);
assert.equal(data.entries[0].rank, 1);
assert.equal(data.entries[0].name, "TopNick");
assert.match(data.entries[0].avatar_url, /avatars\/111111111111111111\/hash1\.png/);
assert.equal(data.entries[0].level, 53);
assert.equal(data.entries[0].count_67, 1234);
assert.ok(data.entries[0].total_xp > data.entries[0].xp);
// Guild avatar wins over user avatar.
assert.match(data.entries[1].avatar_url, /guilds\/1504668168830849165\/users\/222222222222222222\/avatars\/ghash\.png/);
// Unresolved member falls back honestly.
assert.equal(data.entries[2].name, "Unknown user");
assert.match(data.entries[2].avatar_url, /embed\/avatars\/\d\.png/);
// Role rewards resolved read-only.
assert.deepEqual(
  data.role_rewards.map((r) => [r.level, r.role_name]),
  [[5, "Level 5 Role"], [10, "Level 10 Role"]]
);
// Subrequest budget: ensures(<=3 incl. first-run ALTERs) + turso
// batch(1) + guild/roles/members(3); steady state is 6.
assert.ok(fetchCount <= 32, `fetchCount=${fetchCount}`);
assert.equal(fetchCount, 7);

// 60s cache: second call burns zero fetches.
fetchCount = 0;
res = await leaderboard.onRequestGet(req(`guild_id=${GUILD}`));
assert.equal(res.status, 200);
assert.equal(fetchCount, 0);

// _redirects regression: rewrite destination must stay extensionless.
// Cloudflare Pages pretty-URL handling 308-redirects /leaderboard.html to
// /leaderboard, dropping the :guild_id path segment the page reads.
const redirects = readFileSync(new URL("../site/_redirects", import.meta.url), "utf8");
assert.match(redirects, /^\/leaderboard\/:guild_id \/leaderboard 200$/m);
assert.doesNotMatch(redirects, /\/leaderboard\.html/);

// Page regressions (OSLF 2026-12-26): nav menu icon needs the Material
// Symbols font on this page (else literal "menu" text overflows the bar),
// and the 67 Times tab's primary stat must be the count, not Level
// (mobile hides the secondary stat).
const page = readFileSync(new URL("../site/leaderboard.html", import.meta.url), "utf8");
assert.match(page, /Material\+Symbols\+Outlined/);
assert.match(page, /\.material-symbols-outlined \{ font-family: "Material Symbols Outlined"/);
assert.match(page, /sortMode === "67"\s*\?\s*'<div class="stat"><div class="v">' \+ fmtNum\(e\.count_67\)/);

console.log("test_leaderboard.mjs: all passed");
