import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  tursoExecute,
  tursoBatch,
  touchSyncMeta,
} from "../_lib/turso.js";
import { parseNameBoard, resolveNamesInGuild } from "./level-names.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function requireSession(request, env) {
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET || "", raw);
  if (!session || !session.id) return null;
  return session;
}

async function ensureLevelsTable(env) {
  await tursoBatch(env, [
    {
      sql: `CREATE TABLE IF NOT EXISTS levels (
        guild_id TEXT,
        user_id TEXT,
        xp INTEGER DEFAULT 0,
        level INTEGER DEFAULT 1,
        count_67 INTEGER DEFAULT 0,
        PRIMARY KEY (guild_id, user_id)
      )`,
    },
  ]);
}

function rowToObj(columns, row) {
  const o = {};
  columns.forEach((c, i) => {
    o[c] = row[i];
  });
  return o;
}

function normalizeEntry(r) {
  const user_id = String(
    r.user_id || r.id || r.userId || r.uid || (r.user && (r.user.id || r.user_id)) || ""
  ).trim();
  if (!/^\d{5,20}$/.test(user_id)) return null;
  let level = parseInt(r.level ?? r.lvl ?? r.rank, 10);
  if (!Number.isFinite(level) || level < 0) level = 1;
  if (level > 100000) level = 100000;
  let xp = parseInt(r.xp ?? r.exp ?? r.total_xp, 10);
  if (!Number.isFinite(xp) || xp < 0) xp = 0;
  let count_67 = parseInt(r.count_67 ?? r.message_count ?? r.messages ?? 0, 10);
  if (!Number.isFinite(count_67) || count_67 < 0) count_67 = 0;
  return { user_id, xp, level, count_67 };
}

function normalizeList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const r of list) {
    const e = normalizeEntry(r);
    if (!e) continue;
    if (seen.has(e.user_id)) continue;
    seen.add(e.user_id);
    out.push(e);
  }
  out.sort((a, b) => b.level - a.level || b.xp - a.xp);
  return out.slice(0, 1000);
}

function parseJsonBoard(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (Array.isArray(data)) return { entries: normalizeList(data), format: "json-array" };
  if (data && typeof data === "object") {
    const list = data.entries || data.players || data.leaderboard || data.members || data.levels || data.rows || null;
    if (Array.isArray(list)) return { entries: normalizeList(list), format: "json-object" };
  }
  return null;
}

function parseDelimitedBoard(text) {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rows = [];
  for (const line of lines) {
    if (line.startsWith("#") || line.startsWith("//")) continue;
    if (/^user_id\s*[,;\t]/i.test(line)) continue;
    const parts = line.split(/[,;\t|]/).map((p) => p.trim().replace(/^"|"$/g, ""));
    if (parts.length < 2) continue;
    if (/^\d{5,20}$/.test(parts[0])) {
      rows.push({ user_id: parts[0], level: parts[1], xp: parts[2] || 0, count_67: parts[3] || 0 });
    }
  }
  const entries = normalizeList(rows);
  if (!entries.length) return null;
  return { entries, format: "delimited" };
}

function tryParseBoard(text) {
  const t = String(text || "").trim();
  if (!t) return { error: "empty" };
  const j = parseJsonBoard(t);
  if (j && j.entries.length) return { ok: true, ...j };
  const d = parseDelimitedBoard(t);
  if (d && d.entries.length) return { ok: true, ...d };
  return { error: "unrecognized_format" };
}

function extractGuildIdFromUrl(u) {
  const m = String(u).match(/(\d{17,20})/);
  return m ? m[1] : null;
}

async function entriesFromText(env, guildId, text) {
  const parsed = tryParseBoard(text);
  if (parsed.ok && parsed.entries && parsed.entries.length) {
    return { entries: parsed.entries, meta: { source: "text", format: parsed.format } };
  }
  const named = parseNameBoard(text);
  if (!named.length) {
    return {
      error: "unrecognized_format",
      message: "Need user ids, or copied rows like @name / level / xp (1.1K ok).",
    };
  }
  const resolved = await resolveNamesInGuild(env, guildId, named);
  if (resolved.error && !(resolved.matched || []).length) {
    return { error: resolved.error, message: resolved.message || resolved.error, unmatched: resolved.unmatched || [] };
  }
  return {
    entries: resolved.matched || [],
    meta: {
      source: "names",
      parsed: named.length,
      unmatched: resolved.unmatched || [],
    },
    emptyMessage: "Parsed names, but none are members of this server.",
  };
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);
  const guildId = (new URL(request.url).searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);
  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }
  if (!tursoConfigured(env)) return json({ ok: true, guild_id: guildId, entries: [], warning: "turso_not_configured" });
  try {
    await ensureLevelsTable(env);
    const rr = await tursoExecute(
      env,
      `SELECT user_id, xp, level, count_67 FROM levels WHERE guild_id = ? ORDER BY level DESC, xp DESC LIMIT 1000`,
      [guildId]
    );
    const entries = (rr.rows || []).map((row) => {
      const o = rowToObj(rr.columns, row);
      return {
        user_id: String(o.user_id),
        xp: parseInt(o.xp, 10) || 0,
        level: parseInt(o.level, 10) || 1,
        count_67: parseInt(o.count_67, 10) || 0,
      };
    });
    return json({ ok: true, guild_id: guildId, entries, count: entries.length, source: "turso" });
  } catch (e) {
    return json({ error: "turso_read_failed", message: String(e && e.message ? e.message : e) }, 500);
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
  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }
  const mode = body.mode === "merge" ? "merge" : "replace";
  let entries = null;
  let meta = {};

  if (Array.isArray(body.entries)) {
    entries = normalizeList(body.entries);
    meta.source = "entries";
  } else if (body.text != null && String(body.text).trim()) {
    const got = await entriesFromText(env, guildId, String(body.text));
    if (got.error) return json(got, 422);
    entries = got.entries || [];
    meta = got.meta || {};
    if (!entries.length) {
      return json({ ok: false, error: "no_rows", message: got.emptyMessage || "No rows", unmatched: meta.unmatched || [] }, 422);
    }
  } else if (body.url) {
    const url = String(body.url).trim();
    if (!/^https?:\/\//i.test(url)) return json({ error: "bad_url" }, 400);
    const gid = extractGuildIdFromUrl(url);
    if (gid && gid !== guildId) {
      return json({ ok: false, error: "wrong_server", message: "That link is for a different server." }, 422);
    }
    return json({
      ok: false,
      error: "paste_instead",
      message: "Paste the visible leaderboard text (@name, level, xp). URLs for Arcane do not include the member list.",
    }, 422);
  } else {
    return json({ error: "need_entries_text_or_url" }, 400);
  }

  if (body.dry_run) {
    return json({ ok: true, dry_run: true, guild_id: guildId, count: entries.length, sample: entries.slice(0, 8), mode, ...meta });
  }
  if (!tursoConfigured(env)) return json({ error: "turso_not_configured" }, 500);
  try {
    await ensureLevelsTable(env);
    const stmts = [];
    if (mode === "replace") stmts.push({ sql: "DELETE FROM levels WHERE guild_id = ?", args: [guildId] });
    for (const e of entries) {
      stmts.push({
        sql: mode === "merge"
          ? `INSERT INTO levels (guild_id, user_id, xp, level, count_67) VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(guild_id, user_id) DO UPDATE SET xp = excluded.xp, level = excluded.level, count_67 = excluded.count_67`
          : `INSERT INTO levels (guild_id, user_id, xp, level, count_67) VALUES (?, ?, ?, ?, ?)`,
        args: [guildId, e.user_id, e.xp, e.level, e.count_67 || 0],
      });
    }
    for (let i = 0; i < stmts.length; i += 40) await tursoBatch(env, stmts.slice(i, i + 40));
    const updated_at = await touchSyncMeta(env, "levels", guildId, "dashboard_import");
    return json({
      ok: true,
      guild_id: guildId,
      mode,
      imported: entries.length,
      updated_at,
      sample: entries.slice(0, 8),
      ...meta,
    });
  } catch (e) {
    return json({ error: "turso_write_failed", message: String(e && e.message ? e.message : e) }, 500);
  }
}
