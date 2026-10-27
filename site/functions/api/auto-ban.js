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

function normalizeEnabled(v, def = 1) {
  if (v === false || v === 0 || v === "0") return 0;
  if (v === true || v === 1 || v === "1") return 1;
  return def;
}

function normalizeChannels(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const c of list) {
    const id = String(
      typeof c === "string" || typeof c === "number" ? c : c.channel_id || c.id || ""
    ).trim();
    if (!/^\d{5,30}$/.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const name = String(
      (typeof c === "object" && c && (c.name || c.channel_name)) || ""
    ).slice(0, 120);
    out.push({ channel_id: id, name });
  }
  return out;
}

function normalizePayload(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  return {
    enabled: normalizeEnabled(o.enabled, 1),
    channels: normalizeChannels(o.channels || o.channel_ids || []),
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
    channels: payload.channels,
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
    const next = normalizePayload({
      enabled: body.enabled,
      channels: body.channels || body.channel_ids,
    });
    const saved = await saveGuild(env, guildId, next, session.id);
    await queuePending(env, guildId, saved);
    return json({
      ok: true,
      guild_id: guildId,
      enabled: saved.enabled,
      channels: saved.channels,
      source: "kv",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
