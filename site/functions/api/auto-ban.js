import { getCookie, openSession } from "../_lib/session.js";

function kvKey(guildId) {
  return "auto_ban:" + guildId;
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

function normalizeEnabled(v, def = 0) {
  if (v === false || v === 0 || v === "0") return 0;
  if (v === true || v === 1 || v === "1") return 1;
  return def;
}

function normalizeChannelId(v) {
  const id = String(v || "").trim();
  if (!/^\d{5,30}$/.test(id)) return "";
  return id;
}

/** Payload aligned with bot auto_ban_settings (single ban + optional notify). */
function normalizePayload(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  // migrate old multi-channel shape → first channel only
  let ban = normalizeChannelId(o.ban_channel_id);
  if (!ban && Array.isArray(o.channels) && o.channels.length) {
    const c0 = o.channels[0];
    ban = normalizeChannelId(
      typeof c0 === "object" ? c0.channel_id || c0.id : c0
    );
  }
  const notifyOn = normalizeEnabled(
    o.notify_enabled ?? (o.notify_channel_id ? 1 : 0),
    0
  );
  let notify = normalizeChannelId(o.notify_channel_id);
  if (!notifyOn) notify = "";
  return {
    enabled: normalizeEnabled(o.enabled, 0),
    ban_channel_id: ban,
    notify_enabled: notifyOn,
    notify_channel_id: notify,
  };
}

async function loadGuild(env, guildId) {
  if (!env.STATUS_KV) return normalizePayload({});
  const raw = await env.STATUS_KV.get(kvKey(guildId));
  if (!raw) return normalizePayload({});
  try {
    return normalizePayload(JSON.parse(raw));
  } catch {
    return normalizePayload({});
  }
}

async function saveGuild(env, guildId, data, sessionId) {
  const payload = {
    ...normalizePayload(data),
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
    auto_mute: {},
    auto_ban: {},
  };
  try {
    const raw = await env.STATUS_KV.get(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    if (!pending.auto_ban) pending.auto_ban = {};
  } catch (_) {}
  pending.auto_ban[guildId] = {
    enabled: payload.enabled,
    ban_channel_id: payload.ban_channel_id || null,
    notify_channel_id: payload.notify_enabled
      ? payload.notify_channel_id || null
      : null,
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
      ...normalizePayload({}),
      history: [],
      warning: "no_kv",
      source: "empty",
    });
  }

  try {
    const data = await loadGuild(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      ...data,
      history: [],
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
    const next = normalizePayload(body);
    if (next.enabled && !next.ban_channel_id) {
      return json(
        {
          error: "ban_channel_required",
          message: "Select a channel before enabling Auto ban",
        },
        400
      );
    }
    if (next.notify_enabled && !next.notify_channel_id) {
      return json(
        {
          error: "notify_channel_required",
          message: "Select a notification channel or turn notify off",
        },
        400
      );
    }
    const saved = await saveGuild(env, guildId, next, session.id);
    await queuePending(env, guildId, saved);
    return json({
      ok: true,
      guild_id: guildId,
      enabled: saved.enabled,
      ban_channel_id: saved.ban_channel_id,
      notify_enabled: saved.notify_enabled,
      notify_channel_id: saved.notify_channel_id,
      source: "kv",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
