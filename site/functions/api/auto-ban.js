import { getCookie, openSession } from "../_lib/session.js";
import { checkCanManageGuild } from "../_lib/guild-auth.js";
import { validateGuildChannelRoleIds } from "../_lib/guild-membership.js";
import {
  tursoConfigured,
  tursoExecute,
  tursoBatch,
  syncMetaStatement,
  ensureAutoBanSchema,
} from "../_lib/turso.js";

async function requireSession(request, env) {
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET, raw);
  if (!session || !session.id) return null;
  return session;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function requireManage(session, guildId) {
  const auth = await checkCanManageGuild(session.access_token, guildId);
  if (auth === "ok") return null;
  if (auth === "forbidden") return json({ error: "forbidden" }, 403);
  // Discord rate-limited / unreachable: fail closed but retryable,
  // never misreported as a permission problem.
  return json(
    {
      error: "auth_check_failed",
      message: "Could not verify your server permission with Discord (rate limit or outage) — retry in a moment",
    },
    502
  );
}

function normalizeEnabled(v, def = 0) {
  if (v === false || v === 0 || v === "0") return 0;
  if (v === true || v === 1 || v === "1") return 1;
  return def;
}

function normalizeChannelId(v) {
  const id = String(v || "").trim();
  if (!/^\d{5,30}$/.test(id)) return "";
  return id;
}

/** Payload aligned with bot auto_ban_settings (single ban + optional notify). */
function normalizePayload(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let ban = normalizeChannelId(o.ban_channel_id);
  if (!ban && Array.isArray(o.channels) && o.channels.length) {
    const c0 = o.channels[0];
    ban = normalizeChannelId(
      typeof c0 === "object" ? c0.channel_id || c0.id : c0
    );
  }
  const notifyOn = normalizeEnabled(
    o.notify_enabled ?? (o.notify_channel_id ? 1 : 0),
    0
  );
  let notify = normalizeChannelId(o.notify_channel_id);
  if (!notifyOn) notify = "";
  return {
    enabled: normalizeEnabled(o.enabled, 0),
    ban_channel_id: ban,
    notify_enabled: notifyOn,
    notify_channel_id: notify,
  };
}

function rowToObj(columns, row) {
  const o = {};
  (columns || []).forEach((c, i) => {
    o[c] = row[i];
  });
  return o;
}

async function readFromTurso(env, guildId) {
  await ensureAutoBanSchema(env);
  const rr = await tursoExecute(
    env,
    `SELECT enabled, ban_channel_id, notify_channel_id, set_by, updated_at
     FROM auto_ban_settings WHERE guild_id = ?`,
    [guildId]
  );
  if (!rr.rows || !rr.rows[0]) {
    return { ...normalizePayload({}), updated_at: null, set_by: null };
  }
  const row = rowToObj(rr.columns, rr.rows[0]);
  const ban = normalizeChannelId(row.ban_channel_id);
  const notify = normalizeChannelId(row.notify_channel_id);
  return {
    enabled: normalizeEnabled(row.enabled, 0),
    ban_channel_id: ban,
    notify_enabled: notify ? 1 : 0,
    notify_channel_id: notify,
    set_by: row.set_by != null ? String(row.set_by) : null,
    updated_at: row.updated_at != null ? String(row.updated_at) : null,
  };
}

async function writeToTurso(env, guildId, data, sessionId) {
  await ensureAutoBanSchema(env);
  const n = normalizePayload(data);
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  // Bot pull compares updated_at as text/iso or ms — write both-friendly ISO + touch sync_meta with ms
  await tursoBatch(env, [
    {
      sql: `INSERT INTO auto_ban_settings (
       guild_id, enabled, ban_channel_id, notify_channel_id, set_by, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(guild_id) DO UPDATE SET
       enabled = excluded.enabled,
       ban_channel_id = excluded.ban_channel_id,
       notify_channel_id = excluded.notify_channel_id,
       set_by = excluded.set_by,
       updated_at = excluded.updated_at`,
      args: [
        guildId,
        n.enabled,
        n.ban_channel_id || null,
        n.notify_enabled ? n.notify_channel_id || null : null,
        String(sessionId || "dashboard"),
        nowIso,
      ],
    },
    syncMetaStatement("auto_ban", guildId, "dashboard", nowMs),
    syncMetaStatement("auto_ban_settings", guildId, "dashboard", nowMs),
  ]);
  return {
    ...n,
    notify_channel_id: n.notify_enabled ? n.notify_channel_id : "",
    updated_at: nowIso,
    updated_at_ms: nowMs,
    set_by: String(sessionId || "dashboard"),
  };
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const guildId = (url.searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  const denied = await requireManage(session, guildId);
  if (denied) return denied;

  if (!tursoConfigured(env)) {
    return json({
      ok: true,
      guild_id: guildId,
      ...normalizePayload({}),
      history: [],
      warning: "turso_not_configured",
      source: "empty",
    });
  }

  try {
    const data = await readFromTurso(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      ...data,
      history: [],
      source: "turso",
    });
  } catch (e) {
    return json(
      {
        error: "turso_read_failed",
      },
      500
    );
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  let body;
  try {
    body = await request.json();
    // JSON null / array / scalar is not a valid request object: body.xxx
    // would throw (500) instead of the bad_json 400 below.
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("bad_json");
  } catch {
    return json({ error: "bad_json" }, 400);
  }

  const guildId = String(body.guild_id || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  const denied = await requireManage(session, guildId);
  if (denied) return denied;

  if (!tursoConfigured(env)) {
    return json(
      {
        error: "turso_not_configured",
        message: "Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN on Pages",
      },
      500
    );
  }

  try {
    const next = normalizePayload(body);
    if (next.enabled && !next.ban_channel_id) {
      return json(
        {
          error: "ban_channel_required",
          message: "Select a channel before enabling Auto ban",
        },
        400
      );
    }
    if (next.notify_enabled && !next.notify_channel_id) {
      return json(
        {
          error: "notify_channel_required",
          message: "Select a notification channel or turn notify off",
        },
        400
      );
    }
    // Cross-guild guard: ban + notify channels must belong to this
    // guild (fail-closed; see _lib/guild-membership.js). Validated
    // even while disabled so a dormant cross-guild id cannot be
    // stored and later switched on.
    const membershipError = await validateGuildChannelRoleIds(
      env,
      guildId,
      session.access_token,
      {
        channelIds: [next.ban_channel_id, next.notify_channel_id].filter(
          Boolean
        ),
      }
    );
    if (membershipError) {
      return json(
        { error: membershipError.error, message: membershipError.message },
        membershipError.status
      );
    }
    const saved = await writeToTurso(env, guildId, next, session.id);
    return json({
      ok: true,
      guild_id: guildId,
      enabled: saved.enabled,
      ban_channel_id: saved.ban_channel_id,
      notify_enabled: saved.notify_enabled,
      notify_channel_id: saved.notify_channel_id,
      source: "turso",
      updated_at: saved.updated_at,
      updated_by: String(session.id),
    });
  } catch (e) {
    return json(
      {
        error: "turso_write_failed",
      },
      500
    );
  }
}
