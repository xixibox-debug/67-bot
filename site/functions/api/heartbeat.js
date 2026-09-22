const ONLINE_GRACE_MS = 3 * 60 * 1000;
const UPDATE_MAX_MS = 5 * 60 * 1000;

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
  const eventsRaw = await env.STATUS_KV.get("events");
  let events = eventsRaw ? JSON.parse(eventsRaw) : [];

  if (prev && prev.last_seen) {
    const gap = now - prev.last_seen;
    if (gap > ONLINE_GRACE_MS) {
      const kind = gap <= UPDATE_MAX_MS ? "update" : "outage";
      events.unshift({
        type: kind,
        from: prev.last_seen,
        to: now,
        duration_sec: Math.round(gap / 1000),
        at: now,
      });
      events = events.slice(0, 50);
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
  await env.STATUS_KV.put("events", JSON.stringify(events));

  return new Response(JSON.stringify({ ok: true }), {
    headers: { "content-type": "application/json" },
  });
}
