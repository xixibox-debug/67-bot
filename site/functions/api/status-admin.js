import { getCookie, openSession } from "../_lib/session.js";

// 單服專屬設定抽環境變數（P2-8）：不設定 = 維持現行 owner ID，行為不變。
const OWNER_ID_DEFAULT = "936410788242001970";

async function requireOwner(request, env) {
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET, raw);
  if (!session || String(session.id) !== String(env.BOT_OWNER_ID || OWNER_ID_DEFAULT)) {
    return null;
  }
  return session;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function getEvents(env) {
  const raw = await env.STATUS_KV.get("events");
  return raw ? JSON.parse(raw) : [];
}

async function putEvents(env, events) {
  await env.STATUS_KV.put("events", JSON.stringify(events.slice(0, 50)));
}

async function getAnnouncements(env) {
  const raw = await env.STATUS_KV.get("announcements");
  return raw ? JSON.parse(raw) : [];
}

async function putAnnouncements(env, list) {
  await env.STATUS_KV.put("announcements", JSON.stringify(list.slice(0, 30)));
}

/** Admin ops: edit/delete event title, post/delete announcement */
export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.STATUS_KV) return json({ ok: false, error: "no_kv" }, 500);

  const owner = await requireOwner(request, env);
  if (!owner) return json({ ok: false, error: "forbidden" }, 403);

  let body;
  try {
    body = await request.json();
    // JSON null / array / scalar is not a valid request object: body.xxx
    // would throw (500) instead of the bad_json 400 below.
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("bad_json");
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }

  const action = body.action;

  // —— Edit event title: { action: "edit_event", at: number, title: string }
  if (action === "edit_event") {
    const at = Number(body.at);
    const title = String(body.title || "").trim().slice(0, 120);
    if (!at) return json({ ok: false, error: "missing_at" }, 400);
    const events = await getEvents(env);
    const idx = events.findIndex((e) => e.at === at);
    if (idx < 0) return json({ ok: false, error: "not_found" }, 404);
    events[idx].title = title || undefined;
    await putEvents(env, events);
    return json({ ok: true, events });
  }

  // —— Delete event: { action: "delete_event", at: number }
  if (action === "delete_event") {
    const at = Number(body.at);
    if (!at) return json({ ok: false, error: "missing_at" }, 400);
    let events = await getEvents(env);
    events = events.filter((e) => e.at !== at);
    await putEvents(env, events);
    return json({ ok: true, events });
  }

  // —— Post announcement: { action: "post_announcement", title?, text, clear_after_minutes? }
  if (action === "post_announcement") {
    const text = String(body.text || "").trim().slice(0, 2000);
    const title = String(body.title || "Announcement").trim().slice(0, 120);
    if (!text) return json({ ok: false, error: "missing_text" }, 400);
    const mins = Number(body.clear_after_minutes);
    const now = Date.now();
    const item = {
      id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
      type: "announcement",
      title,
      text,
      at: now,
      expires_at:
        Number.isFinite(mins) && mins > 0 ? now + mins * 60 * 1000 : null,
    };
    const list = await getAnnouncements(env);
    list.unshift(item);
    await putAnnouncements(env, list);
    return json({ ok: true, announcements: list });
  }

  // —— Delete announcement: { action: "delete_announcement", id: string }
  if (action === "delete_announcement") {
    const id = String(body.id || "");
    if (!id) return json({ ok: false, error: "missing_id" }, 400);
    let list = await getAnnouncements(env);
    list = list.filter((a) => a.id !== id);
    await putAnnouncements(env, list);
    return json({ ok: true, announcements: list });
  }

  // —— Edit announcement title/text: { action: "edit_announcement", id, title?, text? }
  if (action === "edit_announcement") {
    const id = String(body.id || "");
    if (!id) return json({ ok: false, error: "missing_id" }, 400);
    const list = await getAnnouncements(env);
    const idx = list.findIndex((a) => a.id === id);
    if (idx < 0) return json({ ok: false, error: "not_found" }, 404);
    if (body.title != null) list[idx].title = String(body.title).trim().slice(0, 120);
    if (body.text != null) list[idx].text = String(body.text).trim().slice(0, 2000);
    await putAnnouncements(env, list);
    return json({ ok: true, announcements: list });
  }

  return json({ ok: false, error: "unknown_action" }, 400);
}
