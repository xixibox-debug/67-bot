import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  ensureSchema,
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
  const session = await openSession(env.SESSION_SECRET, raw);
  if (!session || !session.id) return null;
  return session;
}

async function ensureLevelsTable(env) {
  return ensureSchema(env, "levels", [
    {
      sql: `CREATE TABLE IF NOT EXISTS levels (
        guild_id TEXT,
        user_id TEXT,
        xp INTEGER DEFAULT 0,
        level INTEGER DEFAULT 1,
        count_67 INTEGER DEFAULT 0,
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (guild_id, user_id)
      )`,
    },
    {
      // Import staging: rows land here first (chunked); the swap into levels
      // is a few statements in one batch and the sync_meta marker is only
      // touched afterwards, so the bot never consumes a half-written import
      // and its progress sync never sees staging rows.
      sql: `CREATE TABLE IF NOT EXISTS levels_import_staging (
        guild_id TEXT,
        user_id TEXT,
        xp INTEGER DEFAULT 0,
        level INTEGER DEFAULT 1,
        count_67 INTEGER DEFAULT 0,
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (guild_id, user_id)
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS sync_meta (
        scope TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT,
        PRIMARY KEY (scope, guild_id)
      )`,
    },
  ], [
    "ALTER TABLE levels ADD COLUMN updated_at INTEGER DEFAULT 0",
  ]);
}

/**
 * XP semantics (bot main.py): levels.xp is progress WITHIN the current level
 * (0 <= xp < xpNeeded(level) on the normal curve), level starts at 1.
 * Arcane-style boards carry CUMULATIVE total XP instead. Imports convert
 * cumulative -> (level, within-level xp) here, before writing Turso, so
 * Turso / export / bot all share the bot semantics. Export entries carry
 * xp (within-level), total_xp (cumulative on the normal curve) and
 * xp_semantics: "within_level" so a re-import is unambiguous.
 * The imported level is authoritative: within-level xp is
 * clamp(total - cumulativeXpToLevel(level), 0, xpNeeded(level) - 1).
 * (Admin-curve users may differ; import cannot know admin status.)
 */
export function xpNeeded(level) {
  const l = Math.max(1, Math.floor(level) || 1);
  return 5 * l * l + 50 * l + 100;
}

/** Cumulative XP needed to REACH `level` from level 1 / xp 0. */
export function cumulativeXpToLevel(level) {
  const l = Math.max(1, Math.floor(level) || 1);
  const n = l - 1;
  // sum_{i=1}^{n} (5i^2 + 50i + 100)
  return Math.round((5 * n * (n + 1) * (2 * n + 1)) / 6 + 25 * n * (n + 1) + 100 * n);
}

export function convertCumulativeXp(level, totalXp) {
  const lvl = Math.min(100000, Math.max(1, Math.floor(level) || 1));
  const total = Math.max(0, Math.floor(totalXp) || 0);
  const within = total - cumulativeXpToLevel(lvl);
  return {
    level: lvl,
    xp: Math.min(xpNeeded(lvl) - 1, Math.max(0, within)),
  };
}

export function totalXpOf(level, xpWithin) {
  return cumulativeXpToLevel(level) + Math.max(0, Math.floor(xpWithin) || 0);
}

function rowToObj(columns, row) {
  const o = {};
  columns.forEach((c, i) => {
    o[c] = row[i];
  });
  return o;
}

export function normalizeEntry(r) {
  const user_id = String(
    r.user_id || r.id || r.userId || r.uid || (r.user && (r.user.id || r.user_id)) || ""
  ).trim();
  if (!/^\d{5,20}$/.test(user_id)) return null;
  let level = parseInt(r.level ?? r.lvl ?? r.rank, 10);
  if (!Number.isFinite(level)) level = 1;
  level = Math.min(100000, Math.max(1, level)); // bot levels start at 1 (Arcane 0 -> 1)

  // Resolve XP to bot semantics (within-level). Explicit markers win:
  // xp_semantics "within_level"/"cumulative", or a total_xp field.
  // Otherwise heuristic: xp >= xpNeeded(level) cannot be within-level
  // progress, so it must be a cumulative total (Arcane-style).
  let xp;
  const totalRaw = r.total_xp ?? r.cumulative_xp;
  const xpRaw = parseInt(r.xp ?? r.exp, 10);
  if (r.xp_semantics === "within_level" && Number.isFinite(xpRaw)) {
    xp = Math.max(0, xpRaw);
  } else if (totalRaw != null && Number.isFinite(parseInt(totalRaw, 10))) {
    ({ level, xp } = convertCumulativeXp(level, parseInt(totalRaw, 10)));
  } else if (r.xp_semantics === "cumulative" && Number.isFinite(xpRaw)) {
    ({ level, xp } = convertCumulativeXp(level, xpRaw));
  } else if (Number.isFinite(xpRaw) && xpRaw >= xpNeeded(level)) {
    ({ level, xp } = convertCumulativeXp(level, xpRaw));
  } else {
    xp = Number.isFinite(xpRaw) ? Math.max(0, xpRaw) : 0;
  }

  // count_67 unknown (name-based Arcane rows, entries without the field)
  // stays null so merge/replace preserves the existing count instead of
  // wiping it to 0. An explicit value (including 0) is honoured.
  const countRaw = r.count_67 ?? r.message_count ?? r.messages;
  let count_67 = null;
  if (countRaw != null && countRaw !== "") {
    const c = parseInt(countRaw, 10);
    count_67 = Number.isFinite(c) ? Math.max(0, c) : null;
  }
  return { user_id, xp, level, count_67 };
}

export function normalizeList(list) {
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
  return out.slice(0, 10000);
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
      rows.push({
        user_id: parts[0],
        level: parts[1],
        xp: parts[2] || 0,
        count_67: parts[3] !== undefined && parts[3] !== "" ? parts[3] : null,
        // Own CSV/TXT export: 5th column total_xp, xp is within-level.
        ...(parts[4] !== undefined && parts[4] !== ""
          ? { total_xp: parts[4], xp_semantics: "within_level" }
          : {}),
      });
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
    // Arcane xp is a cumulative total and carries no count_67.
    entries: (resolved.matched || [])
      .map((m) =>
        normalizeEntry({ user_id: m.user_id, level: m.level, total_xp: m.xp, count_67: null })
      )
      .filter(Boolean),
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
    // Page through the whole board (previously silently truncated at 1000).
    const entries = [];
    // 5000/page: the 50k cap is at most 10 subrequests (was 50 pages
    // of 1000, which alone could exhaust the 50-subrequest limit).
    const PAGE = 5000;
    const CAP = 50000;
    let truncated = false;
    for (let offset = 0; ; offset += PAGE) {
      const rr = await tursoExecute(
        env,
        `SELECT user_id, xp, level, count_67 FROM levels WHERE guild_id = ?
         ORDER BY level DESC, xp DESC, user_id ASC LIMIT ? OFFSET ?`,
        [guildId, PAGE, offset]
      );
      const rows = rr.rows || [];
      for (const row of rows) {
        const o = rowToObj(rr.columns, row);
        const level = Math.max(1, parseInt(o.level, 10) || 1);
        const xp = Math.max(0, parseInt(o.xp, 10) || 0);
        entries.push({
          user_id: String(o.user_id),
          xp, // within-level progress (bot semantics)
          total_xp: totalXpOf(level, xp),
          xp_semantics: "within_level",
          level,
          count_67: parseInt(o.count_67, 10) || 0,
        });
      }
      if (rows.length < PAGE) break;
      if (entries.length >= CAP) {
        truncated = true;
        break;
      }
    }
    return json({
      ok: true,
      guild_id: guildId,
      entries,
      count: entries.length,
      truncated,
      xp_semantics: "within_level",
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
    const importTs = Date.now();

    // Preserve count_67 where the import does not know it (name-based rows).
    if (entries.some((e) => e.count_67 == null)) {
      // Only the imported ids matter: IN-chunks of 1000 (entries cap is
      // 10000, so <=10 subrequests) instead of paging the whole guild
      // board 1000 rows at a time with no bound.
      const existing = new Map();
      const needIds = entries.filter((e) => e.count_67 == null).map((e) => e.user_id);
      for (let i = 0; i < needIds.length; i += 1000) {
        const chunk = needIds.slice(i, i + 1000);
        const rr = await tursoExecute(
          env,
          `SELECT user_id, count_67 FROM levels WHERE guild_id = ? AND user_id IN (${chunk.map(() => "?").join(",")})`,
          [guildId, ...chunk]
        );
        for (const row of rr.rows || []) {
          const o = rowToObj(rr.columns, row);
          existing.set(String(o.user_id), parseInt(o.count_67, 10) || 0);
        }
      }
      for (const e of entries) {
        if (e.count_67 == null) e.count_67 = existing.get(e.user_id) || 0;
      }
    }
    for (const e of entries) if (e.count_67 == null) e.count_67 = 0;

    // Stage first (chunked), then swap in one small batch, then touch the
    // marker. The bot only consumes an import whose marker is newer than
    // the last one it applied, and its progress sync refuses to push levels
    // while an import is pending — imported rows can no longer be deleted
    // or overwritten before the bot applies them. Mode rides in `source`
    // (dashboard_import:replace|merge) so the bot knows whether rows absent
    // from the import must be removed locally.
    await tursoExecute(env, "DELETE FROM levels_import_staging WHERE guild_id = ?", [guildId]);
    const stage = entries.map((e) => ({
      sql: `INSERT INTO levels_import_staging (guild_id, user_id, xp, level, count_67, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(guild_id, user_id) DO UPDATE SET
              xp = excluded.xp, level = excluded.level,
              count_67 = excluded.count_67, updated_at = excluded.updated_at`,
      args: [guildId, e.user_id, e.xp, e.level, e.count_67, importTs],
    }));
    // 1000 statements per pipeline: a 10000-entry import is 10
    // subrequests (chunking by 40 made it 250 and blew the limit).
    for (let i = 0; i < stage.length; i += 1000) await tursoBatch(env, stage.slice(i, i + 1000));

    const swap = [];
    if (mode === "replace") {
      swap.push({
        sql: `DELETE FROM levels WHERE guild_id = ? AND user_id NOT IN
              (SELECT user_id FROM levels_import_staging WHERE guild_id = ?)`,
        args: [guildId, guildId],
      });
    }
    swap.push({
      sql: `INSERT INTO levels (guild_id, user_id, xp, level, count_67, updated_at)
            SELECT guild_id, user_id, xp, level, count_67, updated_at
            FROM levels_import_staging WHERE guild_id = ?
            ON CONFLICT(guild_id, user_id) DO UPDATE SET
              xp = excluded.xp, level = excluded.level,
              count_67 = excluded.count_67, updated_at = excluded.updated_at`,
      args: [guildId],
    });
    swap.push({
      sql: "DELETE FROM levels_import_staging WHERE guild_id = ?",
      args: [guildId],
    });
    await tursoBatch(env, swap);
    const updated_at = await touchSyncMeta(env, "levels", guildId, "dashboard_import:" + mode);
    return json({
      ok: true,
      guild_id: guildId,
      mode,
      imported: entries.length,
      updated_at,
      xp_semantics: "within_level",
      sample: entries.slice(0, 8),
      ...meta,
    });
  } catch (e) {
    return json({ error: "turso_write_failed" }, 500);
  }
}
