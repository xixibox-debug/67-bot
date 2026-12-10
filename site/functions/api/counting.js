import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  tursoBatch,
  tursoExecute,
  ensureFeatureTogglesSchema,
  readFeatureToggle,
  writeFeatureToggle,
  touchSyncMeta,
} from "../_lib/turso.js";

async function requireSession(request, env) {
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET || "", raw);
  if (!session || !session.id) return null;
  return session;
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
 * - sync_meta scope "counting" is touched on every dashboard save.
 * - reset_count zeroes the dashboard-side count row (the live count on the
 *   bot host is reset via /settings -> Counting; the bot deliberately never
 *   syncs current_count/last_user_id).
 */
async function ensureCountingSchema(env) {
  await tursoBatch(env, [
    {
      sql:
        "CREATE TABLE IF NOT EXISTS counting_settings (" +
        "guild_id TEXT PRIMARY KEY, " +
        "channel_id TEXT, " +
        "current_count INTEGER DEFAULT 0, " +
        "last_user_id TEXT, " +
        "mute_duration TEXT DEFAULT '10m')",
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
  ]);
  await ensureFeatureTogglesSchema(env);
  try {
    await tursoExecute(
      env,
      "ALTER TABLE counting_settings ADD COLUMN mute_duration TEXT DEFAULT '10m'"
    );
  } catch (_) {}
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

  let current_count = parseInt(o.current_count, 10);
  if (!Number.isFinite(current_count) || current_count < 0) current_count = 0;

  return {
    enabled,
    channel_id,
    mute_duration,
    current_count,
    reset_requested_at: o.reset_requested_at != null ? Number(o.reset_requested_at) || 0 : 0,
  };
}

/** Text channels (type 0 / 5) of the guild via bot token, same as /api/time-messages. Returns null on failure. */
async function fetchGuildTextChannels(env, guildId) {
  const botToken = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  if (!botToken) return null;
  const res = await fetch(
    "https://discord.com/api/v10/guilds/" + encodeURIComponent(guildId) + "/channels",
    { headers: { Authorization: "Bot " + botToken } }
  );
  if (!res.ok) return null;
  const list = await res.json().catch(() => null);
  if (!Array.isArray(list)) return null;
  return list
    .filter((c) => c.type === 0 || c.type === 5)
    .map((c) => String(c.id));
}

async function loadCountingRow(env, guildId) {
  const r = await tursoExecute(
    env,
    "SELECT channel_id, mute_duration, current_count FROM counting_settings WHERE guild_id = ?",
    [String(guildId)]
  );
  const row = r.rows && r.rows[0];
  if (!row) return { channel_id: "", mute_duration: "10m", current_count: 0 };
  const cols = r.columns || [];
  const get = (name, idx) =>
    Array.isArray(row) ? (cols.indexOf(name) >= 0 ? row[cols.indexOf(name)] : row[idx]) : row[name];
  return {
    channel_id: String(get("channel_id", 0) || ""),
    mute_duration: String(get("mute_duration", 1) || "10m"),
    current_count: parseInt(get("current_count", 2), 10) || 0,
  };
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const guildId = (url.searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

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
      counting: normalize({ enabled, ...row, reset_requested_at: 0 }),
      source: "turso",
    });
  } catch (e) {
    return json({ error: "turso_read_failed", message: String(e) }, 500);
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_json" }, 400);
  }

  const guildId = String(body.guild_id || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

  if (!tursoConfigured(env)) {
    return json(
      { error: "no_turso", message: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing" },
      500
    );
  }

  try {
    const incoming = body.counting && typeof body.counting === "object" ? body.counting : body;
    const prevRow = await loadCountingRow(env, guildId);
    const prevEnabled = await readFeatureToggle(env, guildId, "counting");

    const next = normalize({
      enabled: incoming.enabled !== undefined ? incoming.enabled : prevEnabled,
      channel_id: incoming.channel_id !== undefined ? incoming.channel_id : prevRow.channel_id,
      mute_duration:
        incoming.mute_duration !== undefined ? incoming.mute_duration : prevRow.mute_duration,
      current_count:
        incoming.current_count !== undefined ? incoming.current_count : prevRow.current_count,
      reset_requested_at: 0,
    });

    const reset = body.action === "reset_count" || incoming.reset_count === true;
    if (reset) {
      next.current_count = 0;
      next.reset_requested_at = Date.now();
    }

    // channel must belong to this guild (same check as /api/time-messages)
    if (next.channel_id) {
      const channels = await fetchGuildTextChannels(env, guildId);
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

    await ensureCountingSchema(env);
    const gid = String(guildId);

    const stmts = [
      {
        sql:
          "INSERT INTO counting_settings (guild_id, channel_id, mute_duration, current_count, last_user_id) " +
          "VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(guild_id) DO UPDATE SET " +
          "channel_id = excluded.channel_id, mute_duration = excluded.mute_duration, " +
          "current_count = excluded.current_count, last_user_id = excluded.last_user_id",
        args: [
          gid,
          next.channel_id,
          next.mute_duration,
          reset ? 0 : next.current_count,
          null,
        ],
      },
    ];
    stmts.push({
      sql:
        "INSERT INTO feature_toggles (guild_id, feature, enabled) VALUES (?, ?, ?) " +
        "ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled",
      args: [gid, "counting", next.enabled ? 1 : 0],
    });
    await tursoBatch(env, stmts);
    await touchSyncMeta(env, "counting", gid, "dashboard");

    return json({
      ok: true,
      guild_id: guildId,
      counting: next,
      source: "turso",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "turso_write_failed", message: String(e) }, 500);
  }
}
