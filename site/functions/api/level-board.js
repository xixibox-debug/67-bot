import { getCookie, openSession } from "../_lib/session.js";
import {
  tursoConfigured,
  tursoExecute,
  tursoBatch,
  touchSyncMeta,
} from "../_lib/turso.js";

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
  if ((!xp || xp === 0) && Array.isArray(r.detailed_xp) && r.detailed_xp.length) {
    const last = r.detailed_xp[r.detailed_xp.length - 1];
    const n = parseInt(last, 10);
    if (Number.isFinite(n) && n > 0) xp = n;
  }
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
  if (Array.isArray(data)) {
    return { entries: normalizeList(data), format: "json-array" };
  }
  if (data && typeof data === "object") {
    const list =
      data.entries ||
      data.players ||
      data.leaderboard ||
      data.members ||
      data.levels ||
      data.rows ||
      null;
    if (Array.isArray(list)) {
      return { entries: normalizeList(list), format: "json-object" };
    }
  }
  return null;
}

function parseDelimitedBoard(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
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
        count_67: parts[3] || 0,
      });
    }
  }
  const entries = normalizeList(rows);
  if (!entries.length) return null;
  return { entries, format: "delimited" };
}

function htmlToText(html) {
  let s = String(html || "");
  s = s.replace(/<script[\s\S]*?<\/script>/gi, "\n");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, "\n");
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n");
  s = s.replace(/<[^>]+>/g, " ");
  s = s.replace(/&nbsp;/g, " ").replace(/&/g, "&");
  s = s.replace(/[ \t]+/g, " ");
  s = s.replace(/\n+/g, "\n");
  return s;
}

function extractEmbeddedJson(html) {
  const found = [];
  const re = /<script[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const body = m[1].trim();
    if (!body || body.length < 20) continue;
    const assigns = body.match(
      /(?:window\.__[A-Z_]+|__NEXT_DATA__)\s*=\s*(\{[\s\S]*?\})\s*;?\s*$/m
    );
    if (assigns) {
      try {
        found.push(JSON.parse(assigns[1]));
      } catch (_) {}
    }
    if (body.startsWith("{") || body.startsWith("[")) {
      try {
        found.push(JSON.parse(body));
      } catch (_) {}
    }
    const players = body.match(/"players"\s*:\s*(\[[\s\S]*?\])/);
    if (players) {
      try {
        found.push({ players: JSON.parse(players[1]) });
      } catch (_) {}
    }
  }
  return found;
}

function parseLooseBoardText(text) {
  const plain = htmlToText(text);
  const lines = plain.split(/\n/).map((l) => l.trim()).filter(Boolean);
  const rows = [];

  for (const line of lines) {
    const ids = line.match(/\b\d{17,20}\b/g);
    if (!ids || !ids.length) continue;
    const user_id = ids[0];
    let level = null;
    let xp = null;
    const lvM = line.match(/(?:level|lvl|lv\.?)\s*[:#]?\s*(\d{1,5})/i);
    if (lvM) level = parseInt(lvM[1], 10);
    const xpM = line.match(/(?:xp|exp)\s*[:#]?\s*([\d,]+)/i);
    if (xpM) xp = parseInt(xpM[1].replace(/,/g, ""), 10);
    if (level == null || xp == null) {
      const after = line.slice(line.indexOf(user_id) + user_id.length);
      const nums = (after.match(/\d[\d,]*/g) || []).map((n) =>
        parseInt(n.replace(/,/g, ""), 10)
      );
      if (level == null && nums[0] != null && nums[0] <= 100000) level = nums[0];
      if (xp == null && nums[1] != null) xp = nums[1];
      if (xp == null) xp = 0;
    }
    if (level == null) continue;
    rows.push({ user_id, level, xp: xp || 0 });
  }

  if (rows.length < 3) {
    const idRe = /\b(\d{17,20})\b/g;
    let im;
    const positions = [];
    while ((im = idRe.exec(plain))) {
      positions.push({ id: im[1], index: im.index });
    }
    for (const p of positions) {
      const window = plain.slice(p.index, p.index + 120);
      const lvM = window.match(/(?:level|lvl|lv\.?)\s*[:#]?\s*(\d{1,5})/i);
      const xpM = window.match(/(?:xp|exp)\s*[:#]?\s*([\d,]+)/i);
      let level = lvM ? parseInt(lvM[1], 10) : null;
      let xp = xpM ? parseInt(xpM[1].replace(/,/g, ""), 10) : 0;
      if (level == null) {
        const nums = (window.match(/\d[\d,]*/g) || [])
          .map((n) => parseInt(n.replace(/,/g, ""), 10))
          .filter((n) => String(n) !== p.id);
        if (nums[0] != null && nums[0] <= 100000) level = nums[0];
        if (nums[1] != null) xp = nums[1];
      }
      if (level != null) rows.push({ user_id: p.id, level, xp: xp || 0 });
    }
  }

  const entries = normalizeList(rows);
  if (!entries.length) return null;
  return { entries, format: "loose-text" };
}

function tryParseBoard(text) {
  const t = String(text || "").trim();
  if (!t) return { error: "empty" };

  const j = parseJsonBoard(t);
  if (j && j.entries.length) return { ok: true, ...j };

  if (/<html|<script|<!doctype/i.test(t)) {
    for (const blob of extractEmbeddedJson(t)) {
      const p = parseJsonBoard(JSON.stringify(blob));
      if (p && p.entries.length) return { ok: true, ...p, format: "embedded-json" };
      const stack = [blob];
      while (stack.length) {
        const cur = stack.pop();
        if (!cur || typeof cur !== "object") continue;
        if (Array.isArray(cur)) {
          const n = normalizeList(cur);
          if (n.length >= 1 && n[0].user_id) {
            return { ok: true, entries: n, format: "embedded-array" };
          }
          cur.forEach((x) => stack.push(x));
        } else {
          for (const v of Object.values(cur)) stack.push(v);
        }
      }
    }
  }

  const delim = parseDelimitedBoard(t);
  if (delim && delim.entries.length) return { ok: true, ...delim };

  const loose = parseLooseBoardText(t);
  if (loose && loose.entries.length) return { ok: true, ...loose };

  if (j) return { ok: true, entries: [], format: j.format, warning: "no_valid_rows" };

  return {
    error: "unrecognized_format",
    message:
      "No player rows found. Paste table text (user_id + level), CSV, or a page that embeds IDs in HTML. Empty SPA shells need copy-paste of the visible list.",
  };
}

async function fetchUrl(url) {
  const res = await fetch(url, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      accept: "text/html,application/json,text/plain,*/*",
      "accept-language": "en-US,en;q=0.9",
    },
    redirect: "follow",
  });
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const text = await res.text();
  return { status: res.status, ct, text };
}

function extractGuildIdFromUrl(u) {
  const m = String(u).match(/(\d{17,20})/);
  return m ? m[1] : null;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const guildId = (url.searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!tursoConfigured(env)) {
    return json({ ok: true, guild_id: guildId, entries: [], warning: "turso_not_configured" });
  }

  try {
    await ensureLevelsTable(env);
    const rr = await tursoExecute(
      env,
      `SELECT user_id, xp, level, count_67 FROM levels
       WHERE guild_id = ?
       ORDER BY level DESC, xp DESC
       LIMIT 1000`,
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
    return json(
      { error: "turso_read_failed", message: String(e && e.message ? e.message : e) },
      500
    );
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

  const mode = body.mode === "merge" ? "merge" : "replace";
  let entries = null;
  let meta = {};

  if (Array.isArray(body.entries)) {
    entries = normalizeList(body.entries);
    meta.source = "entries";
  } else if (body.text != null && String(body.text).trim()) {
    const parsed = tryParseBoard(String(body.text));
    if (parsed.error) return json(parsed, 400);
    entries = parsed.entries || [];
    meta = { source: "text", format: parsed.format };
    if (!entries.length) {
      return json(
        {
          ok: false,
          error: "no_rows",
          message: parsed.message || "No player rows parsed from text",
        },
        422
      );
    }
  } else if (body.url) {
    const url = String(body.url).trim();
    if (!/^https?:\/\//i.test(url)) return json({ error: "bad_url" }, 400);
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch {
      return json({ error: "bad_url" }, 400);
    }
    const gid = extractGuildIdFromUrl(url);
    const candidates = [url];
    if (host.includes("mee6.xyz") && gid) {
      candidates.unshift(
        `https://mee6.xyz/api/plugins/levels/leaderboard/${gid}?limit=1000&page=0`
      );
    }
    if (host.includes("arcane.bot") && gid) {
      candidates.push(
        `https://arcane.bot/api/guilds/${gid}/leaderboard`,
        `https://arcane.bot/api/leaderboard/${gid}`
      );
    }

    const attempts = [];
    for (const cand of candidates.slice(0, 6)) {
      try {
        const { status, ct, text } = await fetchUrl(cand);
        attempts.push({
          url: cand,
          status,
          bytes: text.length,
          ct: (ct || "").slice(0, 40),
        });
        const parsed = tryParseBoard(text);
        if (parsed.ok && parsed.entries && parsed.entries.length) {
          entries = parsed.entries;
          meta = {
            source: "url",
            fetched: cand,
            format: parsed.format,
            attempts,
          };
          break;
        }
        attempts[attempts.length - 1].parse = parsed.error || "no_rows";
      } catch (e) {
        attempts.push({ url: cand, error: String(e && e.message ? e.message : e) });
      }
    }
    if (!entries) {
      return json(
        {
          ok: false,
          error: "import_failed",
          message:
            "Could not extract player rows from that URL. SPA pages (Arcane) often ship empty HTML — open the page, select the list (≤1000), copy, and paste into the box instead.",
          attempts,
        },
        422
      );
    }
  } else {
    return json({ error: "need_entries_text_or_url" }, 400);
  }

  if (body.dry_run) {
    return json({
      ok: true,
      dry_run: true,
      guild_id: guildId,
      count: entries.length,
      sample: entries.slice(0, 8),
      mode,
      ...meta,
    });
  }

  if (!tursoConfigured(env)) {
    return json({ error: "turso_not_configured" }, 500);
  }

  try {
    await ensureLevelsTable(env);
    const stmts = [];
    if (mode === "replace") {
      stmts.push({
        sql: "DELETE FROM levels WHERE guild_id = ?",
        args: [guildId],
      });
    }
    for (const e of entries) {
      if (mode === "merge") {
        stmts.push({
          sql: `INSERT INTO levels (guild_id, user_id, xp, level, count_67)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(guild_id, user_id) DO UPDATE SET
                  xp = excluded.xp,
                  level = excluded.level,
                  count_67 = excluded.count_67`,
          args: [guildId, e.user_id, e.xp, e.level, e.count_67],
        });
      } else {
        stmts.push({
          sql: `INSERT INTO levels (guild_id, user_id, xp, level, count_67)
                VALUES (?, ?, ?, ?, ?)`,
          args: [guildId, e.user_id, e.xp, e.level, e.count_67],
        });
      }
    }
    for (let i = 0; i < stmts.length; i += 40) {
      await tursoBatch(env, stmts.slice(i, i + 40));
    }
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
    return json(
      { error: "turso_write_failed", message: String(e && e.message ? e.message : e) },
      500
    );
  }
}
