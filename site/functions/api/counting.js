import { getCookie, openSession } from "../_lib/session.js";
import { checkCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  ensureSchema,
  tursoBatch,
  tursoExecute,
  readFeatureToggle,
  syncMetaStatement,
} from "../_lib/turso.js";

async function requireSession(request, env) {
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET, raw);
  if (!session || !session.id) return null;
  return session;
}

async function requireManage(session, guildId) {
  const auth = await checkCanManageGuild(session.access_token, guildId);
  if (auth === "ok") return null;
  if (auth === "forbidden") return json({ error: "forbidden" }, 403);
  return json(
    {
      error: "auth_check_failed",
      message: "Could not verify your server permission with Discord (rate limit or outage) — retry in a moment",
    },
    502
  );
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/**
 * Turso direct — aligned with bot main.py:
 * - settings live in the counting_settings table (guild_id PK, channel_id,
 *   mute_duration, current_count, last_user_id), the exact table the bot's
 *   push/pull_counting_settings syncs (channel_id + mute_duration flow
 *   Turso -> bot every 120s; progress fields stay bot-owned).
 * - the on/off switch is feature_toggles "counting" (same table the bot's
 *   is_feature_enabled reads; no row = off). feature_toggles is in the bot's
 *   generic settings sync, so it flows both ways.
 * - sync_meta scope "counting" is touched on every dashboard save; the bot
 *   fastpulls it (~3s) and also pulls on the 120s loop.
 * - Progress is bot-owned: the bot pushes current_count/last_user_id to
 *   Turso when they change (throttled), so GET shows the real progress.
 *   A normal dashboard save NEVER writes current_count/last_user_id (the
 *   page's loaded snapshot may be stale and must not rewind live counting).
 * - shame_role_id: custom role forced onto whoever breaks the count until
 *   the next breaker (empty = off). The bot owns the current holder locally;
 *   clearing this setting makes the bot pull remove it from the holder.
 * - Reset is explicit: reset_count stamps reset_requested_at (ms) and zeroes
 *   the Turso progress for display; the bot applies the reset locally iff
 *   reset_requested_at is newer than the last reset it applied, then pushes
 *   the zeroed progress back. Counting messages between the reset request
 *   and the bot pull are discarded (the explicit reset wins).
 */
async function ensureCountingSchema(env) {
  return ensureSchema(env, "counting", [
    {
      sql:
        "CREATE TABLE IF NOT EXISTS counting_settings (" +
        "guild_id TEXT PRIMARY KEY, " +
        "channel_id TEXT, " +
        "current_count INTEGER DEFAULT 0, " +
        "last_user_id TEXT, " +
        "mute_duration TEXT DEFAULT '10m', " +
        "allow_positive INTEGER DEFAULT 1, " +
        "allow_negative INTEGER DEFAULT 1, " +
        "shame_role_id TEXT)",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS sync_meta (" +
        "scope TEXT NOT NULL, " +
        "guild_id TEXT NOT NULL, " +
        "updated_at INTEGER NOT NULL, " +
        "source TEXT, " +
        "PRIMARY KEY (scope, guild_id))",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS feature_toggles (" +
        "guild_id TEXT NOT NULL, " +
        "feature TEXT NOT NULL, " +
        "enabled INTEGER DEFAULT 0, " +
        "PRIMARY KEY (guild_id, feature))",
    },
  ], [
    "ALTER TABLE counting_settings ADD COLUMN mute_duration TEXT DEFAULT '10m'",
    "ALTER TABLE counting_settings ADD COLUMN reset_requested_at INTEGER DEFAULT 0",
    "ALTER TABLE counting_settings ADD COLUMN allow_positive INTEGER DEFAULT 1",
    "ALTER TABLE counting_settings ADD COLUMN allow_negative INTEGER DEFAULT 1",
    "ALTER TABLE counting_settings ADD COLUMN shame_role_id TEXT",
  ]);
}

/** Same shape as Discord /settings Counting (live progress stays on the bot host). */
function normalize(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let enabled = 1;
  if (o.enabled === false || o.enabled === 0 || o.enabled === "0") enabled = 0;
  else if (o.enabled === true || o.enabled === 1 || o.enabled === "1") enabled = 1;

  let channel_id = String(o.channel_id || "").trim();
  if (channel_id && !/^\d{5,20}$/.test(channel_id)) channel_id = "";

  let mute_duration = String(o.mute_duration || "10m").trim().slice(0, 20);
  if (!mute_duration) mute_duration = "10m";

  // Shame role: empty = off; anything non-numeric reads as off.
  let shame_role_id = String(o.shame_role_id || "").trim();
  if (shame_role_id && !/^\d{5,20}$/.test(shame_role_id)) shame_role_id = "";

  // Counting runs in either direction (1,2,3… or -1,-2,-3…): keep the sign.
  let current_count = parseInt(o.current_count, 10);
  if (!Number.isFinite(current_count)) current_count = 0;

  // Direction: positive only / negative only / both. Legacy NULL = allowed;
  // both off is invalid and reads back as both on (POST rejects it outright).
  let allow_positive = o.allow_positive === false || o.allow_positive === 0 || o.allow_positive === "0" ? 0 : 1;
  let allow_negative = o.allow_negative === false || o.allow_negative === 0 || o.allow_negative === "0" ? 0 : 1;
  if (!allow_positive && !allow_negative) { allow_positive = 1; allow_negative = 1; }

  return {
    enabled,
    allow_positive,
    allow_negative,
    channel_id,
    mute_duration,
    shame_role_id,
    current_count,
    last_user_id: o.last_user_id ? String(o.last_user_id) : null,
    reset_requested_at: o.reset_requested_at != null ? Number(o.reset_requested_at) || 0 : 0,
  };
}

/** Text channels (type 0 / 5) of the guild via bot token, same as /api/time-messages. Returns null on failure. */
async function fetchGuildTextChannels(env, guildId, accessToken) {
  // 主要用 bot token；失效/限流時改用使用者 token 備援（此 API 已驗過 owner/ADMIN/MANAGE_GUILD）。
  const attempts = [];
  const botToken = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  if (botToken) attempts.push("Bot " + botToken);
  if (accessToken) attempts.push("Bearer " + accessToken);
  for (const auth of attempts) {
    let res;
    try {
      res = await fetch(
        "https://discord.com/api/v10/guilds/" + encodeURIComponent(guildId) + "/channels",
        { headers: { Authorization: auth } }
      );
    } catch (_) {
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 700));
      try {
        res = await fetch(
          "https://discord.com/api/v10/guilds/" + encodeURIComponent(guildId) + "/channels",
          { headers: { Authorization: auth } }
        );
      } catch (_) {
        continue;
      }
    }
    if (!res.ok) continue;
    const list = await res.json().catch(() => null);
    if (!Array.isArray(list)) continue;
    return list
      .filter((c) => c.type === 0 || c.type === 5)
      .map((c) => String(c.id));
  }
  return null;
}

/** Roles of the guild via bot token (user-token fallback, same attempts as
 * channels). Returns [{id, managed, name}] or null on failure (fail-closed).
 * Only called when shame_role_id changes to a non-empty value, so a normal
 * save costs no extra Discord subrequest. */
async function fetchGuildRoles(env, guildId, accessToken) {
  const attempts = [];
  const botToken = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  if (botToken) attempts.push("Bot " + botToken);
  if (accessToken) attempts.push("Bearer " + accessToken);
  for (const auth of attempts) {
    let res;
    try {
      res = await fetch(
        "https://discord.com/api/v10/guilds/" + encodeURIComponent(guildId) + "/roles",
        { headers: { Authorization: auth } }
      );
    } catch (_) {
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 700));
      try {
        res = await fetch(
          "https://discord.com/api/v10/guilds/" + encodeURIComponent(guildId) + "/roles",
          { headers: { Authorization: auth } }
        );
      } catch (_) {
        continue;
      }
    }
    if (!res.ok) continue;
    const list = await res.json().catch(() => null);
    if (!Array.isArray(list)) continue;
    return list.map((r) => ({
      id: String(r.id),
      managed: !!r.managed,
      name: r.name || "role",
    }));
  }
  return null;
}

async function loadCountingRow(env, guildId) {
  const r = await tursoExecute(
    env,
    "SELECT channel_id, mute_duration, current_count, last_user_id, reset_requested_at, allow_positive, allow_negative, shame_role_id FROM counting_settings WHERE guild_id = ?",
    [String(guildId)]
  );
  const row = r.rows && r.rows[0];
  if (!row)
    return { channel_id: "", mute_duration: "10m", current_count: 0, last_user_id: null, reset_requested_at: 0, allow_positive: 1, allow_negative: 1, shame_role_id: "" };
  const cols = r.columns || [];
  const get = (name, idx) =>
    Array.isArray(row) ? (cols.indexOf(name) >= 0 ? row[cols.indexOf(name)] : row[idx]) : row[name];
  return {
    channel_id: String(get("channel_id", 0) || ""),
    mute_duration: String(get("mute_duration", 1) || "10m"),
    current_count: parseInt(get("current_count", 2), 10) || 0,
    last_user_id: get("last_user_id", 3) ? String(get("last_user_id", 3)) : null,
    reset_requested_at: parseInt(get("reset_requested_at", 4), 10) || 0,
    allow_positive: get("allow_positive", 5),
    allow_negative: get("allow_negative", 6),
    shame_role_id: String(get("shame_role_id", 7) || ""),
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
      counting: normalize({}),
      warning: "no_turso",
      source: "empty",
    });
  }

  try {
    await ensureCountingSchema(env);
    // bot is_feature_enabled: no "counting" row = off
    const enabled = await readFeatureToggle(env, guildId, "counting");
    const row = await loadCountingRow(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      counting: normalize({ enabled, ...row }),
      source: "turso",
    });
  } catch (e) {
    return json({ error: "turso_read_failed" }, 500);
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
      { error: "no_turso", message: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing" },
      500
    );
  }

  try {
    await ensureCountingSchema(env);
    const incoming = body.counting && typeof body.counting === "object" ? body.counting : body;
    const prevRow = await loadCountingRow(env, guildId);
    const prevEnabled = await readFeatureToggle(env, guildId, "counting");

    // Progress (current_count/last_user_id) is bot-owned and deliberately NOT
    // taken from the request: the page snapshot may be stale, and writing it
    // back would rewind live counting / clear last_user_id. The response
    // echoes the bot-pushed progress currently in Turso.
    const dirOff = (v) => v === false || v === 0 || v === "0";
    const mergedPos = incoming.allow_positive !== undefined ? incoming.allow_positive : prevRow.allow_positive;
    const mergedNeg = incoming.allow_negative !== undefined ? incoming.allow_negative : prevRow.allow_negative;
    if (dirOff(mergedPos) && dirOff(mergedNeg)) {
      return json(
        { error: "invalid_direction", message: "Keep at least one direction enabled" },
        400
      );
    }
    const next = normalize({
      enabled: incoming.enabled !== undefined ? incoming.enabled : prevEnabled,
      allow_positive: mergedPos,
      allow_negative: mergedNeg,
      channel_id: incoming.channel_id !== undefined ? incoming.channel_id : prevRow.channel_id,
      mute_duration:
        incoming.mute_duration !== undefined ? incoming.mute_duration : prevRow.mute_duration,
      shame_role_id:
        incoming.shame_role_id !== undefined ? incoming.shame_role_id : prevRow.shame_role_id,
      current_count: prevRow.current_count,
      last_user_id: prevRow.last_user_id,
      reset_requested_at: prevRow.reset_requested_at,
    });

    // @everyone check on the raw value too: normalize() blanks short /
    // non-numeric ids, which would otherwise turn this into a silent clear.
    if (
      incoming.shame_role_id !== undefined &&
      String(incoming.shame_role_id).trim() === String(guildId)
    ) {
      return json(
        { error: "invalid_shame_role", message: "Shame role cannot be @everyone" },
        400
      );
    }

    const reset = body.action === "reset_count" || incoming.reset_count === true;
    if (reset) {
      next.current_count = 0;
      next.last_user_id = null;
      // Monotonic marker: the bot applies a reset iff this is newer than the
      // last one it applied, so replays / normal saves never re-reset.
      next.reset_requested_at = Math.max(Date.now(), prevRow.reset_requested_at + 1);
    }

    // channel must belong to this guild (same check as /api/time-messages)
    if (next.channel_id) {
      const channels = await fetchGuildTextChannels(env, guildId, session.access_token);
      if (!channels) {
        return json(
          {
            error: "channels_unavailable",
            message: "Cannot verify guild channels (bot token missing or Discord fetch failed)",
          },
          500
        );
      }
      if (!channels.includes(next.channel_id)) {
        return json(
          { error: "invalid_channel", message: "Channel not in this guild: " + next.channel_id },
          400
        );
      }
    }

    // shame role must belong to this guild and be assignable (not @everyone,
    // not integration-managed). Verified only when it changes to non-empty:
    // unchanged/cleared saves skip the extra Discord subrequest. The bot
    // re-checks manage_roles + hierarchy at break time (dashboard cannot see
    // the bot's top role), and fails safe (log only) if it cannot assign.
    if (next.shame_role_id && next.shame_role_id !== String(prevRow.shame_role_id || "")) {
      if (next.shame_role_id === String(guildId)) {
        return json(
          { error: "invalid_shame_role", message: "Shame role cannot be @everyone" },
          400
        );
      }
      const roles = await fetchGuildRoles(env, guildId, session.access_token);
      if (!roles) {
        return json(
          {
            error: "roles_unavailable",
            message: "Cannot verify guild roles (bot token missing or Discord fetch failed)",
          },
          500
        );
      }
      const found = roles.find((r) => r.id === next.shame_role_id);
      if (!found || found.managed) {
        return json(
          {
            error: "invalid_shame_role",
            message: "Shame role not in this guild or managed by an integration: " + next.shame_role_id,
          },
          400
        );
      }
    }

    const gid = String(guildId);

    const stmts = [
      reset
        ? {
            // Explicit reset: stamp the marker and zero the displayed
            // progress. The bot pull applies it locally (fastpull ~3s).
            sql:
              "INSERT INTO counting_settings (guild_id, channel_id, mute_duration, current_count, last_user_id, reset_requested_at, allow_positive, allow_negative, shame_role_id) " +
              "VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?) " +
              "ON CONFLICT(guild_id) DO UPDATE SET " +
              "channel_id = excluded.channel_id, mute_duration = excluded.mute_duration, " +
              "allow_positive = excluded.allow_positive, allow_negative = excluded.allow_negative, " +
              "shame_role_id = excluded.shame_role_id, " +
              "current_count = 0, last_user_id = NULL, " +
              "reset_requested_at = excluded.reset_requested_at",
            args: [gid, next.channel_id, next.mute_duration, next.reset_requested_at, next.allow_positive, next.allow_negative, next.shame_role_id],
          }
        : {
            // Normal save: settings only — progress columns untouched.
            sql:
              "INSERT INTO counting_settings (guild_id, channel_id, mute_duration, current_count, last_user_id, reset_requested_at, allow_positive, allow_negative, shame_role_id) " +
              "VALUES (?, ?, ?, 0, NULL, 0, ?, ?, ?) " +
              "ON CONFLICT(guild_id) DO UPDATE SET " +
              "channel_id = excluded.channel_id, mute_duration = excluded.mute_duration, " +
              "allow_positive = excluded.allow_positive, allow_negative = excluded.allow_negative, " +
              "shame_role_id = excluded.shame_role_id",
            args: [gid, next.channel_id, next.mute_duration, next.allow_positive, next.allow_negative, next.shame_role_id],
          },
    ];
    stmts.push({
      sql:
        "INSERT INTO feature_toggles (guild_id, feature, enabled) VALUES (?, ?, ?) " +
        "ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled",
      args: [gid, "counting", next.enabled ? 1 : 0],
    });
    stmts.push(syncMetaStatement("counting", gid, "dashboard"));
    await tursoBatch(env, stmts);

    return json({
      ok: true,
      guild_id: guildId,
      counting: next,
      source: "turso",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "turso_write_failed" }, 500);
  }
}
