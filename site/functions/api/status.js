// Bot heartbeats every 180s (main.py status_heartbeat). Grace must
// exceed two intervals plus KV propagation / request jitter, or a
// healthy bot flaps offline between beats (3min grace == one interval
// did exactly that). One missed beat (360s gap) stays online; two
// missed beats (~540s) correctly read offline.
const ONLINE_GRACE_MS = 8 * 60 * 1000;

function botToken(env) {
  return String(env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      // Never cache: a cached copy serves a stale online flag /
      // last_seen for up to max-age past the real heartbeat.
      "cache-control": "no-store",
    },
  });
}

/** Sum approximate_member_count across all guilds the bot is in. */
async function fetchGuildStats(token) {
  let servers = 0;
  let members = 0;
  let after = null;
  // 15 pages x 200 = 3000 guilds max, keeping worst case at 17
  // subrequests (15 Discord + 2 KV) under the 50 limit.
  for (let page = 0; page < 15; page++) {
    const q = new URLSearchParams({ limit: "200", with_counts: "true" });
    if (after) q.set("after", after);
    const res = await fetch(
      "https://discord.com/api/v10/users/@me/guilds?" + q.toString(),
      { headers: { Authorization: "Bot " + token } }
    );
    if (!res.ok) {
      return { servers: null, members: null, error: "discord_" + res.status };
    }
    const list = await res.json().catch(() => null);
    if (!Array.isArray(list) || !list.length) break;
    servers += list.length;
    for (const g of list) {
      const n = Number(g.approximate_member_count);
      if (Number.isFinite(n)) members += n;
    }
    if (list.length < 200) break;
    after = String(list[list.length - 1].id);
  }
  return { servers, members, error: null };
}

/**
 * Isolate cache for fetchGuildStats. /api/status is public and
 * unauthenticated; without this, every hit paged Discord's
 * /users/@me/guilds (up to 15 subrequests) with the bot token — a
 * trivial way to burn the bot's rate limit. Only the shared,
 * public servers/members totals are cached (60s; failures 15s so a
 * Discord outage is not hammered either); online/last_seen/uptime
 * are still computed fresh from KV on every request, so the online
 * flag never goes stale. Single-flight: concurrent hits share one
 * in-flight fetch.
 */
const GUILD_STATS_TTL_MS = 60_000;
const GUILD_STATS_ERROR_TTL_MS = 15_000;
let _guildStatsCache = null; // { at, ttl, value } | { promise }

export function clearStatusGuildStatsCache() {
  _guildStatsCache = null;
}

async function fetchGuildStatsCached(token) {
  const hit = _guildStatsCache;
  if (hit && hit.value && Date.now() - hit.at < hit.ttl) return hit.value;
  if (hit && hit.promise) return hit.promise;
  const promise = (async () => {
    let value;
    try {
      value = await fetchGuildStats(token);
    } catch (_) {
      value = { servers: null, members: null, error: "discord_fetch_failed" };
    }
    _guildStatsCache = {
      at: Date.now(),
      ttl: value.error ? GUILD_STATS_ERROR_TTL_MS : GUILD_STATS_TTL_MS,
      value,
    };
    return value;
  })();
  _guildStatsCache = { promise };
  return promise;
}

function computeUptime(events, now, lastSeen, online) {
  const list = Array.isArray(events) ? events : [];
  const windows = [
    ["uptime_24h", 24 * 3600 * 1000],
    ["uptime_7d", 7 * 24 * 3600 * 1000],
    ["uptime_30d", 30 * 24 * 3600 * 1000],
    ["uptime_90d", 90 * 24 * 3600 * 1000],
  ];
  const out = {};
  const openGaps = [];
  if (!online && lastSeen && now - lastSeen > ONLINE_GRACE_MS) {
    openGaps.push({ from: lastSeen, to: now });
  }
  for (const [key, winMs] of windows) {
    const start = now - winMs;
    let down = 0;
    for (const e of list) {
      if (e.type !== "outage") continue;
      const a = Number(e.from) || 0;
      const b = Number(e.to) || 0;
      if (!a || !b || b <= start) continue;
      const from = Math.max(a, start);
      const to = Math.min(b, now);
      if (to > from) down += to - from;
    }
    for (const g of openGaps) {
      const from = Math.max(g.from, start);
      const to = Math.min(g.to, now);
      if (to > from) down += to - from;
    }
    const up = Math.max(0, winMs - down);
    out[key] = Math.round((up / winMs) * 10000) / 100;
  }
  return out;
}

function computeStreak(events, now, lastSeen, online) {
  if (!online || !lastSeen) return null;
  const list = Array.isArray(events) ? events : [];
  let since = null;
  for (const e of list) {
    if (e.type !== "outage") continue;
    const to = Number(e.to) || 0;
    if (to && (since == null || to > since)) since = to;
  }
  if (since == null) {
    if (!list.length) return { streak_ms: null, streak: null };
    let earliest = null;
    for (const e of list) {
      const a = Number(e.from) || Number(e.at) || 0;
      if (a && (earliest == null || a < earliest)) earliest = a;
    }
    since = earliest || lastSeen;
  }
  const ms = Math.max(0, now - since);
  return { streak_ms: ms, streak: formatStreak(ms) };
}

function formatStreak(ms) {
  if (ms == null || !Number.isFinite(ms)) return null;
  const sec = Math.floor(ms / 1000);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return d + "d " + h + "h";
  if (h > 0) return h + "h " + m + "m";
  return m + "m";
}

/** Prefer bot-reported WS latency from heartbeat; never use CF→Discord REST as the public figure. */
function pickLatency(meta) {
  if (!meta) return null;
  const candidates = [
    meta.ws_latency_ms,
    meta.latency_ms,
    meta.latency,
  ];
  let best = null;
  for (const c of candidates) {
    const n = Number(c);
    if (!Number.isFinite(n) || n < 0) continue;
    // discord.py can report float seconds rarely — normalize
    const ms = n > 0 && n < 1 ? Math.round(n * 1000) : Math.round(n);
    if (best == null || ms < best) best = ms;
  }
  return best;
}

export async function onRequestGet(context) {
  const { env } = context;
  const now = Date.now();
  const token = botToken(env);

  let meta = null;
  let events = [];
  if (env.STATUS_KV) {
    try {
      const metaRaw = await env.STATUS_KV.get("meta");
      const eventsRaw = await env.STATUS_KV.get("events");
      meta = metaRaw ? JSON.parse(metaRaw) : null;
      events = eventsRaw ? JSON.parse(eventsRaw) : [];
    } catch (_) {}
  }

  const last_seen = meta?.last_seen ?? null;
  const online = !!(last_seen && now - last_seen < ONLINE_GRACE_MS);
  const heartbeatGuilds = meta?.guilds ?? null;

  // Latency: ONLY from bot heartbeat (WebSocket RTT). CF REST is 200–400ms noise.
  let latency_ms = pickLatency(meta);

  let servers = heartbeatGuilds;
  let members = null;
  let discord_error = null;

  if (token) {
    try {
      const guilds = await fetchGuildStatsCached(token);
      if (guilds.servers != null) servers = guilds.servers;
      if (guilds.members != null) members = guilds.members;
      if (guilds.error) discord_error = guilds.error;
    } catch (e) {
      discord_error = "discord_fetch_failed";
    }
  } else if (servers == null) {
    discord_error = "no_bot_token";
  }

  const uptime = computeUptime(events, now, last_seen, online);
  const streakInfo = computeStreak(events, now, last_seen, online);

  return json({
    online,
    last_seen,
    servers,
    guilds: servers,
    members,
    latency_ms,
    streak: streakInfo?.streak ?? null,
    streak_ms: streakInfo?.streak_ms ?? null,
    uptime_24h: uptime.uptime_24h,
    uptime_7d: uptime.uptime_7d,
    uptime_30d: uptime.uptime_30d,
    uptime_90d: uptime.uptime_90d,
    events: Array.isArray(events) ? events.slice(0, 20) : [],
    server_time: now,
    discord_error,
  });
}
