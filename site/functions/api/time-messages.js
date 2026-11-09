import { getCookie, openSession } from "../_lib/session.js";

function kvKey(guildId) {
  return "time_messages:" + guildId;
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

async function queuePending(env, guildId, items, enabled) {
  let pending = { auto_reactions: {}, time_messages: {} };
  try {
    const raw = await env.STATUS_KV.get(PENDING_KEY);
    if (raw) pending = { ...pending, ...JSON.parse(raw) };
    if (!pending.auto_reactions) pending.auto_reactions = {};
    if (!pending.time_messages) pending.time_messages = {};
  } catch (_) {}
  pending.time_messages[guildId] = {
    enabled: enabled ? 1 : 0,
    items: items.map((r) => ({
      time: r.time,
      channel_id: r.channel_id,
      message: r.message,
    })),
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
    return json({ ok: true, guild_id: guildId, enabled: 1, items: [], warning: "no_kv" });
  }

  try {
    const raw = await env.STATUS_KV.get(kvKey(guildId));
    let items = [];
    let enabled = 1;
    if (raw) {
      const parsed = JSON.parse(raw);
      items = Array.isArray(parsed?.items) ? parsed.items : Array.isArray(parsed) ? parsed : [];
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (parsed.enabled === 0 || parsed.enabled === false) enabled = 0;
      }
    }
    return json({ ok: true, guild_id: guildId, enabled, items });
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

  const enabled = body.enabled === 0 || body.enabled === false ? 0 : 1;

  let items = Array.isArray(body.items) ? body.items : [];
  items = items
    .map((r, i) => ({
      id: r.id != null ? Number(r.id) || i + 1 : i + 1,
      time: String(r.time || "").trim().slice(0, 8),
      channel_id: String(r.channel_id || "").trim().slice(0, 32),
      message: String(r.message || "").trim().slice(0, 2000),
      tz:
        /^-?\d{1,2}$/.test(String(r.tz ?? "").trim()) &&
        Number(r.tz) >= -12 &&
        Number(r.tz) <= 14
          ? String(r.tz).trim()
          : "",
    }))
    .filter((r) => r.time && r.channel_id && r.message);

  if (!env.STATUS_KV) {
    return json({ error: "no_kv", message: "STATUS_KV binding missing" }, 500);
  }

  try {
    const payload = {
      enabled,
      items,
      updated_at: Date.now(),
      updated_by: String(session.id),
    };
    await env.STATUS_KV.put(kvKey(guildId), JSON.stringify(payload));
    await queuePending(env, guildId, items, enabled);
    return json({ ok: true, guild_id: guildId, enabled, items });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
