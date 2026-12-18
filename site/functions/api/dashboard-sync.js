/**
 * Bot-only pull of dashboard settings stored in STATUS_KV.
 * Auth: Authorization: Bearer <secret> matching DASHBOARD_SYNC_SECRET
 * (or HEARTBEAT_SECRET). The legacy ?secret= query is still accepted
 * during transition only — remove it once no caller uses the query form,
 * since URLs leak into logs.
 * GET /api/dashboard-sync
 */
import { timingSafeEqualStr } from "../_lib/session.js";
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/**
 * Read many KV keys without one subrequest per key: Workers KV bulk get
 * (array of keys) is a single operation. Falls back to per-key gets if
 * the runtime/binding does not support bulk reads.
 */
async function kvGetMany(kv, names) {
  const out = new Map();
  for (let i = 0; i < names.length; i += 100) {
    const chunk = names.slice(i, i + 100);
    let bulk = null;
    try {
      bulk = await kv.get(chunk);
    } catch (_) {
      bulk = null;
    }
    if (bulk instanceof Map) {
      for (const [k, v] of bulk) out.set(k, v);
    } else {
      for (const name of chunk) {
        try {
          out.set(name, await kv.get(name));
        } catch (_) {}
      }
    }
  }
  return out;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const authHeader = request.headers.get("Authorization") || "";
  const bearer = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : "";
  // Transition only: legacy query secret, to be removed (see header note).
  const secret = bearer || (url.searchParams.get("secret") || "").trim();
  const expected =
    (env.DASHBOARD_SYNC_SECRET || env.HEARTBEAT_SECRET || "").trim();
  if (!expected || !timingSafeEqualStr(secret, expected)) {
    return json({ error: "unauthorized" }, 401);
  }

  if (!env.STATUS_KV) {
    return json({ ok: true, auto_reactions: {}, time_messages: {}, warning: "no_kv" });
  }

  const auto_reactions = {};
  const time_messages = {};

  try {
    let cursor;
    do {
      const page = await env.STATUS_KV.list({
        prefix: "auto_reactions:",
        cursor,
        limit: 1000,
      });
      const names = (page.keys || []).map((key) => key.name || key);
      const raws = await kvGetMany(env.STATUS_KV, names);
      for (const name of names) {
        const guildId = String(name).slice("auto_reactions:".length);
        if (!guildId) continue;
        try {
          const raw = raws.get(name);
          if (!raw) continue;
          const parsed = JSON.parse(raw);
          const rules = Array.isArray(parsed?.rules)
            ? parsed.rules
            : Array.isArray(parsed)
              ? parsed
              : [];
          auto_reactions[guildId] = rules
            .map((r) => ({
              trigger: String(r.trigger || "").trim(),
              emoji: String(r.emoji || "").trim(),
            }))
            .filter((r) => r.trigger && r.emoji);
        } catch (_) {}
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);

    cursor = undefined;
    do {
      const page = await env.STATUS_KV.list({
        prefix: "time_messages:",
        cursor,
        limit: 1000,
      });
      const names = (page.keys || []).map((key) => key.name || key);
      const raws = await kvGetMany(env.STATUS_KV, names);
      for (const name of names) {
        const guildId = String(name).slice("time_messages:".length);
        if (!guildId) continue;
        try {
          const raw = raws.get(name);
          if (!raw) continue;
          const parsed = JSON.parse(raw);
          const items = Array.isArray(parsed?.items)
            ? parsed.items
            : Array.isArray(parsed)
              ? parsed
              : [];
          time_messages[guildId] = items
            .map((r) => ({
              time: String(r.time || "").trim(),
              channel_id: String(r.channel_id || "").trim(),
              message: String(r.message || "").trim(),
            }))
            .filter((r) => r.time && r.channel_id && r.message);
        } catch (_) {}
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  } catch (e) {
    console.error("dashboard-sync kv list failed", e);
    return json({ error: "kv_list_failed" }, 500);
  }

  return json({
    ok: true,
    auto_reactions,
    time_messages,
    fetched_at: Date.now(),
  });
}
