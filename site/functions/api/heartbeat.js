const ONLINE_GRACE_MS = 5 * 60 * 1000;
const UPDATE_MAX_MS = 10 * 60 * 1000;
const PENDING_KEY = "sync_pending";

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.STATUS_KV || !env.HEARTBEAT_SECRET) {
    return new Response("Status not configured", { status: 500 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  if (body.secret !== env.HEARTBEAT_SECRET) {
    return new Response("Unauthorized", { status: 401 });
  }

  const now = Date.now();
  const prevRaw = await env.STATUS_KV.get("meta");
  const prev = prevRaw ? JSON.parse(prevRaw) : null;

  let eventsChanged = false;
  let events = null;

  if (prev && prev.last_seen) {
    const gap = now - prev.last_seen;
    if (gap > ONLINE_GRACE_MS) {
      const eventsRaw = await env.STATUS_KV.get("events");
      events = eventsRaw ? JSON.parse(eventsRaw) : [];
      const kind = gap <= UPDATE_MAX_MS ? "update" : "outage";
      events.unshift({
        type: kind,
        from: prev.last_seen,
        to: now,
        duration_sec: Math.round(gap / 1000),
        at: now,
      });
      events = events.slice(0, 50);
      eventsChanged = true;
    }
  }

  await env.STATUS_KV.put(
    "meta",
    JSON.stringify({
      last_seen: now,
      guilds: body.guilds ?? null,
      online: true,
    })
  );

  if (eventsChanged && events) {
    await env.STATUS_KV.put("events", JSON.stringify(events));
  }

  let sync = null;
  try {
    const pendingRaw = await env.STATUS_KV.get(PENDING_KEY);
    if (pendingRaw) {
      sync = JSON.parse(pendingRaw);
      await env.STATUS_KV.delete(PENDING_KEY);
    }
  } catch (_) {
    sync = null;
  }

  const out = { ok: true };
  if (
    sync &&
    (sync.auto_reactions ||
      sync.time_messages ||
      sync.levelup ||
      sync.level_roles)
  ) {
    out.sync = {
      auto_reactions: sync.auto_reactions || {},
      time_messages: sync.time_messages || {},
      levelup: sync.levelup || {},
      level_roles: sync.level_roles || {},
    };
  }

  return new Response(JSON.stringify(out), {
    headers: { "content-type": "application/json" },
  });
}
