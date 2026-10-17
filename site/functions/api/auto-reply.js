import { getCookie, openSession } from "../_lib/session.js";

function kvKey(guildId) {
  return "auto_reply:" + guildId;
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

/** feature_toggles.feature = autoreply67 — default on. */
function normalize(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let enabled = 1;
  if (o.enabled === false || o.enabled === 0 || o.enabled === "0") enabled = 0;
  else if (o.enabled === true || o.enabled === 1 || o.enabled === "1") enabled = 1;
  return { enabled };
}

async function loadGuild(env, guildId) {
  if (!env.STATUS_KV) return normalize({});
  const raw = await env.STATUS_KV.get(kvKey(guildId));
  if (!raw) return normalize({});
  try {
    return normalize(JSON.parse(raw));
  } catch {
    return normalize({});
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
  };
  try {
    const raw = await env.STATUS_KV.get(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    if (!pending.auto_reply) pending.auto_reply = {};
  } catch (_) {}
  pending.auto_reply[guildId] = { enabled: payload.enabled };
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
      enabled: 1,
      warning: "no_kv",
      source: "empty",
    });
  }

  try {
    const data = await loadGuild(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      enabled: data.enabled,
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
    const saved = await saveGuild(env, guildId, { enabled: body.enabled }, session.id);
    await markPending(env, guildId, saved);
    return json({
      ok: true,
      guild_id: guildId,
      enabled: saved.enabled,
      source: "kv",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
