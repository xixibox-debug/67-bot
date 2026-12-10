import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";

function kvKey(guildId) {
  return "warn:" + guildId;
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

/** Align with Discord /settings Warn (dashboard log + reply). */
function normalizeSettings(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let reply_channel_id = String(o.reply_channel_id || "").trim();
  if (reply_channel_id && !/^\d{5,20}$/.test(reply_channel_id)) {
    reply_channel_id = "";
  }
  return {
    dashboard_enabled: normalizeEnabled(o.dashboard_enabled ?? o.enabled, 1),
    reply_allowed: normalizeEnabled(o.reply_allowed, 1),
    reply_channel_id,
  };
}

function normalizeStats(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  return {
    total: Math.max(0, parseInt(o.total, 10) || 0),
    highest_user: String(o.highest_user || "").slice(0, 100),
    latest_from: String(o.latest_from || "").slice(0, 100),
    latest_to: String(o.latest_to || "").slice(0, 100),
  };
}

async function loadGuild(env, guildId) {
  if (!env.STATUS_KV) {
    return { settings: normalizeSettings({}), stats: normalizeStats({}) };
  }
  const raw = await env.STATUS_KV.get(kvKey(guildId));
  if (!raw) {
    return { settings: normalizeSettings({}), stats: normalizeStats({}) };
  }
  try {
    const parsed = JSON.parse(raw);
    return {
      settings: normalizeSettings(parsed.settings || parsed),
      stats: normalizeStats(parsed.stats || {}),
    };
  } catch {
    return { settings: normalizeSettings({}), stats: normalizeStats({}) };
  }
}

async function saveGuild(env, guildId, settings, stats, sessionId) {
  const payload = {
    settings: normalizeSettings(settings),
    stats: normalizeStats(stats),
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
  };
  try {
    const raw = await env.STATUS_KV.get(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    if (!pending.warn) pending.warn = {};
  } catch (_) {}
  pending.warn[guildId] = {
    settings: payload.settings,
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
      settings: normalizeSettings({}),
      stats: normalizeStats({}),
      warning: "no_kv",
      source: "empty",
    });
  }

  try {
    const { settings, stats } = await loadGuild(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      settings,
      stats,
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

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

  if (!env.STATUS_KV) {
    return json({ error: "no_kv", message: "STATUS_KV binding missing" }, 500);
  }

  try {
    const prev = await loadGuild(env, guildId);
    const settings = normalizeSettings(body.settings || body);
    // stats only from bot later; keep previous on dashboard save
    const stats = prev.stats;
    const saved = await saveGuild(env, guildId, settings, stats, session.id);
    await markPending(env, guildId, saved);
    return json({
      ok: true,
      guild_id: guildId,
      settings: saved.settings,
      stats: saved.stats,
      source: "kv",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
