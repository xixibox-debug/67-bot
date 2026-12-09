const ONLINE_GRACE_MS = 3 * 60 * 1000;

function botToken(env) {
  return String(env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=30",
    },
  });
}

/** Discord API RTT + bot identity. */
async function measureDiscordLatency(token) {
  const t0 = Date.now();
  try {
    const res = await fetch("https://discord.com/api/v10/users/@me", {
      headers: { Authorization: "Bot " + token },
    });
    const ms = Date.now() - t0;
    if (!res.ok) return { latency_ms: ms, ok: false, status: res.status };
    const me = await res.json().catch(() => null);
    return { latency_ms: ms, ok: true, bot_id: me?.id || null, bot_username: me?.username || null };
  } catch (e) {
    return { latency_ms: Date.now() - t0, ok: false, error: String(e) };
  }
}

/** Sum approximate_member_count across all guilds the bot is in. */
async function fetchGuildStats(token) {
  let servers = 0;
  let members = 0;
  let after = null;
  for (let page = 0; page < 20; page++) {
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
 * Uptime % over windows from outage events.
 * events: [{ type, from, to, duration_sec }]
 * online time = window - sum(outage overlap)
 */
function computeUptime(events, now, lastSeen, online) {
  const list = Array.isArray(events) ? events : [];
  const windows = [
    ["uptime_24h", 24 * 3600 * 1000],
    ["uptime_7d", 7 * 24 * 3600 * 1000],
    ["uptime_30d", 30 * 24 * 3600 * 1000],
    ["uptime_90d", 90 * 24 * 3600 * 1000],
  ];
  const out = {};

  // Treat current offline gap as ongoing outage for % calc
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
    out[key] = Math.round((up / winMs) * 10000) / 100; // 2 decimals
  }
  return out;
}

/** Continuous online streak since last outage ended (or last_seen chain). */
function computeStreak(events, now, lastSeen, online) {
  if (!online || !lastSeen) return null;
  const list = Array.isArray(events) ? events : [];
  let since = null;
  for (const e of list) {
    if (e.type !== "outage") continue;
    const to = Number(e.to) || 0;
    if (to && (since == null || to > since)) since = to;
  }
  // If never had outage, approximate from first known last_seen is weak — use last outage end or 0
  if (since == null) {
    // No recorded outage: show time since last_seen is wrong; show "stable" as time from oldest event or last_seen
    // Prefer: if events empty, null (unknown long)
    if (!list.length) return { streak_ms: null, streak: null };
    // else use earliest event.from as rough start of monitoring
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

  // Parallel: Discord latency + guild member counts
  let latency_ms = null;
  let servers = heartbeatGuilds;
  let members = null;
  let discord_error = null;

  if (token) {
    const [lat, guilds] = await Promise.all([
      measureDiscordLatency(token),
      fetchGuildStats(token),
    ]);
    latency_ms = lat.latency_ms;
    if (guilds.servers != null) servers = guilds.servers;
    if (guilds.members != null) members = guilds.members;
    if (guilds.error) discord_error = guilds.error;
  } else {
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
