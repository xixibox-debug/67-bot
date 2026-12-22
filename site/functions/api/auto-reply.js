import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  ensureSchema,
  tursoBatch,
  tursoExecute,
  readFeatureToggle,
  readSyncVersion,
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
 * Schema aligned with bot main.py:
 * - auto_replies: id, guild_id, keyword, mode ("reply"|"send"), responses (JSON [{t,w}]), enabled
 * - coin_payments: 扣款佇列（kind='autoreply67_off'），bot fastpull 處理後回寫 status
 * - coin_prices: bot 每 120 秒寫入當月價格（12 × max(3, 近30日領取人數)）
 * Dashboard is source of truth for rules; bot fast-pulls on sync_meta(scope='auto_reply_rules').
 * feature_toggles.feature = "autoreply67" = built-in "67" reply（關閉要扣 Server Coin，走 coin_payments）。
 */
async function ensureAutoReplySchema(env) {
  return ensureSchema(env, "auto-reply", [
    {
      sql:
        "CREATE TABLE IF NOT EXISTS auto_replies (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
        "guild_id TEXT NOT NULL, " +
        "keyword TEXT NOT NULL, " +
        "mode TEXT DEFAULT 'reply', " +
        "responses TEXT DEFAULT '[]', " +
        "enabled INTEGER DEFAULT 1)",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS sync_meta (" +
        "scope TEXT NOT NULL, guild_id TEXT NOT NULL, " +
        "updated_at INTEGER NOT NULL, source TEXT, " +
        "PRIMARY KEY (scope, guild_id))",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS coin_payments (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, " +
        "kind TEXT DEFAULT 'autoreply67_off', amount INTEGER DEFAULT 0, " +
        "status TEXT DEFAULT 'pending', note TEXT DEFAULT '', " +
        "created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0)",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS coin_prices (" +
        "guild_id TEXT PRIMARY KEY, price INTEGER DEFAULT 0, " +
        "claimers INTEGER DEFAULT 0, balance INTEGER DEFAULT 0, " +
        "updated_at INTEGER DEFAULT 0)",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS paid_features (" +
        "guild_id TEXT NOT NULL, feature TEXT NOT NULL, " +
        "expires_at INTEGER DEFAULT 0, " +
        "PRIMARY KEY (guild_id, feature))",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS feature_toggles (" +
        "guild_id TEXT NOT NULL, " +
        "feature TEXT NOT NULL, " +
        "enabled INTEGER DEFAULT 0, " +
        "PRIMARY KEY (guild_id, feature))",
    },
  ], [
    "ALTER TABLE coin_prices ADD COLUMN balance INTEGER DEFAULT 0",
    "ALTER TABLE paid_features ADD COLUMN expires_at INTEGER DEFAULT 0",
  ]);
}

function parseResponses(raw, maxItems) {
  let v = [];
  try {
    v = JSON.parse(raw || "[]");
  } catch (_) {
    v = [];
  }
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => {
      if (x && typeof x === "object") {
        const t = String(x.t || "").trim().slice(0, 500);
        let w = Number(x.w);
        if (!isFinite(w) || w <= 0) w = 1;
        return { t, w };
      }
      return { t: String(x || "").trim().slice(0, 500), w: 1 };
    })
    .filter((x) => x.t)
    .slice(0, maxItems || 50);
}

function normalizeRules(list) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(list) ? list : []) {
    const keyword = String(r.keyword || "").trim().slice(0, 100);
    const mode = String(r.mode) === "send" ? "send" : "reply";
    const enabled = r.enabled === false || r.enabled === 0 || r.enabled === "0" ? 0 : 1;
    const responses = normalizeResponses(r.responses);
    if (!keyword || !responses.length) continue;
    const key = keyword.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ keyword, mode, enabled, responses });
  }
  return out;
}

function normalizeResponses(list) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    const t = String(x && typeof x === "object" ? x.t : x || "")
      .trim()
      .slice(0, 500);
    if (!t) continue;
    let w = Number(x && typeof x === "object" ? x.w : 1);
    if (!isFinite(w) || w <= 0) w = 1;
    out.push({ t, w });
  }
  return out.slice(0, 50);
}

async function readPrice(env, gid) {
  try {
    const r = await tursoExecute(
      env,
      "SELECT price, claimers, balance FROM coin_prices WHERE guild_id = ?",
      [gid]
    );
    const cols = r.columns || [];
    const pi = cols.indexOf("price");
    const ci = cols.indexOf("claimers");
    const bi = cols.indexOf("balance");
    const row = (r.rows || [])[0];
    if (!row) return { price: 0, claimers: 0, balance: 0 };
    return {
      price: Number(row[pi] ?? 0) || 0,
      claimers: Number(row[ci] ?? 0) || 0,
      balance: Number(row[bi] ?? 0) || 0,
    };
  } catch (_) {
    return { price: 0, claimers: 0, balance: 0 };
  }
}

async function readPaidUntil(env, gid) {
  try {
    const r = await tursoExecute(
      env,
      "SELECT expires_at FROM paid_features WHERE guild_id = ? AND feature = 'autoreply67_off'",
      [gid]
    );
    const row = (r.rows || [])[0];
    if (!row) return 0;
    return Number(row[0] ?? 0) || 0;
  } catch (_) {
    return 0;
  }
}

async function readPayments(env, gid, limit) {
  try {
    const r = await tursoExecute(
      env,
      "SELECT id, status, amount, note, updated_at FROM coin_payments " +
        "WHERE guild_id = ? AND kind = 'autoreply67_off' ORDER BY id DESC LIMIT ?",
      [gid, limit || 8]
    );
    const cols = r.columns || [];
    const idx = (n) => cols.indexOf(n);
    return (r.rows || []).map((row) => ({
      id: row[idx("id")],
      status: String(row[idx("status")] ?? "pending"),
      amount: Number(row[idx("amount")] ?? 0) || 0,
      note: String(row[idx("note")] ?? ""),
      updated_at: Number(row[idx("updated_at")] ?? 0) || 0,
    }));
  } catch (_) {
    return [];
  }
}

async function readLatestPayment(env, gid) {
  try {
    const r = await tursoExecute(
      env,
      "SELECT id, status, amount, note, updated_at FROM coin_payments " +
        "WHERE guild_id = ? AND kind = 'autoreply67_off' ORDER BY id DESC LIMIT 1",
      [gid]
    );
    const cols = r.columns || [];
    const idx = (n) => cols.indexOf(n);
    const row = (r.rows || [])[0];
    if (!row) return null;
    return {
      id: row[idx("id")],
      status: String(row[idx("status")] ?? "pending"),
      amount: Number(row[idx("amount")] ?? 0) || 0,
      note: String(row[idx("note")] ?? ""),
      updated_at: Number(row[idx("updated_at")] ?? 0) || 0,
    };
  } catch (_) {
    return null;
  }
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
    return json({ error: "no_turso", message: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing" }, 500);
  }

  const gid = String(guildId);
  try {
    await ensureAutoReplySchema(env);
    // Built-in 67 reply is default ON in the bot (is_autoreply_enabled:
    // no row = enabled); the dashboard must show the same.
    const enabled = await readFeatureToggle(env, gid, "autoreply67", 1);
    const version = await readSyncVersion(env, "auto_reply_rules", gid);
    const [r, price, payment, paidUntil, payments] = await Promise.all([
      tursoExecute(
        env,
        "SELECT keyword, mode, responses, enabled FROM auto_replies WHERE guild_id = ? ORDER BY id",
        [gid]
      ),
      readPrice(env, gid),
      readLatestPayment(env, gid),
      readPaidUntil(env, gid),
      readPayments(env, gid, 8),
    ]);
    const cols = r.columns || [];
    const idx = (name) => cols.indexOf(name);
    const rules = (r.rows || [])
      .map((row) => {
        const keyword = String(row[idx("keyword")] ?? "").trim();
        const mode = String(row[idx("mode")] ?? "reply") === "send" ? "send" : "reply";
        const re = row[idx("enabled")];
        const responses = parseResponses(row[idx("responses")], 50);
        return { keyword, mode, enabled: re === 0 || re === "0" || re === false ? 0 : 1, responses };
      })
      .filter((x) => x.keyword && x.responses.length);
    return json({ ok: true, guild_id: gid, enabled, rules, version, price, payment, paid_until: paidUntil, payments });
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
    return json({ error: "no_turso", message: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing" }, 500);
  }

  const gid = String(guildId);
  // rules 沒帶（例如純開關請求）→ 完全不動規則表
  const rules = Array.isArray(body.rules) ? normalizeRules(body.rules) : null;

  try {
    await ensureAutoReplySchema(env);

    // Snapshot guard: a stale page must not overwrite a newer save
    // (checked before any write, including queueing a payment).
    if (body.base_version !== undefined && body.base_version !== null) {
      const curVersion = await readSyncVersion(env, "auto_reply_rules", gid);
      if (Number(body.base_version) !== curVersion) {
        return json(
          {
            error: "version_conflict",
            message: "Settings changed elsewhere — reload the page and try again.",
            version: curVersion,
          },
          409
        );
      }
    }

    // 內建 67 回覆：關閉要扣幣（走 coin_payments 佇列，bot 執行）；打開免費。
    // 注意：不可在此 return — 同一請求帶的 rules 編輯必須一起存（B-14）。
    let paymentPending = false;
    let paymentPrice = null;
    if (body.builtin_off_request) {
      // 價格一律伺服器端定價，不信任前端帶的 price（帶 0 也無效）：
      // 付費期內免費；否則用 bot 寫入 coin_prices 的當月價格，
      // 下限 36 = 12 × max(3, 領取人數) 的最低價（coin_prices 還沒寫入時也不免費）。
      const [cur, paidUntil] = await Promise.all([
        readPrice(env, gid),
        readPaidUntil(env, gid),
      ]);
      const price =
        paidUntil > Math.floor(Date.now() / 1000)
          ? 0
          : Math.max(36, Math.floor(Number(cur.price) || 0));
      // pending 去重：已有未處理的同 kind 請求就不再排一張，避免重複扣款。
      const existingPending = await tursoExecute(
        env,
        "SELECT id, amount FROM coin_payments " +
          "WHERE guild_id = ? AND kind = 'autoreply67_off' AND status = 'pending' " +
          "ORDER BY id ASC LIMIT 1",
        [gid]
      );
      const pendingRow = (existingPending.rows || [])[0];
      const now = Date.now();
      if (pendingRow) {
        paymentPending = true;
        paymentPrice = Number(pendingRow[1] ?? price) || price;
      } else {
        await tursoBatch(env, [
          {
            sql:
              "INSERT INTO coin_payments (guild_id, kind, amount, status, note, created_at, updated_at) " +
              "VALUES (?, 'autoreply67_off', ?, 'pending', '', ?, ?)",
            args: [gid, price, now, now],
          },
          {
            sql:
              "INSERT INTO sync_meta (scope, guild_id, updated_at, source) VALUES ('coin_payments', ?, ?, 'dashboard') " +
              "ON CONFLICT(scope, guild_id) DO UPDATE SET updated_at = excluded.updated_at, source = excluded.source",
            args: [gid, now],
          },
        ]);
        paymentPending = true;
        paymentPrice = price;
      }
      // fall through: save rules from the same request below
    }
    if (body.builtin_on) {
      const now = Date.now();
      // 保留 paid_features 到期列：30 天內重開再關都不用重複付費
      await tursoBatch(env, [
        {
          sql:
            "INSERT INTO feature_toggles (guild_id, feature, enabled) VALUES (?, 'autoreply67', 1) " +
            "ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled",
          args: [gid],
        },
        {
          sql:
            "INSERT INTO sync_meta (scope, guild_id, updated_at, source) VALUES ('auto_reply_rules', ?, ?, 'dashboard') " +
            "ON CONFLICT(scope, guild_id) DO UPDATE SET updated_at = excluded.updated_at, source = excluded.source",
          args: [gid, now],
        },
      ]);
      // 繼續往下存 rules（同一請求可同時帶規則）
    }

    // 規則列：row-level diff（key = keyword 小寫），只寫有變動的列
    if (rules) {
    const exRes = await tursoExecute(
      env,
      "SELECT id, keyword, mode, responses, enabled FROM auto_replies WHERE guild_id = ?",
      [gid]
    );
    const exCols = exRes.columns || [];
    const exIdx = (name) => exCols.indexOf(name);
    const existing = new Map();
    for (const row of exRes.rows || []) {
      const kw = String(row[exIdx("keyword")] ?? "").trim();
      if (!kw) continue;
      existing.set(kw.toLowerCase(), {
        id: row[exIdx("id")],
        mode: String(row[exIdx("mode")] ?? "reply"),
        responses: String(row[exIdx("responses")] ?? "[]"),
        enabled: row[exIdx("enabled")],
      });
    }

    const stmts = [];
    const keep = new Set();
    rules.forEach((r) => {
      const key = r.keyword.toLowerCase();
      keep.add(key);
      const responsesJson = JSON.stringify(r.responses);
      const ex = existing.get(key);
      if (ex) {
        const exEnabled = ex.enabled === 0 || ex.enabled === "0" || ex.enabled === false ? 0 : 1;
        if (ex.mode !== r.mode || ex.responses !== responsesJson || exEnabled !== r.enabled) {
          stmts.push({
            sql: "UPDATE auto_replies SET mode = ?, responses = ?, enabled = ? WHERE id = ?",
            args: [r.mode, responsesJson, r.enabled, ex.id],
          });
        }
      } else {
        stmts.push({
          sql:
            "INSERT INTO auto_replies (guild_id, keyword, mode, responses, enabled) VALUES (?, ?, ?, ?, ?)",
          args: [gid, r.keyword, r.mode, responsesJson, r.enabled],
        });
      }
    });
    for (const [key, ex] of existing) {
      if (!keep.has(key)) {
        stmts.push({ sql: "DELETE FROM auto_replies WHERE id = ?", args: [ex.id] });
      }
    }
    if (stmts.length) {
      stmts.push({
        sql:
          "INSERT INTO sync_meta (scope, guild_id, updated_at, source) VALUES ('auto_reply_rules', ?, ?, 'dashboard') " +
          "ON CONFLICT(scope, guild_id) DO UPDATE SET updated_at = excluded.updated_at, source = excluded.source",
        args: [gid, Date.now()],
      });
      await tursoBatch(env, stmts);
    }
    }

    const enabled = await readFeatureToggle(env, gid, "autoreply67", 1);
    const version = await readSyncVersion(env, "auto_reply_rules", gid);
    return json({
      ok: true,
      guild_id: gid,
      enabled,
      rules,
      version,
      payment_pending: paymentPending,
      price: paymentPrice,
    });
  } catch (e) {
    return json({ error: "turso_write_failed" }, 500);
  }
}
