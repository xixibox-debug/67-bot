/**
 * Offline tests for site/functions/api/economy.js work-jobs contract:
 * fixed built-in jobs (content not customizable), id-keyed numeric
 * overrides only, legacy stored names ignored.
 *
 * Harness: global fetch is stubbed for Discord guilds (auth gate) and a
 * minimal in-memory Turso /v2/pipeline; sessions are forged with the real
 * sealSession from _lib/session.js. Run with: node tests/test_economy_api.mjs
 */
import {
  DEFAULT_WORK_JOBS,
  WORK_JOB_IDS,
  validateWorkJobs,
  mergeWorkJobs,
  enrichWorkJobs,
  canonicalWorkJobs,
  parseWorkJobsLenient,
  onRequestGet,
  onRequestPost,
} from "../site/functions/api/economy.js";
import { sealSession } from "../site/functions/_lib/session.js";

// ---------------------------------------------------------------- fake Turso
const db = new Map(); // guild_id -> { column: value }
let tursoCalls = 0;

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
  if (/^\s*CREATE TABLE/i.test(sql) || /^\s*ALTER TABLE/i.test(sql)) {
    return stmtResult([], []);
  }
  if (/^\s*PRAGMA table_info/i.test(sql)) {
    // ensureSchema 查欄位：economy_games 欄位齊全，不需 ALTER
    const cols = [
      "guild_id", "slots_enabled", "rps_enabled", "dice_enabled",
      "eco_daily_enabled", "eco_work_enabled", "eco_pay_enabled",
      "eco_rob_enabled", "eco_balance_enabled", "min_bet", "max_bet",
      "cooldown_seconds", "daily_amount", "work_jobs",
      "rob_success_chance", "rob_steal_percent", "rob_steal_max",
      "rob_steal_fixed", "rob_fail_penalty", "rob_steal_mode",
      "rob_steal_percent_min", "rob_steal_percent_max",
      "rob_steal_robber_percent_min", "rob_steal_robber_percent_max",
      "rob_steal_fixed_min", "rob_steal_fixed_max",
      "rob_fail_mode", "rob_fail_fixed_min", "rob_fail_fixed_max",
      "rob_fail_robber_percent_min", "rob_fail_robber_percent_max",
      "rob_fail_victim_percent_min", "rob_fail_victim_percent_max",
    ];
    return stmtResult(
      ["cid", "name", "type", "notnull", "dflt_value", "pk"],
      cols.map((c, i) => [i, c, "TEXT", 0, null, 0])
    );
  }
  if (/^\s*SELECT/i.test(sql)) {
    const cols = sql
      .slice(sql.toUpperCase().indexOf("SELECT") + 6, sql.toUpperCase().indexOf("FROM"))
      .split(",")
      .map((c) => c.trim());
    const row = db.get(String(vals[0]));
    if (!row) return stmtResult(cols, []);
    return stmtResult(
      cols,
      [cols.map((c) => (c in row ? row[c] : null))]
    );
  }
  if (/^\s*INSERT INTO economy_games/i.test(sql)) {
    const cols = sql
      .slice(sql.indexOf("(") + 1, sql.indexOf(")"))
      .split(",")
      .map((c) => c.trim());
    const row = {};
    cols.forEach((c, i) => {
      row[c] = vals[i];
    });
    db.set(String(row.guild_id), row);
    return stmtResult([], []);
  }
  if (/^\s*INSERT INTO sync_meta/i.test(sql)) {
    return stmtResult([], []);
  }
  throw new Error("fake turso: unhandled sql: " + sql.slice(0, 80));
}

globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith("https://discord.com/api/users/@me/guilds")) {
    return Response.json([{ id: "123", owner: false, permissions: "32" }]);
  }
  if (u.startsWith("https://fake.turso.io")) {
    tursoCalls++;
    const body = JSON.parse(opts.body);
    const results = [];
    for (const req of body.requests || []) {
      if (req.type === "close") continue;
      results.push(handleStmt(req.stmt.sql, req.stmt.args || []));
    }
    return Response.json({ results });
  }
  return new Response("not found", { status: 404 });
};

// ---------------------------------------------------------------- harness
const ENV = {
  TURSO_DATABASE_URL: "https://fake.turso.io",
  TURSO_AUTH_TOKEN: "tok",
  SESSION_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
};

let TOKEN;
let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) {
    passed++;
  } else {
    failed++;
    console.error("FAIL:", name, extra ?? "");
  }
}
function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function req(method, url, body) {
  const headers = { Cookie: "session=" + TOKEN };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    return new Request(url, { method, headers, body: JSON.stringify(body) });
  }
  return new Request(url, { method, headers });
}

async function post(body) {
  const res = await onRequestPost({
    request: req("POST", "https://x/api/economy", body),
    env: ENV,
  });
  return { status: res.status, data: await res.json() };
}

async function get(guildId) {
  const res = await onRequestGet({
    request: req("GET", "https://x/api/economy?guild_id=" + guildId),
    env: ENV,
  });
  return { status: res.status, data: await res.json() };
}

// ---------------------------------------------------------------- tests
// -- validateWorkJobs (strict POST contract) --
{
  const ok = validateWorkJobs([
    { id: "delivery", success_prob: 10, pay_min: 1, pay_max: 2 },
  ]);
  check("validate: partial id-keyed list ok", ok.ok && eq(ok.value, [
    { id: "delivery", success_prob: 10, pay_min: 1, pay_max: 2 },
  ]));
  const full = validateWorkJobs(
    WORK_JOB_IDS.map((id) => ({ id, success_prob: 90, pay_min: 50, pay_max: 500 }))
  );
  check("validate: full 4-job list ok", full.ok && full.value.length === 4);
  check("validate: name field rejected", !validateWorkJobs([
    { id: "delivery", name: "外賣", success_prob: 90, pay_min: 50, pay_max: 500 },
  ]).ok);
  check("validate: description field rejected", !validateWorkJobs([
    { id: "delivery", description: "x", success_prob: 90, pay_min: 50, pay_max: 500 },
  ]).ok);
  check("validate: unknown id rejected", !validateWorkJobs([
    { id: "nope", success_prob: 90, pay_min: 50, pay_max: 500 },
  ]).ok);
  check("validate: duplicate id rejected", !validateWorkJobs([
    { id: "delivery", success_prob: 90, pay_min: 50, pay_max: 500 },
    { id: "delivery", success_prob: 80, pay_min: 50, pay_max: 500 },
  ]).ok);
  check("validate: 5 entries rejected", !validateWorkJobs([
    ...WORK_JOB_IDS.map((id) => ({ id, success_prob: 90, pay_min: 50, pay_max: 500 })),
    { id: "delivery", success_prob: 90, pay_min: 50, pay_max: 500 },
  ]).ok);
  check("validate: empty array rejected", !validateWorkJobs([]).ok);
  check("validate: non-array rejected", !validateWorkJobs({}).ok);
  check("validate: prob 101 rejected", !validateWorkJobs([
    { id: "delivery", success_prob: 101, pay_min: 50, pay_max: 500 },
  ]).ok);
  check("validate: pay_max < pay_min rejected", !validateWorkJobs([
    { id: "delivery", success_prob: 90, pay_min: 500, pay_max: 50 },
  ]).ok);
  check("validate: non-integer rejected", !validateWorkJobs([
    { id: "delivery", success_prob: 90.5, pay_min: 50, pay_max: 500 },
  ]).ok);
  check("validate: missing id rejected", !validateWorkJobs([
    { success_prob: 90, pay_min: 50, pay_max: 500 },
  ]).ok);
}

// -- helpers --
{
  check("defaults: 4 built-in ids", eq(WORK_JOB_IDS, ["delivery", "coding", "cleaning", "video"]));
  check("defaults: localized names", DEFAULT_WORK_JOBS[0].name === "送外賣" &&
    DEFAULT_WORK_JOBS[0].name_en === "Food delivery");
  const enriched = enrichWorkJobs([{ id: "video", success_prob: 5, pay_min: 1, pay_max: 2 }]);
  check("enrich: partial -> full 4 with names", enriched.length === 4 &&
    enriched[3].name === "剪輯影片" && enriched[3].success_prob === 5 &&
    enriched[0].success_prob === 90);
  const canon = canonicalWorkJobs(enriched);
  check("canonical: strips names", canon.every((j) => !("name" in j) && !("name_en" in j)) &&
    canon[0].id === "delivery");
  const merged = mergeWorkJobs(enriched, [
    { id: "coding", success_prob: 11, pay_min: 3, pay_max: 4 },
  ]);
  check("merge: override one, keep others", merged[1].success_prob === 11 &&
    merged[3].success_prob === 5 && merged[0].success_prob === 90);
}

// -- parseWorkJobsLenient (GET/merge) --
{
  check("lenient: unparseable -> null", parseWorkJobsLenient("not json{{") === null);
  check("lenient: non-array -> null", parseWorkJobsLenient('{"a":1}') === null);
  const legacy = parseWorkJobsLenient(JSON.stringify([
    { name: "送外賣", success_prob: 10, pay_min: 1, pay_max: 2 },
    { name: "自訂工作", success_prob: 50, pay_min: 10, pay_max: 20 },
    { id: "nope", success_prob: 1, pay_min: 1, pay_max: 1 },
  ]));
  check("lenient: legacy name match keeps numbers", legacy &&
    legacy.find((j) => j.id === "delivery").success_prob === 10 &&
    legacy.find((j) => j.id === "delivery").pay_min === 1);
  check("lenient: custom name never appears", legacy &&
    !legacy.some((j) => j.name === "自訂工作" || j.name_en === "自訂工作"));
  check("lenient: always full 4 jobs", legacy && legacy.length === 4);
  const fromIds = parseWorkJobsLenient(JSON.stringify([
    { id: "coding", success_prob: 33, pay_min: 7, pay_max: 8 },
  ]));
  check("lenient: id-keyed partial merges over defaults", fromIds &&
    fromIds.find((j) => j.id === "coding").success_prob === 33 &&
    fromIds.find((j) => j.id === "delivery").success_prob === 90);
}

// -- HTTP: gates + GET --
TOKEN = await sealSession("test-secret-0123456789abcdef0123456789abcdef", { id: "u1", access_token: "tok123" });
{
  const noSession = await onRequestGet({
    request: new Request("https://x/api/economy?guild_id=123"),
    env: ENV,
  });
  check("GET: no session -> 401", noSession.status === 401);
  const noGuild = await onRequestGet({
    request: req("GET", "https://x/api/economy"),
    env: ENV,
  });
  check("GET: missing guild -> 400", noGuild.status === 400);
  const forbidden = await get("999");
  check("GET: unmanageable guild -> 403", forbidden.status === 403);
  const def = await get("123");
  check("GET: defaults when no row", def.status === 200 &&
    def.data.economy_games.work_jobs.length === 4 &&
    def.data.economy_games.work_jobs[0].id === "delivery" &&
    def.data.economy_games.work_jobs[0].name === "送外賣");
  check("GET: defaults carry min_bet 10, no max_bet (cap is half the balance)",
    def.data.economy_games.min_bet === 10 &&
    !("max_bet" in def.data.economy_games));
}

// -- HTTP: GET with a stored legacy row (incl. a stale max_bet value) --
{
  db.set("123", {
    guild_id: "123",
    min_bet: 25,
    max_bet: 5000, // legacy column value: must never surface again
    work_jobs: JSON.stringify([
      { name: "送外賣", success_prob: 10, pay_min: 1, pay_max: 2 },
      { name: "自訂工作", success_prob: 50, pay_min: 10, pay_max: 20 },
    ]),
  });
  const res = await get("123");
  check("GET legacy row: min_bet round-trips", res.data.economy_games.min_bet === 25);
  check("GET legacy row: stale max_bet never surfaces",
    !("max_bet" in res.data.economy_games) &&
    !JSON.stringify(res.data).includes("max_bet"));
}

// -- HTTP: GET with a stored legacy row --
{
  db.set("123", {
    guild_id: "123",
    work_jobs: JSON.stringify([
      { name: "送外賣", success_prob: 10, pay_min: 1, pay_max: 2 },
      { name: "自訂工作", success_prob: 50, pay_min: 10, pay_max: 20 },
    ]),
  });
  const res = await get("123");
  const jobs = res.data.economy_games.work_jobs;
  check("GET legacy row: matched numbers kept", res.status === 200 &&
    jobs.find((j) => j.id === "delivery").success_prob === 10);
  check("GET legacy row: custom name never shown", !JSON.stringify(res.data).includes("自訂工作"));
  check("GET legacy row: still 4 built-in jobs", jobs.length === 4);
}

// -- HTTP: POST validation (400, zero Turso writes) --
{
  const before = tursoCalls;
  const badName = await post({ guild_id: "123", economy_games: { work_jobs: [
    { id: "delivery", name: "外賣", success_prob: 90, pay_min: 50, pay_max: 500 },
  ] } });
  check("POST: name field -> 400", badName.status === 400);
  const badId = await post({ guild_id: "123", economy_games: { work_jobs: [
    { id: "nope", success_prob: 90, pay_min: 50, pay_max: 500 },
  ] } });
  check("POST: unknown id -> 400", badId.status === 400);
  const badNum = await post({ guild_id: "123", economy_games: { work_jobs: [
    { id: "delivery", success_prob: 101, pay_min: 50, pay_max: 500 },
  ] } });
  check("POST: bad number -> 400", badNum.status === 400);
  const badMax = await post({ guild_id: "123", economy_games: { work_jobs: [
    { id: "delivery", success_prob: 90, pay_min: 500, pay_max: 50 },
  ] } });
  check("POST: pay_max < pay_min -> 400", badMax.status === 400);
  check("POST: invalid posts wrote nothing to Turso", tursoCalls === before);
}

// -- HTTP: POST max_bet is gone (ignored, never stored); min_bet intact --
{
  const res = await post({ guild_id: "123", economy_games: { max_bet: 5000, min_bet: 25 } });
  check("POST: max_bet supplied -> still 200 (ignored, not rejected)", res.status === 200,
    JSON.stringify(res.data).slice(0, 200));
  check("POST: max_bet absent from response", !("max_bet" in res.data.economy_games));
  check("POST: min_bet stored", res.data.economy_games.min_bet === 25);
  const stored = db.get("123");
  check("POST: max_bet never stored", stored && !("max_bet" in stored));
  check("POST: min_bet stored in row", stored && stored.min_bet === 25);
  const badMinZero = await post({ guild_id: "123", economy_games: { min_bet: 0 } });
  check("POST: min_bet 0 -> 400", badMinZero.status === 400);
  const badMinStr = await post({ guild_id: "123", economy_games: { min_bet: "abc" } });
  check("POST: min_bet non-integer -> 400", badMinStr.status === 400);
  const after = await get("123");
  check("GET after max_bet post: min_bet round-trips, still no max_bet",
    after.data.economy_games.min_bet === 25 && !("max_bet" in after.data.economy_games));
}

// -- HTTP: POST valid partial merge + canonical storage --
{
  // seed a stored row with non-default numbers for coding
  db.set("123", {
    guild_id: "123",
    work_jobs: JSON.stringify([
      { id: "delivery", success_prob: 90, pay_min: 50, pay_max: 500 },
      { id: "coding", success_prob: 20, pay_min: 5, pay_max: 6 },
      { id: "cleaning", success_prob: 90, pay_min: 50, pay_max: 500 },
      { id: "video", success_prob: 90, pay_min: 50, pay_max: 500 },
    ]),
  });
  const res = await post({ guild_id: "123", economy_games: { work_jobs: [
    { id: "delivery", success_prob: 10, pay_min: 1, pay_max: 2 },
  ] } });
  check("POST partial: 200", res.status === 200, JSON.stringify(res.data).slice(0, 200));
  const jobs = res.data.economy_games.work_jobs;
  check("POST partial: overridden job updated", jobs.find((j) => j.id === "delivery").success_prob === 10);
  check("POST partial: untouched job keeps stored numbers", jobs.find((j) => j.id === "coding").success_prob === 20);
  check("POST partial: response jobs carry names", jobs[0].name === "送外賣" && jobs[0].name_en === "Food delivery");
  const stored = JSON.parse(db.get("123").work_jobs);
  check("POST: stored form is canonical (no names)", stored.every((j) => !("name" in j) && !("name_en" in j)));
  check("POST: stored form has all 4 ids", eq(stored.map((j) => j.id), WORK_JOB_IDS));
  // GET after POST round-trips
  const after = await get("123");
  check("GET after POST: numbers round-trip", after.data.economy_games.work_jobs
    .find((j) => j.id === "delivery").success_prob === 10);
}

// -- HTTP: rob range structure (percent default 33-50 / fixed range) --
{
  db.delete("123");
  const def = await get("123");
  const g = def.data.economy_games;
  check("GET rob defaults: steal victim 33-50, fail robber 10-20",
    g.rob_steal_mode === "victim_percent" && g.rob_steal_percent_min === 33 &&
    g.rob_steal_percent_max === 50 && g.rob_steal_fixed_min === 50 &&
    g.rob_steal_fixed_max === 500 && g.rob_success_chance === 33 &&
    g.rob_steal_robber_percent_min === 33 && g.rob_steal_robber_percent_max === 50 &&
    g.rob_fail_mode === "robber_percent" &&
    g.rob_fail_robber_percent_min === 10 && g.rob_fail_robber_percent_max === 20 &&
    g.rob_fail_fixed_min === 50 && g.rob_fail_fixed_max === 150 &&
    g.rob_fail_victim_percent_min === 10 && g.rob_fail_victim_percent_max === 20 &&
    g.rob_fail_penalty === 100);
  check("GET rob defaults: legacy fields absent",
    !("rob_steal_percent" in g) && !("rob_steal_max" in g) && !("rob_steal_fixed" in g));
  // legacy row (old low defaults stored) reads as the new default
  db.set("123", { guild_id: "123", rob_steal_percent: 20, rob_steal_max: 500, rob_steal_fixed: 50 });
  const legacy = await get("123");
  check("GET legacy rob row: new 33-50 default, legacy ignored",
    legacy.data.economy_games.rob_steal_percent_min === 33 &&
    legacy.data.economy_games.rob_steal_percent_max === 50 &&
    !("rob_steal_percent" in legacy.data.economy_games));
  // switch to fixed mode with a custom range
  const fixed = await post({ guild_id: "123", economy_games: {
    rob_steal_mode: "fixed", rob_steal_fixed_min: 100, rob_steal_fixed_max: 300 } });
  check("POST rob fixed mode: 200 + round-trips", fixed.status === 200 &&
    fixed.data.economy_games.rob_steal_mode === "fixed" &&
    fixed.data.economy_games.rob_steal_fixed_min === 100 &&
    fixed.data.economy_games.rob_steal_fixed_max === 300,
    JSON.stringify(fixed.data).slice(0, 200));
  check("POST rob fixed mode: stored in row",
    db.get("123").rob_steal_mode === "fixed" && db.get("123").rob_steal_fixed_max === 300);
  // invalid values are rejected with 400 and write nothing
  const badMode = await post({ guild_id: "123", economy_games: { rob_steal_mode: "bogus" } });
  check("POST rob: bad mode -> 400", badMode.status === 400);
  const badPct = await post({ guild_id: "123", economy_games: { rob_steal_percent_max: 101 } });
  check("POST rob: percent > 100 -> 400", badPct.status === 400);
  const badFixed = await post({ guild_id: "123", economy_games: { rob_steal_fixed_min: -1 } });
  check("POST rob: negative fixed -> 400", badFixed.status === 400);
  const badOrder = await post({ guild_id: "123", economy_games: {
    rob_steal_percent_min: 60, rob_steal_percent_max: 40 } });
  check("POST rob: percent min > max -> 400", badOrder.status === 400);
  const badPartial = await post({ guild_id: "123", economy_games: { rob_steal_fixed_min: 9999 } });
  check("POST rob: partial min above stored max -> 400", badPartial.status === 400);
  const after = await get("123");
  check("POST rob: rejected posts kept stored fixed range",
    after.data.economy_games.rob_steal_fixed_min === 100 &&
    after.data.economy_games.rob_steal_fixed_max === 300);
  // legacy fields in a POST are ignored, never stored
  const legacyPost = await post({ guild_id: "123", economy_games: {
    rob_steal_percent: 20, rob_steal_max: 500, rob_steal_fixed: 50 } });
  check("POST rob: legacy fields ignored (200, absent)",
    legacyPost.status === 200 && !("rob_steal_percent" in legacyPost.data.economy_games) &&
    !("rob_steal_percent" in db.get("123")));
}

// -- HTTP: rob fail floating + three modes + migration --
{
  // customized legacy penalty, fail columns never stored -> fixed min=max
  db.set("123", { guild_id: "123", rob_fail_penalty: 250 });
  const mig = await get("123");
  check("GET legacy penalty 250: migrates to fail fixed 250-250",
    mig.data.economy_games.rob_fail_mode === "fixed" &&
    mig.data.economy_games.rob_fail_fixed_min === 250 &&
    mig.data.economy_games.rob_fail_fixed_max === 250);
  // default legacy penalty -> new floating default
  db.set("123", { guild_id: "123", rob_fail_penalty: 100 });
  const migDef = await get("123");
  check("GET legacy penalty 100: new robber_percent 10-20 default",
    migDef.data.economy_games.rob_fail_mode === "robber_percent" &&
    migDef.data.economy_games.rob_fail_robber_percent_min === 10 &&
    migDef.data.economy_games.rob_fail_robber_percent_max === 20);
  // legacy steal mode "percent" reads as victim_percent, range preserved
  db.set("123", { guild_id: "123", rob_steal_mode: "percent",
    rob_steal_percent_min: 20, rob_steal_percent_max: 40 });
  const legMode = await get("123");
  check("GET legacy steal percent: victim_percent 20-40 preserved",
    legMode.data.economy_games.rob_steal_mode === "victim_percent" &&
    legMode.data.economy_games.rob_steal_percent_min === 20 &&
    legMode.data.economy_games.rob_steal_percent_max === 40);
  // set steal robber_percent + fail victim_percent in one save
  const modes = await post({ guild_id: "123", economy_games: {
    rob_steal_mode: "robber_percent",
    rob_steal_robber_percent_min: 5, rob_steal_robber_percent_max: 15,
    rob_fail_mode: "victim_percent",
    rob_fail_victim_percent_min: 3, rob_fail_victim_percent_max: 9 } });
  check("POST rob three modes: 200 + round-trips + stored",
    modes.status === 200 &&
    modes.data.economy_games.rob_steal_mode === "robber_percent" &&
    modes.data.economy_games.rob_steal_robber_percent_max === 15 &&
    modes.data.economy_games.rob_fail_mode === "victim_percent" &&
    modes.data.economy_games.rob_fail_victim_percent_min === 3 &&
    db.get("123").rob_fail_mode === "victim_percent" &&
    db.get("123").rob_steal_robber_percent_min === 5,
    JSON.stringify(modes.data).slice(0, 200));
  // legacy "percent" accepted on POST, stored canonical
  const legPost = await post({ guild_id: "123", economy_games: { rob_steal_mode: "percent" } });
  check("POST legacy percent: canonical victim_percent",
    legPost.status === 200 && legPost.data.economy_games.rob_steal_mode === "victim_percent");
  // fail fixed range + legacy penalty syncs to fixed min
  const failFixed = await post({ guild_id: "123", economy_games: {
    rob_fail_mode: "fixed", rob_fail_fixed_min: 200, rob_fail_fixed_max: 300 } });
  check("POST fail fixed 200-300: penalty column syncs to min",
    failFixed.status === 200 &&
    failFixed.data.economy_games.rob_fail_fixed_max === 300 &&
    db.get("123").rob_fail_penalty === 200);
  // invalid fail values -> 400, nothing written
  const badFailMode = await post({ guild_id: "123", economy_games: { rob_fail_mode: "bogus" } });
  check("POST fail: bad mode -> 400", badFailMode.status === 400);
  const badFailPct = await post({ guild_id: "123", economy_games: { rob_fail_robber_percent_max: 101 } });
  check("POST fail: percent > 100 -> 400", badFailPct.status === 400);
  const badFailFixed = await post({ guild_id: "123", economy_games: { rob_fail_fixed_min: -5 } });
  check("POST fail: negative fixed -> 400", badFailFixed.status === 400);
  const badFailOrder = await post({ guild_id: "123", economy_games: {
    rob_fail_victim_percent_min: 30, rob_fail_victim_percent_max: 10 } });
  check("POST fail: min > max -> 400", badFailOrder.status === 400);
  const badFailPartial = await post({ guild_id: "123", economy_games: { rob_fail_fixed_min: 9999 } });
  check("POST fail: partial min above stored max -> 400", badFailPartial.status === 400);
  const badStealRobber = await post({ guild_id: "123", economy_games: {
    rob_steal_robber_percent_min: 60, rob_steal_robber_percent_max: 40 } });
  check("POST steal robber percent min > max -> 400", badStealRobber.status === 400);
  const afterBad = await get("123");
  check("POST fail: rejected posts kept stored ranges",
    afterBad.data.economy_games.rob_fail_mode === "fixed" &&
    afterBad.data.economy_games.rob_fail_fixed_min === 200 &&
    afterBad.data.economy_games.rob_fail_fixed_max === 300);
  // legacy-only penalty POST converts to explicit fixed range
  const legPenalty = await post({ guild_id: "123", economy_games: { rob_fail_penalty: 777 } });
  check("POST legacy penalty only: fixed 777-777",
    legPenalty.status === 200 &&
    legPenalty.data.economy_games.rob_fail_mode === "fixed" &&
    legPenalty.data.economy_games.rob_fail_fixed_min === 777 &&
    legPenalty.data.economy_games.rob_fail_fixed_max === 777);
}

console.log(`economy api tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
