import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  ensureSchema,
  tursoBatch,
  tursoExecute,
  syncMetaStatement,
  featureToggleStatement,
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

const LOG_RULES_FREE_LIMIT = 3;
const LOG_RULE_EXTRA_PRICE = 5;
const LOG_KINDS = ["join_leave", "mute", "edit", "delete"];
const LOG_FEATURE = "log";

async function ensureLogRulesSchema(env) {
  // ALTERs matter: if any of these tables already exists in Turso with an
  // older/drifted shape (created by the bot sync or an earlier dashboard
  // version), CREATE TABLE IF NOT EXISTS is a no-op and every read/write
  // below fails with "no such column: ..." — the log page then only ever
  // shows "Could not load (turso_read_failed)". ensureSchema PRAGMAs each
  // ALTER target and adds only the genuinely missing columns (steady
  // state: no extra subrequest), same pattern as ensureWarnSchema etc.
  return ensureSchema(env, "log-rules", [
    {
      sql:
        "CREATE TABLE IF NOT EXISTS log_rules (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
        "guild_id TEXT NOT NULL, " +
        "channel_id TEXT NOT NULL, " +
        "kinds TEXT DEFAULT '', " +
        "enabled INTEGER DEFAULT 1, " +
        "paid_until INTEGER DEFAULT 0, " +
        "created_at INTEGER DEFAULT 0, " +
        "updated_at INTEGER DEFAULT 0)",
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
        "CREATE TABLE IF NOT EXISTS feature_toggles (" +
        "guild_id TEXT NOT NULL, " +
        "feature TEXT NOT NULL, " +
        "enabled INTEGER DEFAULT 0, " +
        "PRIMARY KEY (guild_id, feature))",
    },
  ], [
    "ALTER TABLE log_rules ADD COLUMN channel_id TEXT DEFAULT ''",
    "ALTER TABLE log_rules ADD COLUMN kinds TEXT DEFAULT ''",
    "ALTER TABLE log_rules ADD COLUMN enabled INTEGER DEFAULT 1",
    "ALTER TABLE log_rules ADD COLUMN paid_until INTEGER DEFAULT 0",
    "ALTER TABLE log_rules ADD COLUMN created_at INTEGER DEFAULT 0",
    "ALTER TABLE log_rules ADD COLUMN updated_at INTEGER DEFAULT 0",
    "ALTER TABLE sync_meta ADD COLUMN updated_at INTEGER DEFAULT 0",
    "ALTER TABLE sync_meta ADD COLUMN source TEXT",
    "ALTER TABLE coin_payments ADD COLUMN kind TEXT DEFAULT 'autoreply67_off'",
    "ALTER TABLE coin_payments ADD COLUMN amount INTEGER DEFAULT 0",
    "ALTER TABLE coin_payments ADD COLUMN status TEXT DEFAULT 'pending'",
    "ALTER TABLE coin_payments ADD COLUMN note TEXT DEFAULT ''",
    "ALTER TABLE coin_payments ADD COLUMN created_at INTEGER DEFAULT 0",
    "ALTER TABLE coin_payments ADD COLUMN updated_at INTEGER DEFAULT 0",
    "ALTER TABLE coin_prices ADD COLUMN price INTEGER DEFAULT 0",
    "ALTER TABLE coin_prices ADD COLUMN claimers INTEGER DEFAULT 0",
    "ALTER TABLE coin_prices ADD COLUMN balance INTEGER DEFAULT 0",
    "ALTER TABLE coin_prices ADD COLUMN updated_at INTEGER DEFAULT 0",
    "ALTER TABLE feature_toggles ADD COLUMN enabled INTEGER DEFAULT 0",
  ]);
}

// Per-guild authorization, fail-closed: a Discord fetch/parse failure is
// NOT a pass and must not escape as an unhandled 500 HTML page either —
// the dashboard can only show a retryable error from a JSON response.
async function canManageGuild(session, guildId) {
  try {
    return (await userCanManageGuild(session.access_token, guildId))
      ? "ok"
      : "forbidden";
  } catch (_) {
    return "error";
  }
}

async function fetchGuildTextChannels(env, guildId, accessToken) {
  // 主要用 bot token；失效/限流時改用使用者 token 備援（此 API 已驗過 owner/ADMIN/MANAGE_GUILD）。
  const attempts = [];
  const botToken = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  if (botToken) attempts.push("Bot " + botToken);
  if (accessToken) attempts.push("Bearer " + accessToken);
  for (const auth of attempts) {
    let res;
    try {
      res = await fetch(
        "https://discord.com/api/v10/guilds/" + encodeURIComponent(guildId) + "/channels",
        { headers: { Authorization: auth } }
      );
    } catch (_) {
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 700));
      try {
        res = await fetch(
          "https://discord.com/api/v10/guilds/" + encodeURIComponent(guildId) + "/channels",
          { headers: { Authorization: auth } }
        );
      } catch (_) {
        continue;
      }
    }
    if (!res.ok) continue;
    const list = await res.json().catch(() => null);
    if (!Array.isArray(list)) continue;
    return list.filter((c) => c.type === 0 || c.type === 5).map((c) => String(c.id));
  }
  return null;
}

async function readRules(env, gid) {
  const r = await tursoExecute(
    env,
    "SELECT id, channel_id, kinds, enabled, paid_until, created_at FROM log_rules WHERE guild_id = ? ORDER BY id ASC",
    [gid]
  );
  const cols = r.columns || [];
  const idx = (n) => cols.indexOf(n);
  return (r.rows || []).map((row) => ({
    id: Number(row[idx("id")] ?? 0) || 0,
    channel_id: String(row[idx("channel_id")] ?? ""),
    kinds: String(row[idx("kinds")] ?? "")
      .split(",")
      .map((k) => k.trim())
      .filter((k) => LOG_KINDS.includes(k)),
    enabled: Number(row[idx("enabled")] ?? 1) ? 1 : 0,
    paid_until: Number(row[idx("paid_until")] ?? 0) || 0,
    created_at: Number(row[idx("created_at")] ?? 0) || 0,
  }));
}

async function readPayments(env, gid, limit) {
  try {
    const r = await tursoExecute(
      env,
      "SELECT id, status, amount, note, updated_at FROM coin_payments " +
        "WHERE guild_id = ? AND kind = 'log_rule_extra' ORDER BY id DESC LIMIT ?",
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

async function readBalance(env, gid) {
  try {
    const r = await tursoExecute(
      env,
      "SELECT price, claimers, balance FROM coin_prices WHERE guild_id = ?",
      [gid]
    );
    const cols = r.columns || [];
    const bi = cols.indexOf("balance");
    const row = (r.rows || [])[0];
    if (!row) return { balance: 0, unlimited: false };
    const b = Number(row[bi] ?? 0) || 0;
    return { balance: b < 0 ? 0 : b, unlimited: b < 0 };
  } catch (_) {
    return { balance: 0, unlimited: false };
  }
}

// feature_toggles is already created/altered by ensureLogRulesSchema, so
// read it directly instead of readFeatureToggle (which runs a second
// ensureSchema pipeline under a different cache key). No row = off.
async function readLogToggle(env, gid) {
  const r = await tursoExecute(
    env,
    "SELECT enabled FROM feature_toggles WHERE guild_id = ? AND feature = ?",
    [gid, LOG_FEATURE]
  );
  const row = (r.rows || [])[0];
  if (!row) return 0;
  const i = (r.columns || []).indexOf("enabled");
  const en = Array.isArray(row) ? row[i >= 0 ? i : 0] : row.enabled;
  return en === false || en === 0 || en === "0" ? 0 : 1;
}

function normalizeKinds(list) {
  const out = [];
  for (const k of Array.isArray(list) ? list : []) {
    const s = String(k || "").trim();
    if (LOG_KINDS.includes(s) && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 1);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const guildId = (url.searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  const auth = await canManageGuild(session, guildId);
  if (auth === "forbidden") return json({ error: "forbidden" }, 403);
  if (auth !== "ok") return json({ error: "auth_check_failed" }, 502);

  if (!tursoConfigured(env)) {
    return json({
      ok: true,
      guild_id: guildId,
      enabled: 0,
      rules: [],
      balance: 0,
      unlimited: false,
      warning: "no_turso",
    });
  }

  try {
    await ensureLogRulesSchema(env);
    const rules = await readRules(env, guildId);
    const { balance, unlimited } = await readBalance(env, guildId);
    const enabled = await readLogToggle(env, guildId);
    const version = await readSyncVersion(env, "log_rules", guildId);
    const payments = await readPayments(env, guildId, 8);
    return json({
      ok: true,
      guild_id: guildId,
      enabled,
      rules,
      version,
      payments,
      free_limit: LOG_RULES_FREE_LIMIT,
      extra_price: LOG_RULE_EXTRA_PRICE,
      balance,
      unlimited,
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
  const auth = await canManageGuild(session, guildId);
  if (auth === "forbidden") return json({ error: "forbidden" }, 403);
  if (auth !== "ok") return json({ error: "auth_check_failed" }, 502);
  const action = String(body.action || "create").trim();

  if (!tursoConfigured(env)) {
    return json({ error: "no_turso", message: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing" }, 500);
  }

  try {
    await ensureLogRulesSchema(env);
    const gid = String(guildId);
    const now = Date.now();

    if (action === "save") {
      // Snapshot guard: a stale page must not overwrite a newer save.
      if (body.base_version !== undefined && body.base_version !== null) {
        const curVersion = await readSyncVersion(env, "log_rules", gid);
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
      const en = body.enabled === true || body.enabled === 1 || body.enabled === "1" ? 1 : 0;

      const incoming = Array.isArray(body.rules) ? body.rules : [];
      const existing = await readRules(env, gid);
      const byId = new Map(existing.map((r) => [r.id, r]));
      const keepIds = new Set();
      const channels = await fetchGuildTextChannels(env, gid, session.access_token);
      if (!channels) {
        return json({
          error: "channels_unavailable",
          message: "Cannot verify guild channels (bot token missing or Discord fetch failed)",
        }, 500);
      }

      // 先全體驗證、再寫入：任一條 rule 的 channel 不合法就整批拒絕（400），
      // 此時尚未寫入任何資料。舊寫法先寫開關、再在迴圈中途 return 400，
      // 先前已寫入的 toggle/rules 又沒走到 touchSyncMeta → bot 永遠不會同步到。
      for (const raw of incoming) {
        const kinds = normalizeKinds(raw.kinds);
        if (!kinds.length) continue;
        const channel_id = String(raw.channel_id || "").trim();
        if (!/^\d{5,20}$/.test(channel_id) || !channels.includes(channel_id)) {
          return json({ error: "invalid_channel", message: "Invalid channel: " + channel_id }, 400);
        }
      }

      // All writes in ONE pipeline. The old loop spent 1 subrequest per
      // updated/deleted rule and up to 3 per new rule (INSERT + SELECT
      // MAX(id) + payment INSERT), so ~13 new rules blew the 50 limit.
      // Paid new rules reference their id via last_insert_rowid() in the
      // statement right after their INSERT (pipeline runs sequentially
      // on one connection), replacing the MAX(id) round-trip.
      const stmts = [featureToggleStatement(gid, LOG_FEATURE, en)];
      let payment_status = "ok";

      // Payment decision from the *resulting total* and existing
      // paid_until coverage, never from a new rule's position in
      // the incoming array. The old rank-based check could be
      // gamed by ordering: with 4 rules (1 paid), deleting the
      // paid rule and placing a replacement first gave it rank 1
      // (free) while the 3 kept free rules were mere updates at
      // ranks 2-4 — total stayed 4 with the new rule never
      // charged, repeatable forever. Now: slots covered = free
      // limit +
      // kept rules whose paid_until is still in the future
      // (paid_until is epoch seconds, written by the bot); every
      // new rule that pushes the total past the covered slots is
      // charged. A deleted paid rule's slot does not transfer to
      // a replacement, and an expired paid_until covers nothing.
      const nowSec = Math.floor(now / 1000);
      const seenExistingIds = new Set();
      let keptCount = 0;
      let paidCovered = 0;
      for (const raw of incoming) {
        if (!normalizeKinds(raw.kinds).length) continue;
        const rid = parseInt(raw.id, 10);
        if (
          Number.isFinite(rid) &&
          rid > 0 &&
          byId.has(rid) &&
          !seenExistingIds.has(rid)
        ) {
          seenExistingIds.add(rid);
          keptCount += 1;
          if (Number(byId.get(rid).paid_until || 0) > nowSec) {
            paidCovered += 1;
          }
        }
      }
      const coveredSlots = LOG_RULES_FREE_LIMIT + paidCovered;
      let totalAfter = keptCount;

      for (const raw of incoming) {
        const kinds = normalizeKinds(raw.kinds);
        if (!kinds.length) continue;
        const channel_id = String(raw.channel_id || "").trim();
        const ruleEnabled = raw.enabled === false || raw.enabled === 0 || raw.enabled === "0" ? 0 : 1;
        const rid = parseInt(raw.id, 10);

        if (
          Number.isFinite(rid) &&
          rid > 0 &&
          byId.has(rid) &&
          !keepIds.has(rid)
        ) {
          keepIds.add(rid);
          stmts.push({
            sql: "UPDATE log_rules SET channel_id = ?, kinds = ?, enabled = ?, updated_at = ? WHERE id = ? AND guild_id = ?",
            args: [channel_id, kinds.join(","), ruleEnabled, now, rid, gid],
          });
        } else if (
          Number.isFinite(rid) &&
          rid > 0 &&
          byId.has(rid) &&
          keepIds.has(rid)
        ) {
          // Duplicate of an existing rule in the same payload:
          // ignore it instead of counting/creating a second copy.
          continue;
        } else {
          totalAfter += 1;
          stmts.push({
            sql: "INSERT INTO log_rules (guild_id, channel_id, kinds, enabled, paid_until, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
            args: [gid, channel_id, kinds.join(","), ruleEnabled, now, now],
          });
          if (totalAfter > coveredSlots) {
            stmts.push({
              sql:
                "INSERT INTO coin_payments (guild_id, kind, amount, status, note, created_at, updated_at) " +
                "VALUES (?, 'log_rule_extra', ?, 'pending', CAST(last_insert_rowid() AS TEXT), ?, ?)",
              args: [gid, LOG_RULE_EXTRA_PRICE, now, now],
            });
            payment_status = "pending";
          }
        }
      }

      for (const old of existing) {
        if (!keepIds.has(old.id)) {
          stmts.push({
            sql: "DELETE FROM log_rules WHERE id = ? AND guild_id = ?",
            args: [old.id, gid],
          });
        }
      }

      // Order matters: log_rules touch before coin_payments so the bot
      // pulls the new rule before processing the payment queue (the
      // coin_payments touch is what makes it run _process_coin_payments
      // promptly). Statements execute in order within the pipeline.
      stmts.push(syncMetaStatement("log_rules", gid, "dashboard", now));
      if (payment_status === "pending") {
        stmts.push(syncMetaStatement("coin_payments", gid, "dashboard", now));
      }
      stmts.push(syncMetaStatement("feature_toggles", gid, "dashboard", now));
      await tursoBatch(env, stmts);

      const rules = await readRules(env, gid);
      const { balance, unlimited } = await readBalance(env, gid);
      const version = await readSyncVersion(env, "log_rules", gid);
      const payments = await readPayments(env, gid, 8);
      return json({
        ok: true,
        enabled: en,
        rules,
        version,
        payments,
        payment_status,
        free_limit: LOG_RULES_FREE_LIMIT,
        extra_price: LOG_RULE_EXTRA_PRICE,
        balance,
        unlimited,
      });
    }

    if (action === "set_enabled") {
      const en = body.enabled === true || body.enabled === 1 || body.enabled === "1" ? 1 : 0;
      const touchNow = Date.now();
      await tursoBatch(env, [
        featureToggleStatement(gid, LOG_FEATURE, en),
        syncMetaStatement("log_rules", gid, "dashboard", touchNow),
        syncMetaStatement("feature_toggles", gid, "dashboard", touchNow),
      ]);
      const rules = await readRules(env, gid);
      return json({ ok: true, enabled: en, rules });
    }

    return json({ error: "unknown_action", message: "Use action=save from the dashboard" }, 400);
  } catch (e) {
    return json({ error: "turso_write_failed" }, 500);
  }
}
