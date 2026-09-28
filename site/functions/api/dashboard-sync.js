/**
 * Bot-only pull of dashboard settings stored in STATUS_KV.
 * Auth: query ?secret= must match HEARTBEAT_SECRET (or DASHBOARD_SYNC_SECRET).
 * GET /api/dashboard-sync?secret=...
 */
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const secret = (url.searchParams.get("secret") || "").trim();
  const expected =
    (env.DASHBOARD_SYNC_SECRET || env.HEARTBEAT_SECRET || "").trim();
  if (!expected || secret !== expected) {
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
        limit: 100,
      });
      for (const key of page.keys || []) {
        const name = key.name || key;
        const guildId = String(name).slice("auto_reactions:".length);
        if (!guildId) continue;
        try {
          const raw = await env.STATUS_KV.get(name);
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
        limit: 100,
      });
      for (const key of page.keys || []) {
        const name = key.name || key;
        const guildId = String(name).slice("time_messages:".length);
        if (!guildId) continue;
        try {
          const raw = await env.STATUS_KV.get(name);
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
    return json({ error: "kv_list_failed", message: String(e) }, 500);
  }

  return json({
    ok: true,
    auto_reactions,
    time_messages,
    fetched_at: Date.now(),
  });
}
