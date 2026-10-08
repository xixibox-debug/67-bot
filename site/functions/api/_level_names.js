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
  const matched = [];
  const unmatched = [];
  for (const row of rows) {
    const q = encodeURIComponent(row.username.slice(0, 32));
    let members = [];
    try {
      const res = await fetch(
        `https://discord.com/api/v10/guilds/${guildId}/members/search?query=${q}&limit=10`,
        { headers: { Authorization: `Bot ${token}` } }
      );
      if (res.status === 403 || res.status === 401) {
        return {
          error: "members_intent",
          message: "Bot cannot search this server's members (need Server Members Intent).",
          matched,
          unmatched: rows.map((r) => r.username),
        };
      }
      if (res.ok) members = await res.json();
    } catch (_) {
      members = [];
    }
    const want = row.username.toLowerCase();
    const hit = (Array.isArray(members) ? members : []).find((m) => {
      const u = m.user || {};
      return (
        String(u.username || "").toLowerCase() === want ||
        String(u.global_name || "").toLowerCase() === want ||
        String(m.nick || "").toLowerCase() === want
      );
    });
    if (hit && hit.user && hit.user.id) {
      matched.push({
        user_id: String(hit.user.id),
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
