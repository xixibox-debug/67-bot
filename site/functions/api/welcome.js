import { getCookie, openSession } from "../_lib/session.js";

function kvKey(guildId) {
  return "welcome:" + guildId;
}

const PENDING_KEY = "sync_pending";

const DEFAULTS = {
  enabled: 1,
  channel_id: "",
  w_title: "Hey, welcome to {guild.name}!!!",
  w_desc: "You are the {member.count} member here!\nInviter: {inviter.name}",
  g_title: "{user.name} has leave the server",
  g_desc: "Whyyyyyy u leave us?????",
  role_ids: [],
};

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

function normalizeEnabled(v, def = 1) {
  if (v === false || v === 0 || v === "0") return 0;
  if (v === true || v === 1 || v === "1") return 1;
  return def;
}

function normalizeRoles(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const r of list) {
    const id = String(typeof r === "object" ? r.role_id || r.id || "" : r).trim();
    if (!/^\d{17,20}$/.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.slice(0, 20);
}

/** Original Discord embed fields from WelcomeGoodbyeModal. */
function normalize(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let channel_id = String(o.channel_id || "").trim();
  if (channel_id && !/^\d{5,20}$/.test(channel_id)) channel_id = "";
  return {
    enabled: normalizeEnabled(o.enabled, 1),
    channel_id,
    w_title: String(o.w_title != null ? o.w_title : DEFAULTS.w_title).slice(0, 256),
    w_desc: String(o.w_desc != null ? o.w_desc : DEFAULTS.w_desc).slice(0, 2000),
    g_title: String(o.g_title != null ? o.g_title : DEFAULTS.g_title).slice(0, 256),
    g_desc: String(o.g_desc != null ? o.g_desc : DEFAULTS.g_desc).slice(0, 2000),
    role_ids: normalizeRoles(o.role_ids || o.welcome_roles || []),
  };
}

async function loadGuild(env, guildId) {
  if (!env.STATUS_KV) return normalize(DEFAULTS);
  const raw = await env.STATUS_KV.get(kvKey(guildId));
  if (!raw) return normalize(DEFAULTS);
  try {
    return normalize(JSON.parse(raw));
  } catch {
    return normalize(DEFAULTS);
  }
}

async function saveGuild(env, guildId, data, sessionId) {
  const payload = {
    ...normalize(data),
    updated_at: Date.now(),
    updated_by: String(sessionId || ""),
  };
  await env.STATUS_KV.put(kvKey(guildId), JSON.stringify(payload));
  return payload;
}

async function markPending(env, guildId, payload) {
  let pending = {
    auto_reactions: {},
    time_messages: {},
    counting: {},
    streaks: {},
    auto_mute: {},
    ai_settings: {},
    warn: {},
    auto_reply: {},
    welcome: {},
  };
  try {
    const raw = await env.STATUS_KV.get(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    if (!pending.welcome) pending.welcome = {};
  } catch (_) {}
  pending.welcome[guildId] = {
    enabled: payload.enabled,
    channel_id: payload.channel_id,
    w_title: payload.w_title,
    w_desc: payload.w_desc,
    g_title: payload.g_title,
    g_desc: payload.g_desc,
    role_ids: payload.role_ids,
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
      ...normalize(DEFAULTS),
      warning: "no_kv",
      source: "empty",
    });
  }

  try {
    const data = await loadGuild(env, guildId);
    return json({ ok: true, guild_id: guildId, ...data, source: "kv" });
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
    const saved = await saveGuild(env, guildId, body, session.id);
    await markPending(env, guildId, saved);
    return json({
      ok: true,
      guild_id: guildId,
      ...saved,
      source: "kv",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
