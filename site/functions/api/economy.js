import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  ensureSchema,
  tursoBatch,
  tursoExecute,
  syncMetaStatement,
} from "../_lib/turso.js";

async function requireSession(request, env) {
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET, raw);
  if (!session || !session.id) return null;
  return session;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/**
 * Fixed built-in /eco work jobs (4, content is NOT user-customizable:
 * custom job names involve complex language management, so only the
 * numbers per job are configurable). Stable ids; names are EN + Traditional
 * Chinese (zh-TW and zh-CN both show Traditional, same rule as /role
 * command description localization). The bot side (main.py
 * ECON_WORK_DEFAULT_JOBS) has the identical list. Per-job success_prob
 * 90 / pay 50-500 per the expansion spec.
 */
export const WORK_JOB_IDS = ["delivery", "coding", "cleaning", "video"];

export const DEFAULT_WORK_JOBS = [
  { id: "delivery", name: "送外賣", name_en: "Food delivery", success_prob: 90, pay_min: 50, pay_max: 500 },
  { id: "coding", name: "寫程式", name_en: "Programming", success_prob: 90, pay_min: 50, pay_max: 500 },
  { id: "cleaning", name: "打掃", name_en: "Cleaning", success_prob: 90, pay_min: 50, pay_max: 500 },
  { id: "video", name: "剪輯影片", name_en: "Video editing", success_prob: 90, pay_min: 50, pay_max: 500 },
];

function freshWorkJobs() {
  return DEFAULT_WORK_JOBS.map((j) => ({ ...j }));
}

/** Resolve a stored entry to a built-in job id: stable id, or a legacy
 *  name that exactly matches a built-in Traditional name (numbers are kept,
 *  the name itself is never displayed/used). Unknown -> null. */
function resolveWorkJobId(item) {
  if (!item || typeof item !== "object") return null;
  if (typeof item.id === "string" && WORK_JOB_IDS.includes(item.id)) return item.id;
  if (typeof item.name === "string") {
    const hit = DEFAULT_WORK_JOBS.find((j) => j.name === item.name.trim());
    if (hit) return hit.id;
  }
  return null;
}

/** Strip display names: stored form is numeric overrides per job id only. */
export function canonicalWorkJobs(jobs) {
  return jobs.map((j) => ({
    id: j.id,
    success_prob: j.success_prob,
    pay_min: j.pay_min,
    pay_max: j.pay_max,
  }));
}

/** Full enriched list (built-in order, with localized names) from a
 *  canonical/partial list. Missing jobs fall back to defaults. */
export function enrichWorkJobs(jobs) {
  const byId = new Map((jobs || []).map((j) => [j.id, j]));
  return DEFAULT_WORK_JOBS.map((d) => {
    const o = byId.get(d.id);
    return {
      id: d.id,
      name: d.name,
      name_en: d.name_en,
      success_prob: o ? o.success_prob : d.success_prob,
      pay_min: o ? o.pay_min : d.pay_min,
      pay_max: o ? o.pay_max : d.pay_max,
    };
  });
}

/** Merge a partial canonical override list into a full enriched list
 *  (built-in order). Unknown ids in overrides are dropped. */
export function mergeWorkJobs(base, overrides) {
  const out = enrichWorkJobs(base);
  for (const o of overrides || []) {
    const hit = out.find((j) => j.id === o.id);
    if (!hit) continue;
    hit.success_prob = o.success_prob;
    hit.pay_min = o.pay_min;
    hit.pay_max = o.pay_max;
  }
  return out;
}

export const ECONOMY_GAMES_DEFAULTS = {
  slots_enabled: true,
  rps_enabled: true,
  dice_enabled: true,
  eco_daily_enabled: true,
  eco_work_enabled: true,
  eco_pay_enabled: true,
  eco_rob_enabled: true,
  eco_balance_enabled: true,
  min_bet: 10,
  cooldown_seconds: 5,
  // Verified against main.py ecodaily: balance=bal + 100 (not 500).
  daily_amount: 100,
  work_jobs: freshWorkJobs(),
  // Rob success/fail share one floating-range structure. Each side picks
  // a mode: "fixed" (random fixed_min..fixed_max amount),
  // "robber_percent" (random % of the robber's balance), or
  // "victim_percent" (random % of the victim's balance; legacy stored
  // "percent" means victim_percent and rob_steal_percent_* is its range).
  // Success defaults to victim 33-50 (1/3 to 1/2); fail defaults to
  // robber 10-20. Steal is capped at the victim's balance, penalty at
  // the robber's. Legacy rob_fail_penalty only drives migration: when
  // rob_fail_mode was never stored and the penalty was customized
  // (!= 100) it becomes fixed min=max=penalty; otherwise new defaults.
  rob_success_chance: 33,
  rob_steal_mode: "victim_percent",
  rob_steal_percent_min: 33,
  rob_steal_percent_max: 50,
  rob_steal_robber_percent_min: 33,
  rob_steal_robber_percent_max: 50,
  rob_steal_fixed_min: 50,
  rob_steal_fixed_max: 500,
  rob_fail_mode: "robber_percent",
  rob_fail_fixed_min: 50,
  rob_fail_fixed_max: 150,
  rob_fail_robber_percent_min: 10,
  rob_fail_robber_percent_max: 20,
  rob_fail_victim_percent_min: 10,
  rob_fail_victim_percent_max: 20,
  rob_fail_penalty: 100,
};

/** Fresh deep copy of the defaults (work_jobs is an array — never shared). */
function freshDefaults() {
  return { ...ECONOMY_GAMES_DEFAULTS, work_jobs: freshWorkJobs() };
}

/**
 * Turso direct — economy mini-games + /eco command settings, shared schema
 * with the bot:
 * - settings live in the economy_games table (guild_id PK). Game toggles
 *   (slots/rps/dice), /eco command toggles (eco_daily/eco_work/eco_pay/
 *   eco_rob/eco_balance), min_bet, cooldown, daily_amount, work_jobs
 *   (JSON array of {id, success_prob, pay_min, pay_max} stored as TEXT;
 *   fixed built-in jobs only — names are derived, never stored), and rob_*
 *   configs. There is no max_bet setting: the maximum bet is always half
 *   of the player's balance (floor(balance / 2), enforced by the bot).
 *   Missing row/column =
 *   defaults (everything enabled, min_bet 10, cooldown 5, daily 100, 4 default jobs,
 *   rob success 33, percent range 33-50 / fixed range 50-500, fail penalty 100).
 * - sync_meta scope "economy_games" is touched on every dashboard save.
 * Gate order (mandatory, IDOR fix): session (401) -> guild_id present (400)
 * -> userCanManageGuild (403) BEFORE any Turso access.
 */
async function ensureEconomyGamesSchema(env) {
  return ensureSchema(env, "economy-games", [
    {
      sql:
        "CREATE TABLE IF NOT EXISTS economy_games (" +
        "guild_id TEXT PRIMARY KEY, " +
        "slots_enabled INTEGER DEFAULT 1, " +
        "rps_enabled INTEGER DEFAULT 1, " +
        "dice_enabled INTEGER DEFAULT 1, " +
        "eco_daily_enabled INTEGER DEFAULT 1, " +
        "eco_work_enabled INTEGER DEFAULT 1, " +
        "eco_pay_enabled INTEGER DEFAULT 1, " +
        "eco_rob_enabled INTEGER DEFAULT 1, " +
        "eco_balance_enabled INTEGER DEFAULT 1, " +
        "min_bet INTEGER DEFAULT 10, " +
        // max_bet 為 inert 欄位（上限一律 floor(balance/2)）；建表帶上它，
        // 避免 dashboard 先建表時 bot generic pull 因缺欄整表失敗
        "max_bet INTEGER DEFAULT 1000, " +
        "cooldown_seconds INTEGER DEFAULT 5, " +
        "daily_amount INTEGER DEFAULT 100, " +
        "work_jobs TEXT, " +
        "rob_success_chance INTEGER DEFAULT 33, " +
        "rob_steal_percent INTEGER DEFAULT 20, " +
        "rob_steal_max INTEGER DEFAULT 500, " +
        "rob_steal_fixed INTEGER DEFAULT 50, " +
        "rob_fail_penalty INTEGER DEFAULT 100, " +
        "rob_steal_mode TEXT DEFAULT 'victim_percent', " +
        "rob_steal_percent_min INTEGER DEFAULT 33, " +
        "rob_steal_percent_max INTEGER DEFAULT 50, " +
        "rob_steal_fixed_min INTEGER DEFAULT 50, " +
        "rob_steal_fixed_max INTEGER DEFAULT 500, " +
        "rob_steal_robber_percent_min INTEGER DEFAULT 33, " +
        "rob_steal_robber_percent_max INTEGER DEFAULT 50, " +
        "rob_fail_mode TEXT DEFAULT 'robber_percent', " +
        "rob_fail_fixed_min INTEGER DEFAULT 50, " +
        "rob_fail_fixed_max INTEGER DEFAULT 150, " +
        "rob_fail_robber_percent_min INTEGER DEFAULT 10, " +
        "rob_fail_robber_percent_max INTEGER DEFAULT 20, " +
        "rob_fail_victim_percent_min INTEGER DEFAULT 10, " +
        "rob_fail_victim_percent_max INTEGER DEFAULT 20)",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS sync_meta (" +
        "scope TEXT NOT NULL, " +
        "guild_id TEXT NOT NULL, " +
        "updated_at INTEGER NOT NULL, " +
        "source TEXT, " +
        "PRIMARY KEY (scope, guild_id))",
    },
  ], [
    "ALTER TABLE economy_games ADD COLUMN slots_enabled INTEGER DEFAULT 1",
    "ALTER TABLE economy_games ADD COLUMN rps_enabled INTEGER DEFAULT 1",
    "ALTER TABLE economy_games ADD COLUMN dice_enabled INTEGER DEFAULT 1",
    "ALTER TABLE economy_games ADD COLUMN eco_daily_enabled INTEGER DEFAULT 1",
    "ALTER TABLE economy_games ADD COLUMN eco_work_enabled INTEGER DEFAULT 1",
    "ALTER TABLE economy_games ADD COLUMN eco_pay_enabled INTEGER DEFAULT 1",
    "ALTER TABLE economy_games ADD COLUMN eco_rob_enabled INTEGER DEFAULT 1",
    "ALTER TABLE economy_games ADD COLUMN eco_balance_enabled INTEGER DEFAULT 1",
    "ALTER TABLE economy_games ADD COLUMN min_bet INTEGER DEFAULT 10",
    "ALTER TABLE economy_games ADD COLUMN max_bet INTEGER DEFAULT 1000",
    "ALTER TABLE economy_games ADD COLUMN cooldown_seconds INTEGER DEFAULT 5",
    "ALTER TABLE economy_games ADD COLUMN daily_amount INTEGER DEFAULT 100",
    "ALTER TABLE economy_games ADD COLUMN work_jobs TEXT",
    "ALTER TABLE economy_games ADD COLUMN rob_success_chance INTEGER DEFAULT 33",
    "ALTER TABLE economy_games ADD COLUMN rob_steal_percent INTEGER DEFAULT 20",
    "ALTER TABLE economy_games ADD COLUMN rob_steal_max INTEGER DEFAULT 500",
    "ALTER TABLE economy_games ADD COLUMN rob_steal_fixed INTEGER DEFAULT 50",
    "ALTER TABLE economy_games ADD COLUMN rob_fail_penalty INTEGER DEFAULT 100",
    "ALTER TABLE economy_games ADD COLUMN rob_steal_mode TEXT DEFAULT 'percent'",
    "ALTER TABLE economy_games ADD COLUMN rob_steal_percent_min INTEGER DEFAULT 33",
    "ALTER TABLE economy_games ADD COLUMN rob_steal_percent_max INTEGER DEFAULT 50",
    "ALTER TABLE economy_games ADD COLUMN rob_steal_fixed_min INTEGER DEFAULT 50",
    "ALTER TABLE economy_games ADD COLUMN rob_steal_fixed_max INTEGER DEFAULT 500",
    "ALTER TABLE economy_games ADD COLUMN rob_steal_robber_percent_min INTEGER DEFAULT 33",
    "ALTER TABLE economy_games ADD COLUMN rob_steal_robber_percent_max INTEGER DEFAULT 50",
    // Fail columns ALTER without defaults: NULL marks "never stored" so
    // normalize() can migrate a customized legacy rob_fail_penalty.
    "ALTER TABLE economy_games ADD COLUMN rob_fail_mode TEXT",
    "ALTER TABLE economy_games ADD COLUMN rob_fail_fixed_min INTEGER",
    "ALTER TABLE economy_games ADD COLUMN rob_fail_fixed_max INTEGER",
    "ALTER TABLE economy_games ADD COLUMN rob_fail_robber_percent_min INTEGER",
    "ALTER TABLE economy_games ADD COLUMN rob_fail_robber_percent_max INTEGER",
    "ALTER TABLE economy_games ADD COLUMN rob_fail_victim_percent_min INTEGER",
    "ALTER TABLE economy_games ADD COLUMN rob_fail_victim_percent_max INTEGER",
  ]);
}

function coerceBool(value) {
  if (value === true || value === 1 || value === "1" || value === "true") return true;
  if (value === false || value === 0 || value === "0" || value === "false") return false;
  return null;
}

/** Hard ceiling for every configurable coin amount (min_bet, daily_amount,
 *  work pay, rob fixed ranges / penalty). Defaults are <= 500; the cap only
 *  stops absurd / unsafe-integer values from being stored and later fed to
 *  bot balance math. Values above it are clamped, not rejected. */
export const ECONOMY_AMOUNT_MAX = 1_000_000_000;

function clampAmount(n) {
  return Math.min(n, ECONOMY_AMOUNT_MAX);
}

function coerceInt(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) ? value : null;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const n = parseInt(value.trim(), 10);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Strict work_jobs validation (POST). Returns { ok: true, value } with a
 * canonical partial list [{ id, success_prob, pay_min, pay_max }], or
 * { ok: false, message }. Jobs are fixed built-ins: only the numbers per
 * job id are configurable. Rules: array of 1..4 entries; each entry is an
 * object with a known job id (unique), success_prob integer 0..100,
 * pay_min / pay_max integers >= 0 (clamped to ECONOMY_AMOUNT_MAX),
 * pay_max >= pay_min. Any `name` /
 * `description` field or unknown id is rejected (400) — job content is
 * not customizable. Partial lists are allowed; missing jobs keep their
 * stored values (merged by the caller).
 */
export function validateWorkJobs(value) {
  if (!Array.isArray(value)) {
    return { ok: false, message: "work_jobs must be an array" };
  }
  if (value.length < 1) {
    return { ok: false, message: "work_jobs must have at least 1 job" };
  }
  if (value.length > WORK_JOB_IDS.length) {
    return { ok: false, message: "work_jobs must have at most 4 jobs" };
  }
  const seen = new Set();
  const jobs = [];
  for (let i = 0; i < value.length; i++) {
    const j = value[i];
    if (!j || typeof j !== "object" || Array.isArray(j)) {
      return { ok: false, message: "work_jobs[" + i + "] must be an object" };
    }
    if ("name" in j || "description" in j) {
      return {
        ok: false,
        message: "work_jobs[" + i + "].name is not configurable (jobs are fixed)",
      };
    }
    if (typeof j.id !== "string" || !WORK_JOB_IDS.includes(j.id)) {
      return { ok: false, message: "work_jobs[" + i + "].id must be a known job id" };
    }
    if (seen.has(j.id)) {
      return { ok: false, message: "work_jobs[" + i + "].id must be unique" };
    }
    seen.add(j.id);
    const sp = coerceInt(j.success_prob);
    if (sp === null || sp < 0 || sp > 100) {
      return {
        ok: false,
        message: "work_jobs[" + i + "].success_prob must be an integer between 0 and 100",
      };
    }
    const pmin = coerceInt(j.pay_min);
    if (pmin === null || pmin < 0) {
      return { ok: false, message: "work_jobs[" + i + "].pay_min must be an integer at least 0" };
    }
    const pmax = coerceInt(j.pay_max);
    if (pmax === null || pmax < 0) {
      return { ok: false, message: "work_jobs[" + i + "].pay_max must be an integer at least 0" };
    }
    if (pmax < pmin) {
      return { ok: false, message: "work_jobs[" + i + "].pay_max must be at least pay_min" };
    }
    jobs.push({ id: j.id, success_prob: sp, pay_min: clampAmount(pmin), pay_max: clampAmount(pmax) });
  }
  return { ok: true, value: jobs };
}

/** Lenient work_jobs parse for GET/merge: stored JSON string or array.
 *  Entries resolve by stable id, or by a legacy name exactly matching a
 *  built-in Traditional name (numbers kept, name never displayed/used);
 *  unknown ids / custom names are dropped. Numbers are clamped; invalid
 *  entries are skipped. Always returns the full enriched 4-job list, or
 *  null when the stored value is unparseable (caller falls back to
 *  defaults). */
export function parseWorkJobsLenient(value) {
  let arr = value;
  if (typeof value === "string") {
    try {
      arr = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(arr)) return null;
  const overrides = [];
  for (const item of arr) {
    const id = resolveWorkJobId(item);
    if (!id || !item || typeof item !== "object") continue;
    const sp = coerceInt(item.success_prob);
    const pmin = coerceInt(item.pay_min);
    const pmax = coerceInt(item.pay_max);
    if (sp === null || pmin === null || pmax === null) continue;
    overrides.push({
      id,
      success_prob: Math.max(0, Math.min(100, sp)),
      pay_min: clampAmount(Math.max(0, pmin)),
      pay_max: clampAmount(Math.max(Math.max(0, pmin), Math.max(0, pmax))),
    });
  }
  return mergeWorkJobs(freshWorkJobs(), overrides);
}

/** Lenient merge for GET: stored row over defaults, bad stored values fall back. */
function normalize(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  const d = ECONOMY_GAMES_DEFAULTS;
  const boolKeys = [
    "slots_enabled", "rps_enabled", "dice_enabled",
    "eco_daily_enabled", "eco_work_enabled", "eco_pay_enabled",
    "eco_rob_enabled", "eco_balance_enabled",
  ];
  const out = {};
  for (const key of boolKeys) {
    const b = coerceBool(o[key]);
    out[key] = b === null ? d[key] : b;
  }
  const minBet = coerceInt(o.min_bet);
  const cooldown = coerceInt(o.cooldown_seconds);
  const dailyAmount = coerceInt(o.daily_amount);
  const robChance = coerceInt(o.rob_success_chance);
  out.min_bet = minBet === null || minBet < 1 ? d.min_bet : clampAmount(minBet);
  out.cooldown_seconds =
    cooldown === null || cooldown < 0 || cooldown > 3600 ? d.cooldown_seconds : cooldown;
  out.daily_amount = dailyAmount === null || dailyAmount < 0 ? d.daily_amount : clampAmount(dailyAmount);
  out.work_jobs = parseWorkJobsLenient(o.work_jobs) || freshWorkJobs();
  out.rob_success_chance =
    robChance === null || robChance < 0 || robChance > 100
      ? d.rob_success_chance
      : robChance;
  // Rob ranges (lenient GET): modes fixed/robber_percent/victim_percent
  // (legacy "percent" = victim_percent), percents clamped 0..100, fixed
  // amounts clamped >= 0, min > max swapped. Legacy steal columns are
  // ignored entirely. Fail migration: rob_fail_mode never stored (NULL)
  // + customized legacy penalty (!= 100) -> fixed min=max=penalty.
  const robMode = (value, fallback) => {
    let m = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (m === "percent") m = "victim_percent";
    return ["fixed", "robber_percent", "victim_percent"].includes(m) ? m : fallback;
  };
  const robRange = (minKey, maxKey, percent) => {
    const rawMin = coerceInt(o[minKey]);
    const rawMax = coerceInt(o[maxKey]);
    let lo = rawMin === null ? d[minKey] : rawMin;
    let hi = rawMax === null ? d[maxKey] : rawMax;
    if (percent) {
      lo = Math.max(0, Math.min(100, lo));
      hi = Math.max(0, Math.min(100, hi));
    } else {
      lo = clampAmount(Math.max(0, lo));
      hi = clampAmount(Math.max(0, hi));
    }
    out[minKey] = Math.min(lo, hi);
    out[maxKey] = Math.max(lo, hi);
  };
  out.rob_steal_mode = robMode(o.rob_steal_mode, d.rob_steal_mode);
  robRange("rob_steal_percent_min", "rob_steal_percent_max", true);
  robRange("rob_steal_robber_percent_min", "rob_steal_robber_percent_max", true);
  robRange("rob_steal_fixed_min", "rob_steal_fixed_max", false);
  const robPenalty = coerceInt(o.rob_fail_penalty);
  const penalty = robPenalty === null || robPenalty < 0 ? d.rob_fail_penalty : clampAmount(robPenalty);
  const failModeStored =
    typeof o.rob_fail_mode === "string" && o.rob_fail_mode.trim() !== "";
  if (!failModeStored && penalty !== 100) {
    out.rob_fail_mode = "fixed";
    out.rob_fail_fixed_min = penalty;
    out.rob_fail_fixed_max = penalty;
  } else {
    out.rob_fail_mode = robMode(o.rob_fail_mode, d.rob_fail_mode);
    robRange("rob_fail_fixed_min", "rob_fail_fixed_max", false);
  }
  robRange("rob_fail_robber_percent_min", "rob_fail_robber_percent_max", true);
  robRange("rob_fail_victim_percent_min", "rob_fail_victim_percent_max", true);
  // Keep the legacy column in sync for the pre-deploy bot: fixed mode
  // exposes its min as the old fixed penalty; other modes keep the
  // stored penalty until the new bot is deployed.
  out.rob_fail_penalty = out.rob_fail_mode === "fixed" ? out.rob_fail_fixed_min : penalty;
  return out;
}

/**
 * Strict validation for POST. Only fields present in `incoming` are checked;
 * absent fields keep their previous value. Returns { ok, value } on success
 * or { ok: false, error, message } — caller returns 400 and writes nothing.
 * Rules: booleans coerced (true/false, 1/0, "1"/"0", "true"/"false");
 * min_bet integer >= 1 (the maximum bet is always half the player's
 * balance, so there is no max_bet field to validate — a supplied max_bet
 * is ignored, never stored); cooldown_seconds integer
 * 0..3600; daily_amount integer >= 0; work_jobs array of 1..4 entries
 * (known job id, success_prob 0..100, pay_min/pay_max integers >= 0,
 * pay_max >= pay_min; name/description fields are rejected);
 * rob_success_chance and every rob_*_percent_min/max integer 0..100;
 * every rob_*_fixed_min/max and legacy rob_fail_penalty integer >= 0;
 * rob_steal_mode / rob_fail_mode "fixed", "robber_percent" or
 * "victim_percent" (steal also accepts legacy "percent" = victim).
 * Legacy rob_steal_percent / rob_steal_max / rob_steal_fixed are ignored,
 * never stored. Range order (min <= max) is checked on the merged result
 * in onRequestPost. Non-integers (e.g. 10.5, "abc") are rejected.
 */
function validatePresent(incoming) {
  const o = incoming && typeof incoming === "object" ? incoming : {};
  const value = {};
  for (const key of [
    "slots_enabled", "rps_enabled", "dice_enabled",
    "eco_daily_enabled", "eco_work_enabled", "eco_pay_enabled",
    "eco_rob_enabled", "eco_balance_enabled",
  ]) {
    if (o[key] !== undefined) {
      const b = coerceBool(o[key]);
      if (b === null) {
        return { ok: false, error: "invalid_economy_games", message: key + " must be a boolean" };
      }
      value[key] = b;
    }
  }
  for (const key of ["min_bet", "cooldown_seconds"]) {
    if (o[key] !== undefined) {
      const n = coerceInt(o[key]);
      if (n === null) {
        return { ok: false, error: "invalid_economy_games", message: key + " must be an integer" };
      }
      value[key] = n;
    }
  }
  if (value.min_bet !== undefined) value.min_bet = clampAmount(value.min_bet);
  if (value.min_bet !== undefined && value.min_bet < 1) {
    return { ok: false, error: "invalid_economy_games", message: "min_bet must be at least 1" };
  }
  if (
    value.cooldown_seconds !== undefined &&
    (value.cooldown_seconds < 0 || value.cooldown_seconds > 3600)
  ) {
    return {
      ok: false,
      error: "invalid_economy_games",
      message: "cooldown_seconds must be between 0 and 3600",
    };
  }
  if (o.daily_amount !== undefined) {
    const n = coerceInt(o.daily_amount);
    if (n === null) {
      return { ok: false, error: "invalid_economy_games", message: "daily_amount must be an integer" };
    }
    if (n < 0) {
      return { ok: false, error: "invalid_economy_games", message: "daily_amount must be at least 0" };
    }
    value.daily_amount = clampAmount(n);
  }
  if (o.work_jobs !== undefined) {
    const checked = validateWorkJobs(o.work_jobs);
    if (!checked.ok) {
      return { ok: false, error: "invalid_economy_games", message: checked.message };
    }
    value.work_jobs = checked.value;
  }
  for (const key of ["rob_steal_mode", "rob_fail_mode"]) {
    if (o[key] !== undefined) {
      let mode =
        typeof o[key] === "string" ? o[key].trim().toLowerCase() : "";
      if (key === "rob_steal_mode" && mode === "percent") mode = "victim_percent";
      if (!["fixed", "robber_percent", "victim_percent"].includes(mode)) {
        return {
          ok: false,
          error: "invalid_economy_games",
          message: key + ' must be "fixed", "robber_percent" or "victim_percent"',
        };
      }
      value[key] = mode;
    }
  }
  for (const key of [
    "rob_success_chance",
    "rob_steal_percent_min", "rob_steal_percent_max",
    "rob_steal_robber_percent_min", "rob_steal_robber_percent_max",
    "rob_fail_robber_percent_min", "rob_fail_robber_percent_max",
    "rob_fail_victim_percent_min", "rob_fail_victim_percent_max",
  ]) {
    if (o[key] !== undefined) {
      const n = coerceInt(o[key]);
      if (n === null) {
        return { ok: false, error: "invalid_economy_games", message: key + " must be an integer" };
      }
      if (n < 0 || n > 100) {
        return {
          ok: false,
          error: "invalid_economy_games",
          message: key + " must be between 0 and 100",
        };
      }
      value[key] = n;
    }
  }
  for (const key of [
    "rob_steal_fixed_min", "rob_steal_fixed_max",
    "rob_fail_fixed_min", "rob_fail_fixed_max", "rob_fail_penalty",
  ]) {
    if (o[key] !== undefined) {
      const n = coerceInt(o[key]);
      if (n === null) {
        return { ok: false, error: "invalid_economy_games", message: key + " must be an integer" };
      }
      if (n < 0) {
        return { ok: false, error: "invalid_economy_games", message: key + " must be at least 0" };
      }
      value[key] = clampAmount(n);
    }
  }
  // Legacy-only penalty update (old client, no fail fields): convert to
  // an explicit fixed range so the value is not lost in the new structure.
  if (
    value.rob_fail_penalty !== undefined &&
    value.rob_fail_mode === undefined &&
    value.rob_fail_fixed_min === undefined &&
    value.rob_fail_fixed_max === undefined
  ) {
    value.rob_fail_mode = "fixed";
    value.rob_fail_fixed_min = value.rob_fail_penalty;
    value.rob_fail_fixed_max = value.rob_fail_penalty;
  }
  return { ok: true, value };
}

const ECONOMY_GAMES_COLUMNS = [
  "slots_enabled", "rps_enabled", "dice_enabled",
  "eco_daily_enabled", "eco_work_enabled", "eco_pay_enabled",
  "eco_rob_enabled", "eco_balance_enabled",
  "min_bet", "cooldown_seconds",
  "daily_amount", "work_jobs",
  "rob_success_chance", "rob_steal_mode",
  "rob_steal_percent_min", "rob_steal_percent_max",
  "rob_steal_robber_percent_min", "rob_steal_robber_percent_max",
  "rob_steal_fixed_min", "rob_steal_fixed_max",
  "rob_fail_mode", "rob_fail_fixed_min", "rob_fail_fixed_max",
  "rob_fail_robber_percent_min", "rob_fail_robber_percent_max",
  "rob_fail_victim_percent_min", "rob_fail_victim_percent_max",
  "rob_fail_penalty",
];

async function loadEconomyGamesRow(env, guildId) {
  const r = await tursoExecute(
    env,
    "SELECT " + ECONOMY_GAMES_COLUMNS.join(", ") + " FROM economy_games WHERE guild_id = ?",
    [String(guildId)]
  );
  const row = r.rows && r.rows[0];
  if (!row) return freshDefaults();
  const cols = r.columns || [];
  const get = (name, idx) =>
    Array.isArray(row) ? (cols.indexOf(name) >= 0 ? row[cols.indexOf(name)] : row[idx]) : row[name];
  const raw = {};
  ECONOMY_GAMES_COLUMNS.forEach((name, idx) => {
    raw[name] = get(name, idx);
  });
  return normalize(raw);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const guildId = (url.searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

  if (!tursoConfigured(env)) {
    return json({
      ok: true,
      guild_id: guildId,
      economy_games: freshDefaults(),
      warning: "no_turso",
      source: "empty",
    });
  }

  try {
    await ensureEconomyGamesSchema(env);
    const row = await loadEconomyGamesRow(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      economy_games: row,
      source: "turso",
    });
  } catch (e) {
    return json({ error: "turso_read_failed" }, 500);
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  let body;
  try {
    body = await request.json();
    // JSON null / array / scalar is not a valid request object: body.xxx
    // would throw (500) instead of the bad_json 400 below.
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("bad_json");
  } catch {
    return json({ error: "bad_json" }, 400);
  }

  const guildId = String(body.guild_id || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

  if (!tursoConfigured(env)) {
    return json(
      { error: "no_turso", message: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing" },
      500
    );
  }

  // Validate every supplied field before any Turso access: invalid input
  // returns 400 and writes nothing.
  const incoming =
    body.economy_games && typeof body.economy_games === "object" ? body.economy_games : body;
  const checked = validatePresent(incoming);
  if (!checked.ok) {
    return json({ error: checked.error, message: checked.message }, 400);
  }

  try {
    await ensureEconomyGamesSchema(env);
    const prev = await loadEconomyGamesRow(env, guildId);
    const merged = { ...prev, ...checked.value };
    if (checked.value.work_jobs !== undefined) {
      // Partial job updates merge into the stored full list by id;
      // missing jobs keep their stored numbers.
      merged.work_jobs = mergeWorkJobs(prev.work_jobs, checked.value.work_jobs);
    }
    // Range order is validated on the merged result so a partial update
    // (e.g. only percent_min above the stored percent_max) is rejected
    // with 400 and writes nothing, instead of being silently swapped.
    for (const [minKey, maxKey] of [
      ["rob_steal_percent_min", "rob_steal_percent_max"],
      ["rob_steal_robber_percent_min", "rob_steal_robber_percent_max"],
      ["rob_steal_fixed_min", "rob_steal_fixed_max"],
      ["rob_fail_fixed_min", "rob_fail_fixed_max"],
      ["rob_fail_robber_percent_min", "rob_fail_robber_percent_max"],
      ["rob_fail_victim_percent_min", "rob_fail_victim_percent_max"],
    ]) {
      if (merged[minKey] > merged[maxKey]) {
        return json(
          {
            error: "invalid_economy_games",
            message: minKey + " must be at most " + maxKey,
          },
          400
        );
      }
    }
    const next = normalize(merged);

    const gid = String(guildId);
    await tursoBatch(env, [
      {
        sql:
          "INSERT INTO economy_games (guild_id, " + ECONOMY_GAMES_COLUMNS.join(", ") + ") " +
          "VALUES (" + ECONOMY_GAMES_COLUMNS.map(() => "?").join(", ") + ", ?) " +
          "ON CONFLICT(guild_id) DO UPDATE SET " +
          ECONOMY_GAMES_COLUMNS.map((c) => c + " = excluded." + c).join(", "),
        args: [
          gid,
          next.slots_enabled ? 1 : 0,
          next.rps_enabled ? 1 : 0,
          next.dice_enabled ? 1 : 0,
          next.eco_daily_enabled ? 1 : 0,
          next.eco_work_enabled ? 1 : 0,
          next.eco_pay_enabled ? 1 : 0,
          next.eco_rob_enabled ? 1 : 0,
          next.eco_balance_enabled ? 1 : 0,
          next.min_bet,
          next.cooldown_seconds,
          next.daily_amount,
          JSON.stringify(canonicalWorkJobs(next.work_jobs)),
          next.rob_success_chance,
          next.rob_steal_mode,
          next.rob_steal_percent_min,
          next.rob_steal_percent_max,
          next.rob_steal_robber_percent_min,
          next.rob_steal_robber_percent_max,
          next.rob_steal_fixed_min,
          next.rob_steal_fixed_max,
          next.rob_fail_mode,
          next.rob_fail_fixed_min,
          next.rob_fail_fixed_max,
          next.rob_fail_robber_percent_min,
          next.rob_fail_robber_percent_max,
          next.rob_fail_victim_percent_min,
          next.rob_fail_victim_percent_max,
          next.rob_fail_penalty,
        ],
      },
      syncMetaStatement("economy_games", gid, "dashboard"),
    ]);

    return json({
      ok: true,
      guild_id: guildId,
      economy_games: next,
      source: "turso",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "turso_write_failed" }, 500);
  }
}
