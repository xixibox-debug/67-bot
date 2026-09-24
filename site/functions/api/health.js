const ONLINE_GRACE_MS = 5 * 60 * 1000; // 5 分鐘沒心跳 → offline
const UPDATE_MAX_MS = 10 * 60 * 1000; // 離線 ≤10 分鐘再上線 → update，不算故障

async function readAnnouncements(env, now) {
  if (!env.STATUS_KV) return [];
  const raw = await env.STATUS_KV.get("announcements");
  let list = raw ? JSON.parse(raw) : [];
  const alive = list.filter((a) => !a.expires_at || a.expires_at > now);
  // 過期的清掉（偶爾多一次 put，可接受）
  if (alive.length !== list.length) {
    try {
      await env.STATUS_KV.put("announcements", JSON.stringify(alive.slice(0, 30)));
    } catch (_) {}
  }
  return alive;
}

async function readStatus(env) {
  const now = Date.now();
  if (!env.STATUS_KV) {
    return {
      ok: true,
      service: "67",
      online: false,
      last_seen: null,
      guilds: null,
      events: [],
      announcements: [],
      error: "no_kv",
      server_time: now,
    };
  }

  const metaRaw = await env.STATUS_KV.get("meta");
  const eventsRaw = await env.STATUS_KV.get("events");
  const meta = metaRaw ? JSON.parse(metaRaw) : null;
  const events = eventsRaw ? JSON.parse(eventsRaw) : [];
  const announcements = await readAnnouncements(env, now);
  const online = !!(meta && meta.last_seen && now - meta.last_seen < ONLINE_GRACE_MS);

  return {
    ok: true,
    service: "67",
    online,
    last_seen: meta?.last_seen ?? null,
    guilds: meta?.guilds ?? null,
    events,
    announcements,
    server_time: now,
  };
}

/** 頁面讀狀態：GET /api/health */
export async function onRequestGet(context) {
  const data = await readStatus(context.env);
  return new Response(JSON.stringify(data), {
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** Bot 心跳：POST /api/health  body: { secret, guilds } */
export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env.STATUS_KV || !env.HEARTBEAT_SECRET) {
    return new Response(JSON.stringify({ ok: false, error: "not_configured" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return new Response(JSON.stringify({ ok: false, error: "bad_json" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  if (body.secret !== env.HEARTBEAT_SECRET) {
    return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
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

  return new Response(JSON.stringify({ ok: true }), {
    headers: { "content-type": "application/json" },
  });
}
