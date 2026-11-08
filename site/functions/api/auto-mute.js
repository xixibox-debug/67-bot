import { getCookie, openSession } from "../_lib/session.js";

function kvKey(guildId) {
  return "auto_mute:" + guildId;
}

const PENDING_KEY = "sync_pending";
const BLOCKED_WORD = "67";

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

function normalizeRules(list, defaultDeleteMessage = 1) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const r of list) {
    const word = String(r.word || r.banned_word || "").trim().slice(0, 100);
    const duration = String(r.duration || r.duration_str || "10m")
      .trim()
      .slice(0, 20);
    if (!word) continue;
    if (word.toLowerCase() === BLOCKED_WORD) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      word,
      duration: duration || "10m",
      delete_message: normalizeEnabled(r.delete_message ?? r.deleteMessage, defaultDeleteMessage),
    });
  }
  return out;
}

function normalizePayload(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  const deleteMessageDefault = normalizeEnabled(o.delete_message ?? o.automute_delete, 1);
  return {
    enabled: normalizeEnabled(o.enabled, 1),
    delete_message: deleteMessageDefault,
    rules: normalizeRules(o.rules || o.mutes || [], deleteMessageDefault),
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
  };
  try {
    const raw = await env.STATUS_KV.get(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    if (!pending.auto_mute) pending.auto_mute = {};
  } catch (_) {}
  pending.auto_mute[guildId] = {
    enabled: payload.enabled,
    delete_message: payload.delete_message,
    rules: payload.rules,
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
      delete_message: body.delete_message,
      rules: body.rules || body.mutes,
    });

    // Reject if any rule still tries to block "67"
    for (const r of body.rules || []) {
      const w = String(r.word || r.banned_word || "").trim().toLowerCase();
      if (w === BLOCKED_WORD) {
        return json(
          { error: "blocked_word", message: "Cannot block '67'" },
          400
        );
      }
    }

    const saved = await saveGuild(env, guildId, next, session.id);
    return json({
      ok: true,
      guild_id: guildId,
      enabled: saved.enabled,
      delete_message: saved.delete_message,
      rules: saved.rules,
      source: "kv",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
