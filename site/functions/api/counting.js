import { getCookie, openSession } from "../_lib/session.js";

function kvKey(guildId) {
  return "counting:" + guildId;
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

/** Same shape as Discord /settings Counting (minus live progress from bot host). */
function normalize(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let enabled = 1;
  if (o.enabled === false || o.enabled === 0 || o.enabled === "0") enabled = 0;
  else if (o.enabled === true || o.enabled === 1 || o.enabled === "1") enabled = 1;

  let channel_id = String(o.channel_id || "").trim();
  if (channel_id && !/^\d{5,20}$/.test(channel_id)) channel_id = "";

  let mute_duration = String(o.mute_duration || "10m").trim().slice(0, 20);
  if (!mute_duration) mute_duration = "10m";

  // Display / reset signal only — authoritative count stays on bot SQLite
  let current_count = parseInt(o.current_count, 10);
  if (!Number.isFinite(current_count) || current_count < 0) current_count = 0;

  return {
    enabled,
    channel_id,
    mute_duration,
    current_count,
    reset_requested_at: o.reset_requested_at != null ? Number(o.reset_requested_at) || 0 : 0,
  };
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

async function queuePending(env, guildId, payload) {
  let pending = { auto_reactions: {}, time_messages: {}, counting: {} };
  try {
    const raw = await env.STATUS_KV.get(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    if (!pending.counting) pending.counting = {};
  } catch (_) {}
  pending.counting[guildId] = {
    enabled: payload.enabled,
    channel_id: payload.channel_id || "",
    mute_duration: payload.mute_duration || "10m",
    current_count: payload.current_count || 0,
    reset_requested_at: payload.reset_requested_at || 0,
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
      counting: normalize({}),
      warning: "no_kv",
      source: "empty",
    });
  }

  try {
    const counting = await loadGuild(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      counting,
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
    const prev = await loadGuild(env, guildId);
    const incoming = body.counting && typeof body.counting === "object" ? body.counting : body;

    let next = normalize({
      enabled: incoming.enabled !== undefined ? incoming.enabled : prev.enabled,
      channel_id:
        incoming.channel_id !== undefined ? incoming.channel_id : prev.channel_id,
      mute_duration:
        incoming.mute_duration !== undefined
          ? incoming.mute_duration
          : prev.mute_duration,
      current_count:
        incoming.current_count !== undefined
          ? incoming.current_count
          : prev.current_count,
      reset_requested_at: prev.reset_requested_at,
    });

    // action: reset_count → zero display + stamp for bot pending
    if (body.action === "reset_count" || incoming.reset_count === true) {
      next.current_count = 0;
      next.reset_requested_at = Date.now();
    }

    const saved = await saveGuild(env, guildId, next, session.id);
    await queuePending(env, guildId, saved);
    return json({
      ok: true,
      guild_id: guildId,
      counting: saved,
      source: "kv",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
