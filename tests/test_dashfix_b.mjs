/**
 * Dashfix B regression tests (Economy save contract / Counting reset /
 * Level board import). Run: node tests/test_dashfix_b.mjs
 *
 * Fake Turso /v2/pipeline backed by node:sqlite so the real SQL in
 * counting.js / level-board.js executes; Discord auth + channel list stubbed.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { validateWorkJobs } from "../site/functions/api/economy.js";
import {
  xpNeeded,
  cumulativeXpToLevel,
  convertCumulativeXp,
  totalXpOf,
  normalizeEntry,
  normalizeList,
  onRequestGet as levelGet,
  onRequestPost as levelPost,
} from "../site/functions/api/level-board.js";
import {
  onRequestGet as countingGet,
  onRequestPost as countingPost,
} from "../site/functions/api/counting.js";
import { sealSession } from "../site/functions/_lib/session.js";

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) passed++;
  else {
    failed++;
    console.error("FAIL:", name, extra ?? "");
  }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- fake Turso
const db = new DatabaseSync(":memory:");
function decodeArg(a) {
  if (!a || a.type === "null") return null;
  if (a.type === "integer" || a.type === "float") return Number(a.value);
  return a.value;
}
function handleStmt(sql, args) {
  const vals = (args || []).map(decodeArg);
  const stmt = db.prepare(sql);
  let cols = [];
  let rows = [];
  try {
    cols = stmt.columns().map((c) => c.name);
  } catch (_) {}
  if (cols.length) {
    rows = stmt.all(...vals).map((r) => cols.map((c) => r[c]));
  } else {
    stmt.run(...vals);
  }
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
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith("https://discord.com/api/users/@me/guilds")) {
    return Response.json([{ id: "123", owner: true, permissions: "8" }]);
  }
  if (u.includes("/channels")) {
    return Response.json([{ id: "55555", type: 0 }]);
  }
  if (u.includes("/roles")) {
    globalThis.__roleFetches = (globalThis.__roleFetches || 0) + 1;
    return Response.json([
      { id: "123", name: "@everyone", managed: false },
      { id: "88888", name: "shame", managed: false },
      { id: "77777", name: "botrole", managed: true },
    ]);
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
  TURSO_AUTH_TOKEN: "fake",
  SESSION_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
  DISCORD_BOT_TOKEN: "fake-bot",
};
const TOKEN = await sealSession("test-secret-0123456789abcdef0123456789abcdef", { id: "u1", access_token: "tok" });
function req(method, url, body) {
  const headers = { Cookie: "session=" + TOKEN };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    return new Request(url, { method, headers, body: JSON.stringify(body) });
  }
  return new Request(url, { method, headers });
}
const call = async (fn, method, url, body) => {
  const res = await fn({ request: req(method, url, body), env: ENV });
  return { status: res.status, data: await res.json() };
};
const q = (sql, ...args) => db.prepare(sql).all(...args);

// ---------------------------------------------------------------- 2. Economy
{
  // Page payload shape after the fix: id + numbers only, no name/name_en.
  const pagePayload = ["delivery", "coding", "cleaning", "video"].map((id) => ({
    id,
    success_prob: 90,
    pay_min: 50,
    pay_max: 500,
  }));
  check("economy: page payload (no names) passes strict validation",
    validateWorkJobs(pagePayload).ok);
  check("economy: name still rejected (strict contract kept)",
    !validateWorkJobs([{ id: "delivery", name: "送外賣", name_en: "Food delivery", success_prob: 90, pay_min: 50, pay_max: 500 }]).ok);
  const html = readFileSync(new URL("../site/guild-economy.html", import.meta.url), "utf8");
  check("economy: page strips names before POST",
    /work_jobs: economyGames\.work_jobs\.map/.test(html) &&
      !/economy_games: economyGames[,}]/.test(html));
}

// ---------------------------------------------------------------- 4. Counting
{
  // Seed bot-pushed progress: count -7 by user 99999.
  db.exec(`CREATE TABLE counting_settings (guild_id TEXT PRIMARY KEY, channel_id TEXT,
    current_count INTEGER DEFAULT 0, last_user_id TEXT, mute_duration TEXT DEFAULT '10m',
    reset_requested_at INTEGER DEFAULT 0)`);
  db.prepare("INSERT INTO counting_settings VALUES ('123','55555',-7,'99999','10m',0)").run();

  let r = await call(countingGet, "GET", "https://x/api/counting?guild_id=123");
  check("counting GET: real (negative) progress shown",
    r.data.counting.current_count === -7 && r.data.counting.last_user_id === "99999", r.data);

  // Normal save with a STALE snapshot must not rewind progress / clear user.
  r = await call(countingPost, "POST", "https://x/api/counting", {
    guild_id: "123",
    counting: { enabled: 1, channel_id: "55555", mute_duration: "1h", current_count: 3 },
  });
  let row = q("SELECT * FROM counting_settings WHERE guild_id='123'")[0];
  check("counting save: settings updated", row.mute_duration === "1h");
  check("counting save: stale current_count NOT written", row.current_count === -7, row);
  check("counting save: last_user_id NOT cleared", row.last_user_id === "99999", row);
  check("counting save: response echoes real progress", r.data.counting.current_count === -7);

  // Explicit reset stamps the marker and zeroes displayed progress.
  r = await call(countingPost, "POST", "https://x/api/counting", {
    guild_id: "123",
    action: "reset_count",
    counting: { enabled: 1, channel_id: "55555", mute_duration: "1h" },
  });
  row = q("SELECT * FROM counting_settings WHERE guild_id='123'")[0];
  check("counting reset: progress zeroed", row.current_count === 0 && row.last_user_id === null, row);
  check("counting reset: marker stamped", row.reset_requested_at > 0, row);
  const marker = row.reset_requested_at;
  const meta = q("SELECT * FROM sync_meta WHERE scope='counting' AND guild_id='123'")[0];
  check("counting reset: sync_meta touched for fastpull", !!meta && meta.source === "dashboard");

  // A later normal save must not clear the pending reset marker.
  await call(countingPost, "POST", "https://x/api/counting", {
    guild_id: "123",
    counting: { enabled: 1, channel_id: "55555", mute_duration: "10m", current_count: 42 },
  });
  row = q("SELECT * FROM counting_settings WHERE guild_id='123'")[0];
  check("counting save after reset: marker preserved", row.reset_requested_at === marker, row);
  check("counting save after reset: progress untouched", row.current_count === 0, row);

  // Shame role: set (verified against guild roles), reject invalid/managed,
  // unchanged save skips the roles fetch, clear writes empty.
  r = await call(countingPost, "POST", "https://x/api/counting", {
    guild_id: "123",
    counting: { enabled: 1, channel_id: "55555", mute_duration: "10m", shame_role_id: "88888" },
  });
  row = q("SELECT * FROM counting_settings WHERE guild_id='123'")[0];
  check("counting shame: role saved", r.status === 200 && row.shame_role_id === "88888", r.data);
  const roleFetchesAfterSet = globalThis.__roleFetches || 0;
  check("counting shame: roles verified once on change", roleFetchesAfterSet >= 1);
  r = await call(countingPost, "POST", "https://x/api/counting", {
    guild_id: "123",
    counting: { enabled: 1, channel_id: "55555", mute_duration: "10m", shame_role_id: "88888" },
  });
  check("counting shame: unchanged save skips roles fetch",
    r.status === 200 && (globalThis.__roleFetches || 0) === roleFetchesAfterSet);
  r = await call(countingPost, "POST", "https://x/api/counting", {
    guild_id: "123",
    counting: { enabled: 1, channel_id: "55555", mute_duration: "10m", shame_role_id: "99999" },
  });
  check("counting shame: role outside guild rejected", r.status === 400, r.data);
  r = await call(countingPost, "POST", "https://x/api/counting", {
    guild_id: "123",
    counting: { enabled: 1, channel_id: "55555", mute_duration: "10m", shame_role_id: "77777" },
  });
  check("counting shame: managed role rejected", r.status === 400, r.data);
  r = await call(countingPost, "POST", "https://x/api/counting", {
    guild_id: "123",
    counting: { enabled: 1, channel_id: "55555", mute_duration: "10m", shame_role_id: "123" },
  });
  check("counting shame: @everyone rejected", r.status === 400, r.data);
  row = q("SELECT * FROM counting_settings WHERE guild_id='123'")[0];
  check("counting shame: rejected saves keep previous role", row.shame_role_id === "88888", row);
  r = await call(countingPost, "POST", "https://x/api/counting", {
    guild_id: "123",
    counting: { enabled: 1, channel_id: "55555", mute_duration: "10m", shame_role_id: "" },
  });
  row = q("SELECT * FROM counting_settings WHERE guild_id='123'")[0];
  check("counting shame: clear writes empty", r.status === 200 && row.shame_role_id === "", r.data);
  r = await call(countingGet, "GET", "https://x/api/counting?guild_id=123");
  check("counting shame: GET echoes cleared role", r.data.counting.shame_role_id === "", r.data);

  const html = readFileSync(new URL("../site/guild-counting.html", import.meta.url), "utf8");
  check("counting page: save payload carries no current_count",
    !/current_count: counting\.current_count/.test(html));
  check("counting page: save payload carries shame_role_id",
    /shame_role_id: counting\.shame_role_id/.test(html));
}

// ---------------------------------------------------------------- 5. Levels
{
  check("xpNeeded(1)=155", xpNeeded(1) === 155);
  check("cumulative to level 2 = 155", cumulativeXpToLevel(2) === 155);
  check("cumulative to level 10", cumulativeXpToLevel(10) === 4575, cumulativeXpToLevel(10));
  check("convert: level 10 total 4575 -> xp 0",
    eq(convertCumulativeXp(10, 4575), { level: 10, xp: 0 }));
  check("convert: overflow clamps below next level",
    eq(convertCumulativeXp(10, 999999), { level: 10, xp: xpNeeded(10) - 1 }));
  check("convert: Arcane level 0 -> bot level 1",
    eq(convertCumulativeXp(0, 50), { level: 1, xp: 50 }));
  check("totalXpOf roundtrip", totalXpOf(10, 25) === 4600);

  check("normalize: level 0 clamped to 1",
    normalizeEntry({ user_id: "11111", level: 0, xp: 10 }).level === 1);
  check("normalize: cumulative xp converted (heuristic)",
    eq(normalizeEntry({ user_id: "11111", level: 10, xp: 4600 }),
       { user_id: "11111", xp: 25, level: 10, count_67: null }));
  check("normalize: within_level semantics honoured even if xp large",
    normalizeEntry({ user_id: "11111", level: 1, xp: 400, xp_semantics: "within_level" }).xp === 400);
  check("normalize: total_xp field converted",
    normalizeEntry({ user_id: "11111", level: 2, total_xp: 200 }).xp === 45);
  check("normalize: explicit count_67 kept, absent stays null",
    normalizeEntry({ user_id: "11111", level: 1, xp: 0, count_67: 7 }).count_67 === 7 &&
    normalizeEntry({ user_id: "11111", level: 1, xp: 0 }).count_67 === null);
  check("normalizeList: dedupe + sort",
    normalizeList([
      { user_id: "11111", level: 1, xp: 0 },
      { user_id: "11111", level: 9, xp: 0 },
      { user_id: "22222", level: 5, xp: 0 },
    ]).length === 2);

  // Seed existing board with count_67 to prove merge preserves it.
  db.exec(`CREATE TABLE levels (guild_id TEXT, user_id TEXT, xp INTEGER DEFAULT 0,
    level INTEGER DEFAULT 1, count_67 INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0,
    PRIMARY KEY (guild_id, user_id))`);
  db.prepare("INSERT INTO levels VALUES ('123','11111',10,3,77,1)").run();
  db.prepare("INSERT INTO levels VALUES ('123','33333',0,2,5,1)").run();

  // Merge import without count_67 (name-based shape): count preserved.
  let r = await call(levelPost, "POST", "https://x/api/level-board", {
    guild_id: "123",
    mode: "merge",
    entries: [{ user_id: "11111", level: 10, total_xp: 4600 }],
  });
  check("level merge: ok", r.status === 200 && r.data.imported === 1, r.data);
  let row = q("SELECT * FROM levels WHERE guild_id='123' AND user_id='11111'")[0];
  check("level merge: cumulative converted to within-level", row.level === 10 && row.xp === 25, row);
  check("level merge: count_67 preserved (not wiped)", row.count_67 === 77, row);
  check("level merge: other rows untouched",
    q("SELECT COUNT(*) c FROM levels WHERE guild_id='123'")[0].c === 2);
  let meta = q("SELECT * FROM sync_meta WHERE scope='levels' AND guild_id='123'")[0];
  check("level merge: marker carries mode", meta.source === "dashboard_import:merge", meta);
  check("level merge: staging emptied",
    q("SELECT COUNT(*) c FROM levels_import_staging")[0].c === 0);

  // Replace import: absent rows removed, marker mode replace.
  r = await call(levelPost, "POST", "https://x/api/level-board", {
    guild_id: "123",
    mode: "replace",
    entries: [{ user_id: "22222", level: 0, xp: 30, count_67: 3 }],
  });
  const rows = q("SELECT * FROM levels WHERE guild_id='123'");
  check("level replace: board replaced + level clamped >=1",
    rows.length === 1 && rows[0].user_id === "22222" && rows[0].level === 1, rows);
  meta = q("SELECT * FROM sync_meta WHERE scope='levels' AND guild_id='123'")[0];
  check("level replace: marker carries mode", meta.source === "dashboard_import:replace", meta);

  // Export semantics + pagination beyond 1000.
  const ins = db.prepare("INSERT INTO levels VALUES ('123', ?, 0, 1, 0, 1)");
  for (let i = 0; i < 1500; i++) ins.run(String(100000 + i));
  r = await call(levelGet, "GET", "https://x/api/level-board?guild_id=123");
  check("level export: not truncated at 1000", r.data.count === 1501, r.data.count);
  check("level export: xp semantics explicit",
    r.data.xp_semantics === "within_level" &&
      r.data.entries[0].xp_semantics === "within_level" &&
      typeof r.data.entries[0].total_xp === "number");
}

console.log(`dashfix_b mjs: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
