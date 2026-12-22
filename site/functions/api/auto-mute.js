import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  ensureSchema,
  tursoBatch,
  tursoExecute,
  readFeatureToggle,
} from "../_lib/turso.js";

const BLOCKED_WORD = "67";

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

function normalizeEnabled(v, def = 1) {
  if (v === false || v === 0 || v === "0") return 0;
  if (v === true || v === 1 || v === "1") return 1;
  return def;
}

function normalizeRules(list, defaultDeleteMessage = 1) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const r of list) {
    const word = String(r.word || r.banned_word || "").trim().slice(0, 100);
    const duration = String(r.duration || r.duration_str || "10m")
      .trim()
      .slice(0, 20);
    if (!word) continue;
    if (word.toLowerCase() === BLOCKED_WORD) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      word,
      duration: duration || "10m",
      delete_message: normalizeEnabled(r.delete_message ?? r.deleteMessage, defaultDeleteMessage),
    });
  }
  return out;
}

function normalizePayload(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  const deleteMessageDefault = normalizeEnabled(o.delete_message ?? o.automute_delete, 1);
  return {
    enabled: normalizeEnabled(o.enabled, 1),
    delete_message: deleteMessageDefault,
    rules: normalizeRules(o.rules || o.mutes || [], deleteMessageDefault),
  };
}

/**
 * Schema aligned with bot main.py:
 * - mutes (guild_id, banned_word, duration_str) - same table the bot
 *   full-syncs and pulls back every 120s (TURSO_SETTINGS_TABLES).
 * - auto_mute_rule_meta - dashboard-owned per-rule "delete message" flag.
 *   The bot sync loops only touch known tables, so this side table is safe.
 * - feature_toggles - bot is_feature_enabled / is_automute_delete_enabled.
 * - sync_meta - dashboard write bookkeeping (scope "auto_mute").
 */
async function ensureAutoMuteSchema(env) {
  return ensureSchema(env, "auto-mute", [
    {
      sql:
        "CREATE TABLE IF NOT EXISTS mutes (" +
        "guild_id TEXT NOT NULL, " +
        "banned_word TEXT NOT NULL, " +
        "duration_str TEXT, " +
        "PRIMARY KEY (guild_id, banned_word))",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS auto_mute_rule_meta (" +
        "guild_id TEXT NOT NULL, " +
        "banned_word TEXT NOT NULL, " +
        "delete_message INTEGER DEFAULT 1, " +
        "PRIMARY KEY (guild_id, banned_word))",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS feature_toggles (" +
        "guild_id TEXT NOT NULL, " +
        "feature TEXT NOT NULL, " +
        "enabled INTEGER DEFAULT 0, " +
        "PRIMARY KEY (guild_id, feature))",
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
  ]);
}

/** bot is_automute_delete_enabled: no row = default ON (unlike readFeatureToggle). */
async function readAutoMuteDelete(env, guildId) {
  const r = await tursoExecute(
    env,
    "SELECT enabled FROM feature_toggles WHERE guild_id = ? AND feature = ?",
    [String(guildId), "automute_delete"]
  );
  const row = r.rows && r.rows[0];
  if (!row) return 1;
  const val = Array.isArray(row) ? row[0] : row.enabled;
  return val === false || val === 0 || val === "0" ? 0 : 1;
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
      ...normalizePayload({}),
      warning: "no_turso",
      source: "empty",
    });
  }

  try {
    await ensureAutoMuteSchema(env);

    // bot is_feature_enabled: no "automute" row = disabled
    const enabled = await readFeatureToggle(env, guildId, "automute");
    // bot is_automute_delete_enabled: no "automute_delete" row = enabled
    const deleteMessage = await readAutoMuteDelete(env, guildId);

    const [rulesRes, metaRes] = await tursoBatch(env, [
      {
        sql: "SELECT banned_word, duration_str FROM mutes WHERE guild_id = ? ORDER BY rowid",
        args: [String(guildId)],
      },
      {
        sql: "SELECT banned_word, delete_message FROM auto_mute_rule_meta WHERE guild_id = ?",
        args: [String(guildId)],
      },
    ]);

    const metaMap = new Map();
    for (const row of (metaRes.rows || [])) {
      const w = String(row[0]);
      metaMap.set(w, row[1] === 0 || row[1] === "0" ? 0 : 1);
    }

    const rules = (rulesRes.rows || []).map((row) => {
      const word = String(row[0]);
      return {
        word,
        duration: String(row[1] || "10m"),
        delete_message: metaMap.has(word) ? metaMap.get(word) : deleteMessage,
      };
    });

    return json({
      ok: true,
      guild_id: guildId,
      enabled,
      delete_message: deleteMessage,
      rules,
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

  try {
    const next = normalizePayload({
      enabled: body.enabled,
      delete_message: body.delete_message,
      rules: body.rules || body.mutes,
    });

    // Reject if any rule still tries to block "67"
    for (const r of body.rules || []) {
      const w = String(r.word || r.banned_word || "").trim().toLowerCase();
      if (w === BLOCKED_WORD) {
        return json(
          { error: "blocked_word", message: "Cannot block '67'" },
          400
        );
      }
    }

    const gid = String(guildId);
    await ensureAutoMuteSchema(env);

    // row-level diff：先讀現有列，只寫有變動的（不再整表 DELETE 重插）
    const [exMutesRes, exMetaRes] = await tursoBatch(env, [
      { sql: "SELECT banned_word, duration_str FROM mutes WHERE guild_id = ?", args: [gid] },
      { sql: "SELECT banned_word, delete_message FROM auto_mute_rule_meta WHERE guild_id = ?", args: [gid] },
    ]);
    const exDuration = new Map(
      (exMutesRes.rows || []).map((row) => [String(row[0]), String(row[1] || "10m")])
    );
    const exDelete = new Map(
      (exMetaRes.rows || []).map((row) => [String(row[0]), row[1] === 0 || row[1] === "0" ? 0 : 1])
    );

    const now = Date.now();
    const stmts = [];
    const muteUpsert =
      "INSERT INTO mutes (guild_id, banned_word, duration_str) VALUES (?, ?, ?) " +
      "ON CONFLICT(guild_id, banned_word) DO UPDATE SET duration_str = excluded.duration_str";
    const metaUpsert =
      "INSERT INTO auto_mute_rule_meta (guild_id, banned_word, delete_message) VALUES (?, ?, ?) " +
      "ON CONFLICT(guild_id, banned_word) DO UPDATE SET delete_message = excluded.delete_message";
    const keep = new Set();
    for (const r of next.rules) {
      keep.add(r.word.toLowerCase());
      if (exDuration.get(r.word) !== r.duration) {
        stmts.push({ sql: muteUpsert, args: [gid, r.word, r.duration] });
      }
      const dm = r.delete_message ? 1 : 0;
      if (exDelete.get(r.word) !== dm) {
        stmts.push({ sql: metaUpsert, args: [gid, r.word, dm] });
      }
    }
    const removed = new Set();
    for (const [w] of exDuration) if (!keep.has(w.toLowerCase())) removed.add(w);
    for (const [w] of exDelete) if (!keep.has(w.toLowerCase())) removed.add(w);
    for (const w of removed) {
      if (exDuration.has(w)) {
        stmts.push({ sql: "DELETE FROM mutes WHERE guild_id = ? AND banned_word = ?", args: [gid, w] });
      }
      stmts.push({
        sql: "DELETE FROM auto_mute_rule_meta WHERE guild_id = ? AND banned_word = ?",
        args: [gid, w],
      });
    }
    const toggleUpsert =
      "INSERT INTO feature_toggles (guild_id, feature, enabled) VALUES (?, ?, ?) " +
      "ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled";
    stmts.push({ sql: toggleUpsert, args: [gid, "automute", next.enabled ? 1 : 0] });
    stmts.push({ sql: toggleUpsert, args: [gid, "automute_delete", next.delete_message ? 1 : 0] });
    stmts.push({
      sql:
        "INSERT INTO sync_meta (scope, guild_id, updated_at, source) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(scope, guild_id) DO UPDATE SET updated_at = excluded.updated_at, source = excluded.source",
      args: ["auto_mute", gid, now, "dashboard"],
    });

    await tursoBatch(env, stmts);

    return json({
      ok: true,
      guild_id: guildId,
      enabled: next.enabled,
      delete_message: next.delete_message,
      rules: next.rules,
      source: "turso",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "turso_write_failed" }, 500);
  }
}
