import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import { validateGuildChannelRoleIds } from "../_lib/guild-membership.js";
import {
  tursoConfigured,
  tursoExecute,
  tursoBatch,
  syncMetaStatement,
  ensureWarnSchema,
} from "../_lib/turso.js";

/**
 * Warn dashboard ↔ bot (Turso, same tables the bot reads):
 * - settings → warn_settings (dashboard_enabled / reply_allowed / reply_channel_id)
 * - stats    → aggregated live from the warns table the bot writes
 * Save touches sync_meta scope='warn'; the bot fastpulls warn_settings
 * within a few seconds. GET reads Turso, so Discord /settings changes and
 * real warn history show up here.
 * (Previously this only wrote Cloudflare KV placeholders, which the bot
 * never read and which always showed stats 0/—.)
 */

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

function normalizeEnabled(v, def = 1) {
  if (v === false || v === 0 || v === "0") return 0;
  if (v === true || v === 1 || v === "1") return 1;
  return def;
}

/** Align with Discord /settings Warn (dashboard log + reply). */
function normalizeSettings(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let reply_channel_id = String(o.reply_channel_id || "").trim();
  if (reply_channel_id && !/^\d{5,20}$/.test(reply_channel_id)) {
    reply_channel_id = "";
  }
  return {
    dashboard_enabled: normalizeEnabled(o.dashboard_enabled ?? o.enabled, 1),
    reply_allowed: normalizeEnabled(o.reply_allowed, 1),
    reply_channel_id,
  };
}

function rowObj(columns, row) {
  const o = {};
  (columns || []).forEach((c, i) => {
    o[c] = Array.isArray(row) ? row[i] : row[c];
  });
  return o;
}

async function loadSettings(env, guildId) {
  const r = await tursoExecute(
    env,
    "SELECT dashboard_enabled, reply_allowed, reply_channel_id FROM warn_settings WHERE guild_id = ?",
    [String(guildId)]
  );
  const row = (r.rows || [])[0];
  if (!row) return normalizeSettings({});
  return normalizeSettings(rowObj(r.columns, row));
}

/** Real stats from warns (mirrors bot get_warn_stats). IDs, not names:
 *  the API has no member cache; highest_user carries "<id> (<count>)". */
async function loadStats(env, guildId) {
  const gid = String(guildId);
  const [totalR, topR, latestR] = await Promise.all([
    tursoExecute(env, "SELECT COUNT(*) AS total FROM warns WHERE guild_id = ?", [gid]),
    tursoExecute(
      env,
      "SELECT target_id, COUNT(*) AS c FROM warns WHERE guild_id = ? " +
        "GROUP BY target_id ORDER BY c DESC LIMIT 1",
      [gid]
    ),
    tursoExecute(
      env,
      "SELECT target_id, warner_id FROM warns WHERE guild_id = ? ORDER BY id DESC LIMIT 1",
      [gid]
    ),
  ]);
  const totalRow = (totalR.rows || [])[0];
  const total = totalRow
    ? Math.max(0, parseInt(rowObj(totalR.columns, totalRow).total, 10) || 0)
    : 0;
  const topRow = (topR.rows || [])[0];
  const top = topRow ? rowObj(topR.columns, topRow) : null;
  const latestRow = (latestR.rows || [])[0];
  const latest = latestRow ? rowObj(latestR.columns, latestRow) : null;
  const highestCount = top ? parseInt(top.c, 10) || 0 : 0;
  return {
    total,
    highest_user: top ? String(top.target_id) + " (" + highestCount + ")" : "",
    highest_user_id: top ? String(top.target_id) : "",
    highest_count: highestCount,
    latest_from: latest ? String(latest.warner_id) : "",
    latest_to: latest ? String(latest.target_id) : "",
  };
}

async function loadGuild(env, guildId) {
  await ensureWarnSchema(env);
  const [settings, stats] = await Promise.all([
    loadSettings(env, guildId),
    loadStats(env, guildId),
  ]);
  return { settings, stats };
}

async function saveSettings(env, guildId, settings) {
  const n = normalizeSettings(settings);
  await ensureWarnSchema(env);
  await tursoBatch(env, [
    {
      sql:
        "INSERT INTO warn_settings (guild_id, dashboard_enabled, reply_allowed, reply_channel_id) " +
        "VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(guild_id) DO UPDATE SET dashboard_enabled = excluded.dashboard_enabled, " +
        "reply_allowed = excluded.reply_allowed, reply_channel_id = excluded.reply_channel_id",
      args: [String(guildId), n.dashboard_enabled, n.reply_allowed, n.reply_channel_id || null],
    },
    syncMetaStatement("warn", guildId, "dashboard"),
  ]);
  return n;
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
      settings: normalizeSettings({}),
      stats: { total: 0, highest_user: "", latest_from: "", latest_to: "" },
      warning: "no_turso",
      source: "empty",
    });
  }

  try {
    const { settings, stats } = await loadGuild(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      settings,
      stats,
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

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

  if (!tursoConfigured(env)) {
    return json(
      { error: "no_turso", message: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing" },
      500
    );
  }

  // Cross-guild guard: the reply channel must belong to this guild
  // (fail-closed; see _lib/guild-membership.js).
  const normalized = normalizeSettings(body.settings || body);
  const membershipError = await validateGuildChannelRoleIds(
    env,
    guildId,
    session.access_token,
    {
      channelIds: normalized.reply_channel_id
        ? [normalized.reply_channel_id]
        : [],
    }
  );
  if (membershipError) {
    return json(
      { error: membershipError.error, message: membershipError.message },
      membershipError.status
    );
  }

  try {
    const settings = await saveSettings(env, guildId, body.settings || body);
    const stats = await loadStats(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      settings,
      stats,
      source: "turso",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "turso_write_failed" }, 500);
  }
}
