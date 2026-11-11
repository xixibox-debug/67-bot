import { getCookie, openSession } from "../_lib/session.js";
import {
  tursoConfigured,
  tursoBatch,
  tursoExecute,
  ensureFeatureTogglesSchema,
  readFeatureToggle,
} from "../_lib/turso.js";

async function requireSession(request, env) {
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET || "", raw);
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
 * Schema aligned with bot main.py auto_replies:
 * - id INTEGER PK AUTOINCREMENT, guild_id, keyword, mode ("reply" | "send")
 * - responses TEXT (JSON array [{t: text, w: weight}]), enabled INTEGER
 * Dashboard is source of truth; bot fast-pulls on sync_meta(scope='auto_reply_rules').
 * feature_toggles.feature = "autoreply67" keeps controlling the built-in "67" reply only.
 */
async function ensureAutoReplySchema(env) {
  await tursoBatch(env, [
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
  ]);
  await ensureFeatureTogglesSchema(env);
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
    const responses = normalizeResponses(r.responses);
    if (!keyword || !responses.length) continue;
    const key = keyword.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ keyword, mode, responses });
  }
  return out;
}

function normalizeResponses(list) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    const t = String(
      x && typeof x === "object" ? x.t : x || ""
    )
      .trim()
      .slice(0, 500);
    if (!t) continue;
    let w = Number(x && typeof x === "object" ? x.w : 1);
    if (!isFinite(w) || w <= 0) w = 1;
    out.push({ t, w });
  }
  return out.slice(0, 50);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const guildId = (url.searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!tursoConfigured(env)) {
    return json({ error: "no_turso", message: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing" }, 500);
  }

  try {
    await ensureAutoReplySchema(env);
    const enabled = await readFeatureToggle(env, guildId, "autoreply67");
    const r = await tursoExecute(
      env,
      "SELECT keyword, mode, responses FROM auto_replies WHERE guild_id = ? ORDER BY id",
      [String(guildId)]
    );
    const cols = r.columns || [];
    const idx = (name) => cols.indexOf(name);
    const rules = (r.rows || [])
      .map((row) => {
        const keyword = String(row[idx("keyword")] ?? "").trim();
        const mode = String(row[idx("mode")] ?? "reply") === "send" ? "send" : "reply";
        const responses = parseResponses(row[idx("responses")], 50);
        return { keyword, mode, responses };
      })
      .filter((x) => x.keyword && x.responses.length);
    return json({ ok: true, guild_id: guildId, enabled, rules });
  } catch (e) {
    return json({ error: "turso_read_failed", message: String(e) }, 500);
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_json" }, 400);
  }

  const guildId = String(body.guild_id || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!tursoConfigured(env)) {
    return json({ error: "no_turso", message: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing" }, 500);
  }

  const enabled = body.enabled === false || body.enabled === 0 || body.enabled === "0" ? 0 : 1;
  const rules = normalizeRules(body.rules);

  try {
    await ensureAutoReplySchema(env);
    const gid = String(guildId);

    // row-level diff：先讀該 guild 現有規則（key = keyword 小寫），只寫有變動的列
    const exRes = await tursoExecute(
      env,
      "SELECT id, keyword, mode, responses FROM auto_replies WHERE guild_id = ?",
      [gid]
    );
    const exCols = exRes.columns || [];
    const exIdx = (name) => exCols.indexOf(name);
    const existing = new Map(); // key -> {id, mode, responses}
    for (const row of exRes.rows || []) {
      const kw = String(row[exIdx("keyword")] ?? "").trim();
      if (!kw) continue;
      existing.set(kw.toLowerCase(), {
        id: row[exIdx("id")],
        mode: String(row[exIdx("mode")] ?? "reply"),
        responses: String(row[exIdx("responses")] ?? "[]"),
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
        if (ex.mode !== r.mode || ex.responses !== responsesJson) {
          stmts.push({
            sql: "UPDATE auto_replies SET mode = ?, responses = ?, enabled = 1 WHERE id = ?",
            args: [r.mode, responsesJson, ex.id],
          });
        }
      } else {
        stmts.push({
          sql:
            "INSERT INTO auto_replies (guild_id, keyword, mode, responses, enabled) VALUES (?, ?, ?, ?, 1)",
          args: [gid, r.keyword, r.mode, responsesJson],
        });
      }
    });
    for (const [key, ex] of existing) {
      if (!keep.has(key)) {
        stmts.push({ sql: "DELETE FROM auto_replies WHERE id = ?", args: [ex.id] });
      }
    }

    // 開關（autoreply67）+ 通知旗標（同一個 batch 原子寫入）
    stmts.push({
      sql:
        "INSERT INTO feature_toggles (guild_id, feature, enabled) VALUES (?, ?, ?) " +
        "ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled",
      args: [gid, "autoreply67", enabled],
    });
    stmts.push({
      sql:
        "INSERT INTO sync_meta (scope, guild_id, updated_at, source) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(scope, guild_id) DO UPDATE SET updated_at = excluded.updated_at, source = excluded.source",
      args: ["auto_reply_rules", gid, Date.now(), "dashboard"],
    });

    await tursoBatch(env, stmts);

    return json({ ok: true, guild_id: guildId, enabled, rules });
  } catch (e) {
    return json({ error: "turso_write_failed", message: String(e) }, 500);
  }
}
