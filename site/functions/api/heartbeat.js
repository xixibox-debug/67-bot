import { timingSafeEqualStr } from "../_lib/session.js";

// Same 8min grace as status.js/health.js: bot beats every 180s, so a
// single missed beat (360s gap) is jitter, not a restart/outage event.
const ONLINE_GRACE_MS = 8 * 60 * 1000;
const UPDATE_MAX_MS = 10 * 60 * 1000;
const PENDING_KEY = "sync_pending";

function normalizeLatencyMs(body) {
  const raw =
    body.ws_latency_ms ?? body.latency_ms ?? body.latency ?? null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  // seconds → ms if bot accidentally sent float seconds
  if (n > 0 && n < 1) return Math.round(n * 1000);
  return Math.round(n);
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.STATUS_KV || !env.HEARTBEAT_SECRET) {
    return new Response("Status not configured", { status: 500 });
  }

  let body;
  try {
    body = await request.json();
    // JSON null / array / scalar is not a valid request object: body.xxx
    // would throw (500) instead of the bad_json 400 below.
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("bad_json");
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  if (!timingSafeEqualStr(body.secret || "", env.HEARTBEAT_SECRET)) {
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

  const ws_latency_ms = normalizeLatencyMs(body);
  const meta = {
    last_seen: now,
    guilds: body.guilds ?? null,
    online: true,
  };
  if (ws_latency_ms != null) {
    meta.ws_latency_ms = ws_latency_ms;
    meta.latency_ms = ws_latency_ms;
  } else if (prev && prev.latency_ms != null) {
    // keep last known if this beat omitted latency
    meta.ws_latency_ms = prev.ws_latency_ms ?? prev.latency_ms;
    meta.latency_ms = prev.latency_ms;
  }

  await env.STATUS_KV.put("meta", JSON.stringify(meta));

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
      sync.level_roles ||
      sync.ai_settings ||
      sync.warn)
  ) {
    out.sync = {
      auto_reactions: sync.auto_reactions || {},
      time_messages: sync.time_messages || {},
      levelup: sync.levelup || {},
      level_roles: sync.level_roles || {},
      // Legacy KV pending from before AI/Warn moved to Turso; forward so a
      // save made while the bot was offline is not silently dropped.
      ai_settings: sync.ai_settings || {},
      warn: sync.warn || {},
    };
  }

  return new Response(JSON.stringify(out), {
    headers: { "content-type": "application/json" },
  });
}
