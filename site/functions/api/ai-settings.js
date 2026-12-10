import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";

function kvKey(guildId) {
  return "ai_settings:" + guildId;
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

/** Matches Discord /settings 67+AI (feature toggle + ai_settings). */
function normalize(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let channel_id = String(o.channel_id || "").trim();
  if (channel_id && !/^\d{5,20}$/.test(channel_id)) channel_id = "";
  return {
    enabled: normalizeEnabled(o.enabled, 1),
    only_selected: normalizeEnabled(o.only_selected, 0),
    channel_id,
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

async function markPending(env, guildId, payload) {
  let pending = {
    auto_reactions: {},
    time_messages: {},
    counting: {},
    streaks: {},
    auto_mute: {},
    ai_settings: {},
  };
  try {
    const raw = await env.STATUS_KV.get(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    if (!pending.ai_settings) pending.ai_settings = {};
  } catch (_) {}
  pending.ai_settings[guildId] = {
    enabled: payload.enabled,
    only_selected: payload.only_selected,
    channel_id: payload.channel_id || "",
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

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

  if (!env.STATUS_KV) {
    return json({
      ok: true,
      guild_id: guildId,
      ...normalize({}),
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

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

  if (!env.STATUS_KV) {
    return json({ error: "no_kv", message: "STATUS_KV binding missing" }, 500);
  }

  try {
    const next = normalize({
      enabled: body.enabled,
      only_selected: body.only_selected,
      channel_id: body.channel_id,
    });
    const saved = await saveGuild(env, guildId, next, session.id);
    await markPending(env, guildId, saved);
    return json({
      ok: true,
      guild_id: guildId,
      enabled: saved.enabled,
      only_selected: saved.only_selected,
      channel_id: saved.channel_id,
      source: "kv",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
