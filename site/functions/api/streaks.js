import { getCookie, openSession } from "../_lib/session.js";

function kvKey(guildId) {
  return "streaks:" + guildId;
}

const PENDING_KEY = "sync_pending";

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

/** Align with Discord /settings Streaks (+ optional reset timezone for later bot). */
function normalizeSettings(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let enabled = 1;
  if (o.enabled === false || o.enabled === 0 || o.enabled === "0") enabled = 0;
  else if (o.enabled === true || o.enabled === 1 || o.enabled === "1") enabled = 1;

  let messages_needed = parseInt(o.messages_needed, 10);
  if (!Number.isFinite(messages_needed) || messages_needed < 1) messages_needed = 20;
  if (messages_needed > 10000) messages_needed = 10000;

  let notify_channel_id = String(o.notify_channel_id || "").trim();
  if (notify_channel_id && !/^\d{5,20}$/.test(notify_channel_id)) notify_channel_id = "";

  const notify_message = String(o.notify_message || "").slice(0, 500);

  let nick_threshold = parseInt(o.nick_threshold, 10);
  if (!Number.isFinite(nick_threshold) || nick_threshold < 0) nick_threshold = 3;
  if (nick_threshold > 10000) nick_threshold = 10000;

  let nick_emoji = String(o.nick_emoji || "🔥").trim().slice(0, 80);
  if (!nick_emoji) nick_emoji = "🔥";

  let timezone_offset = parseInt(o.timezone_offset, 10);
  if (!Number.isFinite(timezone_offset) || timezone_offset < -12 || timezone_offset > 14) {
    timezone_offset = 0;
  }

  return {
    enabled,
    messages_needed,
    notify_channel_id,
    notify_message,
    nick_threshold,
    nick_emoji,
    timezone_offset,
  };
}

function normalizeRoles(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const r of list) {
    const streak_count = parseInt(r.streak_count ?? r.level ?? r.count, 10);
    const role_id = String(r.role_id || "").trim();
    if (!Number.isFinite(streak_count) || streak_count < 1 || streak_count > 10000) continue;
    if (!/^\d{17,20}$/.test(role_id)) continue;
    const key = String(streak_count);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ streak_count, role_id });
  }
  out.sort((a, b) => a.streak_count - b.streak_count);
  return out;
}

async function loadGuild(env, guildId) {
  if (!env.STATUS_KV) {
    return { settings: normalizeSettings({}), roles: [] };
  }
  const raw = await env.STATUS_KV.get(kvKey(guildId));
  if (!raw) return { settings: normalizeSettings({}), roles: [] };
  try {
    const parsed = JSON.parse(raw);
    return {
      settings: normalizeSettings(parsed.settings || parsed),
      roles: normalizeRoles(parsed.roles || parsed.streaks_roles || []),
    };
  } catch {
    return { settings: normalizeSettings({}), roles: [] };
  }
}

async function saveGuild(env, guildId, settings, roles, sessionId) {
  const payload = {
    settings: normalizeSettings(settings),
    roles: normalizeRoles(roles),
    updated_at: Date.now(),
    updated_by: String(sessionId || ""),
  };
  await env.STATUS_KV.put(kvKey(guildId), JSON.stringify(payload));
  return payload;
}

async function queuePending(env, guildId, payload) {
  let pending = {
    auto_reactions: {},
    time_messages: {},
    counting: {},
    streaks: {},
  };
  try {
    const raw = await env.STATUS_KV.get(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    if (!pending.streaks) pending.streaks = {};
  } catch (_) {}
  pending.streaks[guildId] = {
    settings: payload.settings,
    roles: payload.roles,
  };
  pending.updated_at = Date.now();
  await env.STATUS_KV.put(PENDING_KEY, JSON.stringify(pending));
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const guildId = (url.searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!env.STATUS_KV) {
    return json({
      ok: true,
      guild_id: guildId,
      settings: normalizeSettings({}),
      roles: [],
      warning: "no_kv",
      source: "empty",
    });
  }

  try {
    const { settings, roles } = await loadGuild(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      settings,
      roles,
      source: "kv",
    });
  } catch (e) {
    return json({ error: "kv_read_failed", message: String(e) }, 500);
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

  if (!env.STATUS_KV) {
    return json({ error: "no_kv", message: "STATUS_KV binding missing" }, 500);
  }

  try {
    const settings = normalizeSettings(body.settings || body);
    const roles = normalizeRoles(body.roles || body.streaks_roles || []);
    const saved = await saveGuild(env, guildId, settings, roles, session.id);
    await markPending(env, guildId, saved);
    return json({
      ok: true,
      guild_id: guildId,
      settings: saved.settings,
      roles: saved.roles,
      source: "kv",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
