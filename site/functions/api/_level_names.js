/** Parse copied leaderboard text that has usernames, not Discord IDs. */

export function parseXpToken(raw) {
  const s = String(raw || "").replace(/,/g, "").trim();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
  if (!m) return null;
  let n = parseFloat(m[1]);
  const suf = (m[2] || "").toLowerCase();
  if (suf === "k") n *= 1000;
  if (suf === "m") n *= 1000000;
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

const SKIP = /^(rank|level|lvl|xp|exp|username|user|name|#)$/i;

export function parseNameBoard(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (SKIP.test(line)) continue;
    const next = lines[i + 1] || "";
    const isRank = /^\d{1,4}\.?$/.test(line);
    const nameLine = isRank ? next : line;
    if (!nameLine || !/^@?[A-Za-z0-9._]{2,32}$/.test(nameLine.replace(/^@/, ""))) {
      continue;
    }
    if (/^\d{17,20}$/.test(nameLine.replace(/^@/, ""))) continue;
    const base = isRank ? i + 1 : i;
    const username = lines[base].replace(/^@/, "").trim();
    const level = parseInt(lines[base + 1], 10);
    const xp = parseXpToken(lines[base + 2] || "0");
    if (!username || !Number.isFinite(level) || level < 0 || level > 100000) continue;
    if (xp == null) continue;
    rows.push({ username, level, xp });
    i = base + 2;
  }
  const seen = new Set();
  return rows.filter((r) => {
    const k = r.username.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).slice(0, 1000);
}

export async function resolveNamesInGuild(env, guildId, rows) {
  const token = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  if (!token) {
    return { error: "bot_token_missing", matched: [], unmatched: rows.map((r) => r.username) };
  }
  const headers = { Authorization: `Bot ${token}` };
  // Subrequest budget: the old code did one members/search fetch PER NAME
  // (rows cap is 1000), so any name import over ~45 rows blew Cloudflare's
  // 50-subrequest limit. Instead page the member list (1000/page, max 10
  // pages) and match locally; names still unmatched after that (huge
  // guild, or list unavailable) fall back to per-name search with a hard
  // budget of 15 more fetches. Worst case 25 subrequests here.
  const byName = new Map();
  let after = "";
  for (let page = 0; page < 10; page++) {
    let members = null;
    try {
      const res = await fetch(
        `https://discord.com/api/v10/guilds/${guildId}/members?limit=1000` +
          (after ? `&after=${after}` : ""),
        { headers }
      );
      if (res.status === 403 || res.status === 401) {
        return {
          error: "members_intent",
          message: "Bot cannot search this server's members.",
          matched: [],
          unmatched: rows.map((r) => r.username),
        };
      }
      if (res.ok) members = await res.json();
    } catch (_) {
      members = null;
    }
    if (!Array.isArray(members)) break;
    for (const m of members) {
      const u = m.user || {};
      if (!u.id) continue;
      for (const variant of [u.username, u.global_name, m.nick]) {
        const k = String(variant || "").toLowerCase();
        if (k && !byName.has(k)) byName.set(k, String(u.id));
      }
    }
    if (members.length < 1000) break;
    after = String(members[members.length - 1]?.user?.id || "");
    if (!after) break;
  }

  const matched = [];
  const unmatched = [];
  let searchBudget = 15;
  for (const row of rows) {
    const want = row.username.toLowerCase();
    let userId = byName.get(want) || null;
    if (!userId && searchBudget > 0) {
      searchBudget--;
      let members = [];
      try {
        const q = encodeURIComponent(row.username.slice(0, 32));
        const res = await fetch(
          `https://discord.com/api/v10/guilds/${guildId}/members/search?query=${q}&limit=10`,
          { headers }
        );
        if (res.status === 403 || res.status === 401) {
          return {
            error: "members_intent",
            message: "Bot cannot search this server's members.",
            matched,
            unmatched: rows.map((r) => r.username),
          };
        }
        if (res.ok) members = await res.json();
      } catch (_) {
        members = [];
      }
      const hit = (Array.isArray(members) ? members : []).find((m) => {
        const u = m.user || {};
        return (
          String(u.username || "").toLowerCase() === want ||
          String(u.global_name || "").toLowerCase() === want ||
          String(m.nick || "").toLowerCase() === want
        );
      });
      if (hit && hit.user && hit.user.id) userId = String(hit.user.id);
    }
    if (userId) {
      matched.push({
        user_id: userId,
        level: row.level,
        xp: row.xp,
        count_67: 0,
        username: row.username,
      });
    } else {
      unmatched.push(row.username);
    }
  }
  return { matched, unmatched };
}
