import { getCookie, openSession } from "../_lib/session.js";

function kvKey(guildId) {
  return "auto_reactions:" + guildId;
}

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

export async function onRequestGet(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const guildId = (url.searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!env.STATUS_KV) {
    return json({ ok: true, guild_id: guildId, rules: [], warning: "no_kv" });
  }

  try {
    const raw = await env.STATUS_KV.get(kvKey(guildId));
    let rules = [];
    if (raw) {
      const parsed = JSON.parse(raw);
      rules = Array.isArray(parsed?.rules) ? parsed.rules : Array.isArray(parsed) ? parsed : [];
    }
    return json({ ok: true, guild_id: guildId, rules });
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

  let rules = Array.isArray(body.rules) ? body.rules : [];
  rules = rules
    .map((r, i) => ({
      id: r.id != null ? Number(r.id) || i + 1 : i + 1,
      trigger: String(r.trigger || "").trim().slice(0, 100),
      emoji: String(r.emoji || "").trim().slice(0, 80),
    }))
    .filter((r) => r.trigger && r.emoji);

  if (!env.STATUS_KV) {
    return json({ error: "no_kv", message: "STATUS_KV binding missing" }, 500);
  }

  try {
    const payload = {
      rules,
      updated_at: Date.now(),
      updated_by: String(session.id),
    };
    await env.STATUS_KV.put(kvKey(guildId), JSON.stringify(payload));
    return json({ ok: true, guild_id: guildId, rules });
  } catch (e) {
    return json({ error: "kv_write_failed", message: String(e) }, 500);
  }
}
