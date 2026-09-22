const ONLINE_GRACE_MS = 3 * 60 * 1000;

export async function onRequestGet(context) {
  const { env } = context;
  if (!env.STATUS_KV) {
    return new Response(JSON.stringify({ online: false, error: "no_kv" }), {
      headers: { "content-type": "application/json" },
    });
  }

  const metaRaw = await env.STATUS_KV.get("meta");
  const eventsRaw = await env.STATUS_KV.get("events");
  const meta = metaRaw ? JSON.parse(metaRaw) : null;
  const events = eventsRaw ? JSON.parse(eventsRaw) : [];
  const now = Date.now();
  const online = !!(meta && meta.last_seen && now - meta.last_seen < ONLINE_GRACE_MS);

  return new Response(
    JSON.stringify({
      online,
      last_seen: meta?.last_seen ?? null,
      guilds: meta?.guilds ?? null,
      events,
      server_time: now,
    }),
    { headers: { "content-type": "application/json" } }
  );
}
