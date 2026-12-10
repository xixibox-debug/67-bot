import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  tursoBatch,
  tursoExecute,
  readFeatureToggle,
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
 * - schedules live in the announcements table (time = UTC HH:MM), the exact
 *   table the bot /settings writes; push (immediate after /settings) and
 *   pull (every 120s) both cover it, so changes flow both ways.
 * - the on/off switch is feature_toggles "timemsg" (same as the /settings
 *   toggle; no row = off, matching bot is_feature_enabled).
 * - time_message_meta is a dashboard-owned side table (per-rule tz for
 *   display); the bot sync loops only touch known tables.
 * - guild ownership of announcements is resolved by channel_id, the same
 *   way the bot apply_dashboard_sync does it.
 */
async function ensureTimeMessageSchema(env) {
  await tursoBatch(env, [
    {
      sql:
        "CREATE TABLE IF NOT EXISTS announcements (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
        "time TEXT, " +
        "message TEXT, " +
        "channel_id TEXT)",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS time_message_meta (" +
        "announcement_id INTEGER PRIMARY KEY, " +
        "guild_id TEXT NOT NULL, " +
        "tz TEXT)",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS feature_toggles (" +
        "guild_id TEXT NOT NULL, " +
        "feature TEXT NOT NULL, " +
        "enabled INTEGER DEFAULT 0, " +
        "PRIMARY KEY (guild_id, feature))",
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
}

/** Text channels (type 0 / 5) of the guild via bot token, same as /api/guild-resources. Returns null on failure. */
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

function normalizeTime(t) {
  const m = String(t || "").trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return "";
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return "";
  return (h < 10 ? "0" : "") + h + ":" + (min < 10 ? "0" : "") + min;
}

function normalizeItems(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((r) => {
      const id = Number(r.id) || 0;
      const time = normalizeTime(r.time);
      const channel_id = String(r.channel_id || "").trim().slice(0, 32);
      const message = String(r.message || "").trim().slice(0, 2000);
      const tz =
        /^-?\d{1,2}$/.test(String(r.tz ?? "").trim()) &&
        Number(r.tz) >= -12 &&
        Number(r.tz) <= 14
          ? String(r.tz).trim()
          : "";
      return { id, time, channel_id, message, tz };
    })
    .filter((r) => r.time && r.channel_id && r.message);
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
      enabled: 0,
      items: [],
      warning: "no_turso",
      source: "empty",
    });
  }

  try {
    await ensureTimeMessageSchema(env);

    const channels = await fetchGuildTextChannels(env, guildId);
    if (!channels) {
      return json({
        ok: true,
        guild_id: guildId,
        enabled: 0,
        items: [],
        warning: "channels_unavailable",
        source: "empty",
      });
    }
    const channelSet = new Set(channels);

    // bot is_feature_enabled: no "timemsg" row = off
    const enabled = await readFeatureToggle(env, guildId, "timemsg");

    const [annRes, metaRes] = await tursoBatch(env, [
      { sql: "SELECT id, time, message, channel_id FROM announcements ORDER BY id" },
      {
        sql: "SELECT announcement_id, tz FROM time_message_meta WHERE guild_id = ?",
        args: [String(guildId)],
      },
    ]);

    const tzMap = new Map();
    for (const row of metaRes.rows || []) {
      tzMap.set(Number(row[0]), row[1] == null ? "" : String(row[1]));
    }

    const items = (annRes.rows || [])
      .filter((row) => channelSet.has(String(row[3])))
      .map((row) => {
        const id = Number(row[0]);
        return {
          id,
          time: String(row[1] || ""),
          message: String(row[2] || ""),
          channel_id: String(row[3]),
          tz: tzMap.has(id) ? tzMap.get(id) : "",
        };
      });

    return json({ ok: true, guild_id: guildId, enabled, items, source: "turso" });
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
    const enabled = body.enabled === 0 || body.enabled === false ? 0 : 1;
    const items = normalizeItems(body.items);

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
    const channelSet = new Set(channels);
    for (const r of items) {
      if (!channelSet.has(r.channel_id)) {
        return json(
          { error: "invalid_channel", message: "Channel not in this guild: " + r.channel_id },
          400
        );
      }
    }

    await ensureTimeMessageSchema(env);

    const gid = String(guildId);

    // row-level diff：先讀現有列，只寫有變動的（不再整批 DELETE 重插）
    const [annRes, metaRes] = await tursoBatch(env, [
      { sql: "SELECT id, time, message, channel_id FROM announcements" },
      { sql: "SELECT announcement_id, tz FROM time_message_meta WHERE guild_id = ?", args: [gid] },
    ]);
    const exAnn = new Map();
    for (const row of annRes.rows || []) {
      if (channelSet.has(String(row[3]))) {
        exAnn.set(Number(row[0]), {
          time: String(row[1] || ""),
          message: String(row[2] || ""),
          channel_id: String(row[3]),
        });
      }
    }
    const exTz = new Map(
      (metaRes.rows || []).map((row) => [Number(row[0]), row[1] == null ? "" : String(row[1])])
    );

    const maxRes = await tursoExecute(env, "SELECT COALESCE(MAX(id), 0) FROM announcements");
    let nextId = Number((maxRes.rows && maxRes.rows[0] && maxRes.rows[0][0]) || 0);

    const stmts = [];
    const annUpsert =
      "INSERT INTO announcements (id, time, message, channel_id) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET time = excluded.time, message = excluded.message, channel_id = excluded.channel_id";
    const metaUpsert =
      "INSERT INTO time_message_meta (announcement_id, guild_id, tz) VALUES (?, ?, ?) " +
      "ON CONFLICT(announcement_id) DO UPDATE SET tz = excluded.tz, guild_id = excluded.guild_id";
    const usedIds = new Set();
    for (const r of items) {
      let id = Number(r.id) || 0;
      if (!id || usedIds.has(id) || !exAnn.has(id)) {
        do {
          id = ++nextId;
        } while (usedIds.has(id) || exAnn.has(id));
      }
      usedIds.add(id);
      const ex = exAnn.get(id);
      if (!ex || ex.time !== r.time || ex.message !== r.message || ex.channel_id !== r.channel_id) {
        stmts.push({ sql: annUpsert, args: [id, r.time, r.message, r.channel_id] });
      }
      if ((exTz.get(id) || "") !== (r.tz || "")) {
        stmts.push({ sql: metaUpsert, args: [id, gid, r.tz] });
      }
    }
    for (const id of exAnn.keys()) {
      if (!usedIds.has(id)) {
        stmts.push({ sql: "DELETE FROM announcements WHERE id = ?", args: [id] });
        stmts.push({ sql: "DELETE FROM time_message_meta WHERE announcement_id = ?", args: [id] });
      }
    }
    const toggleUpsert =
      "INSERT INTO feature_toggles (guild_id, feature, enabled) VALUES (?, ?, ?) " +
      "ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled";
    stmts.push({ sql: toggleUpsert, args: [gid, "timemsg", enabled] });
    stmts.push({
      sql:
        "INSERT INTO sync_meta (scope, guild_id, updated_at, source) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(scope, guild_id) DO UPDATE SET updated_at = excluded.updated_at, source = excluded.source",
      args: ["time_messages", gid, Date.now(), "dashboard"],
    });

    await tursoBatch(env, stmts);

    return json({
      ok: true,
      guild_id: guildId,
      enabled,
      items,
      source: "turso",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "turso_write_failed", message: String(e) }, 500);
  }
}
