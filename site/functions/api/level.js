import { getCookie, openSession } from "../_lib/session.js";

function kvKey(guildId) {
  return "level:" + guildId;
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

function normalizeLevelup(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  return {
    channel_id: String(o.channel_id || "").trim(),
    message: String(o.message || "").slice(0, 500),
    reply_mode: Number(o.reply_mode) === 1 ? 1 : 0,
    admin_xp_per_level: Math.max(
      1,
      Math.min(100000, parseInt(o.admin_xp_per_level, 10) || 500)
    ),
  };
}

function normalizeRoles(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const r of list) {
    const level = parseInt(r.level, 10);
    const role_id = String(r.role_id || "").trim();
    if (!Number.isFinite(level) || level < 1 || level > 10000) continue;
    if (!/^\d{17,20}$/.test(role_id)) continue;
    const key = level + ":" + role_id;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ level, role_id });
  }
  out.sort((a, b) => a.level - b.level);
  return out;
}

/** Merge level settings into sync_pending for next bot heartbeat. */
async function queuePending(env, guildId, levelup, roles) {
  let pending = {
    auto_reactions: {},
    time_messages: {},
    levelup: {},
    level_roles: {},
  };
  try {
    const raw = await env.STATUS_KV.get(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    if (!pending.auto_reactions) pending.auto_reactions = {};
    if (!pending.time_messages) pending.time_messages = {};
    if (!pending.levelup) pending.levelup = {};
    if (!pending.level_roles) pending.level_roles = {};
  } catch (_) {}
  pending.levelup[guildId] = levelup;
  pending.level_roles[guildId] = roles;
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
      levelup: normalizeLevelup({}),
      roles: [],
      warning: "no_kv",
    });
  }

  try {
    const raw = await env.STATUS_KV.get(kvKey(guildId));
    let levelup = normalizeLevelup({});
    let roles = [];
    if (raw) {
      const parsed = JSON.parse(raw);
      levelup = normalizeLevelup(parsed.levelup || parsed);
      roles = normalizeRoles(parsed.roles || parsed.level_roles || []);
    }
    return json({ ok: true, guild_id: guildId, levelup, roles });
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

  const levelup = normalizeLevelup(body.levelup || body);
  const roles = normalizeRoles(body.roles || body.level_roles || []);

  if (!env.STATUS_KV) {
    return json({ error: "no_kv", message: "STATUS_KV binding missing" }, 500);
  }

  try {
    const payload = {
      levelup,
      roles,
      updated_at: Date.now(),
      updated_by: String(session.id),
    };
    await env.STATUS_KV.put(kvKey(guildId), JSON.stringify(payload));
    await queuePending(env, guildId, levelup, roles);
    return json({ ok: true, guild_id: guildId, levelup, roles, queued: true });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
