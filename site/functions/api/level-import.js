import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";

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

function normalizeLevelup(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  return {
    channel_id: String(o.channel_id || "").trim(),
    message: String(o.message || "").slice(0, 500),
    reply_mode: Number(o.reply_mode) === 1 ? 1 : 0,
    admin_xp_per_level: Math.max(
      1,
      Math.min(100000, parseInt(o.admin_xp_per_level, 10) || 500)
    ),
  };
}

function normalizeRoles(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const r of list) {
    const level = parseInt(r.level ?? r.lvl ?? r.rank, 10);
    const role_id = String(r.role_id || r.roleId || r.role || "").trim();
    if (!Number.isFinite(level) || level < 1 || level > 10000) continue;
    if (!/^\d{5,20}$/.test(role_id)) continue;
    const key = String(level);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ level, role_id });
  }
  out.sort((a, b) => a.level - b.level);
  return out;
}

function parseJsonConfig(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (Array.isArray(data)) {
    return { levelup: normalizeLevelup({}), roles: normalizeRoles(data), format: "json-roles-array" };
  }
  if (data && typeof data === "object") {
    const levelup = normalizeLevelup(data.levelup || data);
    const roles = normalizeRoles(data.roles || data.level_roles || data.rewards || []);
    return { levelup, roles, format: "json-config" };
  }
  return null;
}

function parseDelimited(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const roles = [];
  let levelup = null;
  for (const line of lines) {
    if (line.startsWith("#") || line.startsWith("//")) continue;
    const kv = line.match(/^(channel_id|message|reply_mode|admin_xp_per_level)\s*[=:]\s*(.*)$/i);
    if (kv) {
      levelup = levelup || {};
      levelup[kv[1].toLowerCase()] = kv[2];
      continue;
    }
    const parts = line.split(/[,;\t|]/).map((p) => p.trim().replace(/^"|"$/g, ""));
    if (parts.length >= 2 && /^\d+$/.test(parts[0])) {
      roles.push({ level: parts[0], role_id: parts[1] });
    }
  }
  if (!roles.length && !levelup) return null;
  return {
    levelup: normalizeLevelup(levelup || {}),
    roles: normalizeRoles(roles),
    format: "delimited",
  };
}

function parseLeaderboardPayload(data) {
  if (!data || typeof data !== "object") return null;
  const players =
    data.players ||
    data.leaderboard ||
    data.members ||
    (Array.isArray(data) ? data : null);
  if (!Array.isArray(players) || !players.length) return null;
  return {
    kind: "leaderboard",
    count: players.length,
    sample: players.slice(0, 5).map((p) => ({
      id: String(p.id || p.user_id || p.userId || ""),
      level: p.level ?? p.lvl,
      xp: p.xp ?? p.detailed_xp,
      username: p.username || p.name || (p.user && p.user.username) || "",
    })),
    note:
      "This URL is a public XP leaderboard, not level-role rewards. It cannot overwrite role rewards. Export/import .json/.csv of roles instead.",
  };
}

function tryParseText(text) {
  const t = String(text || "").trim();
  if (!t) return { error: "empty" };
  const asJson = parseJsonConfig(t);
  if (asJson && (asJson.roles.length || asJson.levelup.channel_id || asJson.levelup.message)) {
    return { ok: true, ...asJson };
  }
  try {
    const data = JSON.parse(t);
    const lb = parseLeaderboardPayload(data);
    if (lb) return { ok: false, leaderboard: lb };
  } catch (_) {}
  const delim = parseDelimited(t);
  if (delim && delim.roles.length) return { ok: true, ...delim };
  if (asJson) return { ok: true, ...asJson };
  return { error: "unrecognized_format", message: "Need JSON config, or CSV lines: level,role_id" };
}

async function fetchUrl(url) {
  const res = await fetch(url, {
    headers: {
      "user-agent": "67-bot-level-import/1.0",
      accept: "application/json, text/plain, text/html;q=0.5",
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

  if (body.text != null && String(body.text).trim()) {
    const parsed = tryParseText(String(body.text));
    if (parsed.error) return json(parsed, 400);
    if (parsed.leaderboard) return json({ ok: false, ...parsed }, 200);
    return json({
      ok: true,
      levelup: parsed.levelup,
      roles: parsed.roles,
      format: parsed.format,
      source: "text",
    });
  }

  const url = String(body.url || "").trim();
  if (!url || !/^https?:\/\//i.test(url)) {
    return json({ error: "need_text_or_url" }, 400);
  }

  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return json({ error: "bad_url" }, 400);
  }

  const guildFromUrl = extractGuildIdFromUrl(url);
  if (guildFromUrl && !(await userCanManageGuild(session.access_token, guildFromUrl))) {
    return json({ error: "forbidden" }, 403);
  }
  const candidates = [url];
  if (host.includes("mee6.xyz") && guildFromUrl) {
    candidates.unshift(
      `https://mee6.xyz/api/plugins/levels/leaderboard/${guildFromUrl}?limit=100`
    );
  }
  if (host.includes("arcane.bot") && guildFromUrl) {
    candidates.push(
      `https://api.arcane.bot/leaderboard/${guildFromUrl}`,
      `https://arcane.bot/api/leaderboard/${guildFromUrl}`
    );
  }

  const attempts = [];
  for (const cand of candidates.slice(0, 4)) {
    try {
      const { status, ct, text } = await fetchUrl(cand);
      attempts.push({ url: cand, status, ct: ct.slice(0, 40), bytes: text.length });
      if (status >= 400) continue;

      if (ct.includes("json") || text.trim().startsWith("{") || text.trim().startsWith("[")) {
        const parsed = tryParseText(text);
        if (parsed.ok) {
          return json({
            ok: true,
            levelup: parsed.levelup,
            roles: parsed.roles,
            format: parsed.format,
            source: "url",
            fetched: cand,
            attempts,
          });
        }
        if (parsed.leaderboard) {
          return json({
            ok: false,
            error: "leaderboard_not_config",
            message: parsed.leaderboard.note,
            leaderboard: parsed.leaderboard,
            fetched: cand,
            attempts,
          });
        }
      }

      if (ct.includes("html") || text.includes("<!doctype") || text.includes("<html")) {
        attempts[attempts.length - 1].note = "html_spa";
        continue;
      }

      const delim = parseDelimited(text);
      if (delim && delim.roles.length) {
        return json({
          ok: true,
          levelup: delim.levelup,
          roles: delim.roles,
          format: "delimited",
          source: "url",
          fetched: cand,
          attempts,
        });
      }
    } catch (e) {
      attempts.push({ url: cand, error: String(e && e.message ? e.message : e) });
    }
  }

  return json(
    {
      ok: false,
      error: "import_failed",
      message:
        "Could not extract level-role config from that URL. Public leaderboard pages (Arcane/MEE6) only show XP ranks, not reward roles. Export/import a .json or .csv of level,role_id instead.",
      attempts,
    },
    422
  );
}
