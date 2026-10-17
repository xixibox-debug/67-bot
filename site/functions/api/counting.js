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

function normalizePayload(raw) {
  let enabled = true;
  let channel_id = "";
  let mute_duration = "10m";
  if (raw) {
    try {
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (typeof parsed.enabled === "boolean") enabled = parsed.enabled;
      else if (parsed.enabled === 0 || parsed.enabled === "0") enabled = false;
      else if (parsed.enabled === 1 || parsed.enabled === "1") enabled = true;
      if (parsed.channel_id != null) channel_id = String(parsed.channel_id);
      if (parsed.mute_duration != null) mute_duration = String(parsed.mute_duration);
    } catch (_) {}
  }
  return { enabled, channel_id, mute_duration };
}

/** Queue for bot heartbeat (same pattern as auto-reactions). */
async function queuePending(env, guildId, payload) {
  let pending = { auto_reactions: {}, time_messages: {}, counting: {} };
  try {
    const raw = await env.STATUS_KV.get(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    if (!pending.counting) pending.counting = {};
  } catch (_) {}
  pending.counting[guildId] = {
    enabled: !!payload.enabled,
    channel_id: payload.channel_id || "",
    mute_duration: payload.mute_duration || "10m",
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
      enabled: true,
      channel_id: "",
      mute_duration: "10m",
      warning: "no_kv",
    });
  }

  try {
    const raw = await env.STATUS_KV.get(kvKey(guildId));
    const data = normalizePayload(raw);
    return json({ ok: true, guild_id: guildId, ...data });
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

  let prev = { enabled: true, channel_id: "", mute_duration: "10m" };
  try {
    const raw = await env.STATUS_KV.get(kvKey(guildId));
    prev = normalizePayload(raw);
  } catch (_) {}

  const enabled =
    typeof body.enabled === "boolean"
      ? body.enabled
      : body.enabled === 0 || body.enabled === "0"
        ? false
        : body.enabled === 1 || body.enabled === "1"
          ? true
          : prev.enabled;

  const channel_id =
    body.channel_id != null ? String(body.channel_id).trim() : prev.channel_id;
  const mute_duration =
    body.mute_duration != null
      ? String(body.mute_duration).trim().slice(0, 20) || "10m"
      : prev.mute_duration;

  const payload = {
    enabled,
    channel_id,
    mute_duration,
    updated_at: Date.now(),
    updated_by: String(session.id),
  };

  try {
    await env.STATUS_KV.put(kvKey(guildId), JSON.stringify(payload));
    await queuePending(env, guildId, payload);
    return json({
      ok: true,
      guild_id: guildId,
      enabled: payload.enabled,
      channel_id: payload.channel_id,
      mute_duration: payload.mute_duration,
    });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
