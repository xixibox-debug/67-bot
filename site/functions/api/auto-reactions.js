import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  ensureSchema,
  tursoBatch,
  tursoExecute,
  readFeatureToggle,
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
 * Schema aligned with bot main.py auto_reactions:
 * - id INTEGER PK AUTOINCREMENT, guild_id, trigger_text, emoji (legacy first emoji)
 * - emojis TEXT (JSON array, 1..N emoji; unicode or <:name:id> / <a:name:id>)
 * - blacklist TEXT (JSON array of channel ids where the rule must NOT react)
 * - position INTEGER (rule order; web drag-reorder writes this)
 * Dashboard is source of truth; bot fast-pulls on sync_meta(scope='auto_reaction').
 */
async function ensureAutoReactionSchema(env) {
  return ensureSchema(env, "auto-reactions", [
    {
      sql:
        "CREATE TABLE IF NOT EXISTS auto_reactions (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
        "guild_id TEXT NOT NULL, " +
        "trigger_text TEXT NOT NULL, " +
        "emoji TEXT DEFAULT '', " +
        "emojis TEXT DEFAULT '[]', " +
        "blacklist TEXT DEFAULT '[]', " +
        "position INTEGER DEFAULT 0)",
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
        "CREATE TABLE IF NOT EXISTS feature_toggles (" +
        "guild_id TEXT NOT NULL, " +
        "feature TEXT NOT NULL, " +
        "enabled INTEGER DEFAULT 0, " +
        "PRIMARY KEY (guild_id, feature))",
    },
  ], [
    "ALTER TABLE auto_reactions ADD COLUMN emoji TEXT DEFAULT ''",
    "ALTER TABLE auto_reactions ADD COLUMN emojis TEXT DEFAULT '[]'",
    "ALTER TABLE auto_reactions ADD COLUMN blacklist TEXT DEFAULT '[]'",
    "ALTER TABLE auto_reactions ADD COLUMN position INTEGER DEFAULT 0",
  ]);
}

function parseJsonArr(raw, maxItems) {
  let v = [];
  try {
    v = JSON.parse(raw || "[]");
  } catch (_) {
    v = [];
  }
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => String(x || "").trim())
    .filter(Boolean)
    .slice(0, maxItems || 20);
}

function normalizeRules(list) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(list) ? list : []) {
    const trigger = String(r.trigger || r.trigger_text || "").trim().slice(0, 100);
    const emojis = (Array.isArray(r.emojis) ? r.emojis : [r.emoji])
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .slice(0, 20);
    const blacklist = (Array.isArray(r.blacklist) ? r.blacklist : [])
      .map((x) => String(x || "").trim())
      .filter((x) => /^\d+$/.test(x))
      .slice(0, 50);
    if (!trigger || !emojis.length) continue;
    const key = trigger.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ trigger, emojis, blacklist });
  }
  return out;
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

  try {
    await ensureAutoReactionSchema(env);
    const enabled = await readFeatureToggle(env, guildId, "autoreact");
    const r = await tursoExecute(
      env,
      "SELECT trigger_text, emoji, emojis, blacklist FROM auto_reactions WHERE guild_id = ? ORDER BY position, id",
      [String(guildId)]
    );
    const cols = r.columns || [];
    const idx = (name) => cols.indexOf(name);
    const rules = (r.rows || []).map((row) => {
      const trigger = String(row[idx("trigger_text")] ?? "");
      let emojis = parseJsonArr(row[idx("emojis")], 20);
      if (!emojis.length) {
        const legacy = String(row[idx("emoji")] ?? "").trim();
        if (legacy) emojis = [legacy];
      }
      return {
        trigger,
        emojis,
        blacklist: parseJsonArr(row[idx("blacklist")], 50),
      };
    }).filter((x) => x.trigger && x.emojis.length);
    return json({ ok: true, guild_id: guildId, enabled, rules });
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

  const enabled = body.enabled === false || body.enabled === 0 || body.enabled === "0" ? 0 : 1;
  const rules = normalizeRules(body.rules);

  try {
    await ensureAutoReactionSchema(env);
    const gid = String(guildId);

    // row-level diff：先讀該 guild 現有規則（key = trigger 小寫），只寫有變動的列
    const exRes = await tursoExecute(
      env,
      "SELECT id, trigger_text, emojis, blacklist, position FROM auto_reactions WHERE guild_id = ?",
      [gid]
    );
    const exCols = exRes.columns || [];
    const exIdx = (name) => exCols.indexOf(name);
    const existing = new Map(); // key -> {id, emojis, blacklist, position}
    for (const row of exRes.rows || []) {
      const trig = String(row[exIdx("trigger_text")] ?? "").trim();
      if (!trig) continue;
      existing.set(trig.toLowerCase(), {
        id: row[exIdx("id")],
        emojis: String(row[exIdx("emojis")] ?? "[]"),
        blacklist: String(row[exIdx("blacklist")] ?? "[]"),
        position: Number(row[exIdx("position")] ?? 0),
      });
    }

    const stmts = [];
    const keep = new Set();
    rules.forEach((r, i) => {
      const key = r.trigger.toLowerCase();
      keep.add(key);
      const emojisJson = JSON.stringify(r.emojis);
      const blacklistJson = JSON.stringify(r.blacklist);
      const ex = existing.get(key);
      if (ex) {
        if (
          ex.emojis !== emojisJson ||
          ex.blacklist !== blacklistJson ||
          Number(ex.position) !== i
        ) {
          stmts.push({
            sql:
              "UPDATE auto_reactions SET emoji = ?, emojis = ?, blacklist = ?, position = ? WHERE id = ?",
            args: [r.emojis[0], emojisJson, blacklistJson, i, ex.id],
          });
        }
      } else {
        stmts.push({
          sql:
            "INSERT INTO auto_reactions (guild_id, trigger_text, emoji, emojis, blacklist, position) VALUES (?, ?, ?, ?, ?, ?)",
          args: [gid, r.trigger, r.emojis[0], emojisJson, blacklistJson, i],
        });
      }
    });
    for (const [key, ex] of existing) {
      if (!keep.has(key)) {
        stmts.push({ sql: "DELETE FROM auto_reactions WHERE id = ?", args: [ex.id] });
      }
    }

    // 開關 + 通知旗標（同一個 batch 原子寫入）
    stmts.push({
      sql:
        "INSERT INTO feature_toggles (guild_id, feature, enabled) VALUES (?, ?, ?) " +
        "ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled",
      args: [gid, "autoreact", enabled],
    });
    stmts.push({
      sql:
        "INSERT INTO sync_meta (scope, guild_id, updated_at, source) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(scope, guild_id) DO UPDATE SET updated_at = excluded.updated_at, source = excluded.source",
      args: ["auto_reaction", gid, Date.now(), "dashboard"],
    });

    await tursoBatch(env, stmts);

    return json({ ok: true, guild_id: guildId, enabled, rules });
  } catch (e) {
    return json({ error: "turso_write_failed" }, 500);
  }
}
