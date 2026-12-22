import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  ensureSchema,
  tursoBatch,
  tursoExecute,
  readFeatureToggle,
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

/**
 * Turso direct — aligned with bot main.py:
 * - schedules live in the announcements table (time = UTC HH:MM), the exact
 *   table the bot /settings writes; push (immediate after /settings) and
 *   pull (every 120s) both cover it, so changes flow both ways.
 * - the on/off switch is feature_toggles "timemsg" (same as the /settings
 *   toggle; no row = off, matching bot is_feature_enabled).
 * - tz 的唯一真相是 announcements.tz（bot 面板讀寫同一欄，time 存 UTC）。
 *   舊版 dashboard 把 tz 存 side table time_message_meta；ensure 時把舊值
 *   遷移到 announcements.tz 並刪掉已遷移的 meta 列，之後不再寫 meta，
 *   跨邊編輯不會再位移 8 小時。
 * - guild ownership of announcements is resolved by channel_id, the same
 *   way the bot apply_dashboard_sync does it.
 */
async function ensureTimeMessageSchema(env) {
  // 舊表補 tz 欄（不帶 DEFAULT，讓既有列先是 NULL 才能分辨未遷移）；
  // ensureSchema 只在欄位真的缺時才 ALTER，不再每次 try/catch 發一趟。
  // 遷移舊 meta tz → announcements.tz（canonical）放在 after：跟著
  // ensure 一起 memoize（每個 isolate 跑一次、冷啟動重跑），UPDATE+DELETE
  // 合併成一個 pipeline。搬完刪 meta 列，避免 stale meta 回蓋 bot 改過的 tz。
  return ensureSchema(env, "time-messages", [
    {
      sql:
        "CREATE TABLE IF NOT EXISTS announcements (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
        "time TEXT, " +
        "message TEXT, " +
        "channel_id TEXT, " +
        "tz INTEGER DEFAULT 0)",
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
  ], [
    "ALTER TABLE announcements ADD COLUMN tz INTEGER",
  ], async () => {
    try {
      await tursoBatch(env, [
        {
          sql:
            "UPDATE announcements SET tz = CAST((SELECT m.tz FROM time_message_meta m " +
            "WHERE m.announcement_id = announcements.id) AS INTEGER) " +
            "WHERE EXISTS (SELECT 1 FROM time_message_meta m " +
            "WHERE m.announcement_id = announcements.id " +
            "AND m.tz IS NOT NULL AND TRIM(CAST(m.tz AS TEXT)) != '') " +
            "AND (announcements.tz IS NULL OR announcements.tz = 0)",
        },
        {
          sql:
            "DELETE FROM time_message_meta WHERE announcement_id IN " +
            "(SELECT id FROM announcements WHERE tz IS NOT NULL)",
        },
      ]);
    } catch (_) {}
  });
}

/** Text channels (type 0 / 5) of the guild via bot token, same as /api/guild-resources. Returns null on failure. */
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

    const channels = await fetchGuildTextChannels(env, guildId, session.access_token);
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

    // tz 只讀 canonical announcements.tz（ensure 已把舊 meta 遷移進來）
    const annRes = await tursoExecute(
      env,
      "SELECT id, time, message, channel_id, tz FROM announcements ORDER BY id"
    );

    const items = (annRes.rows || [])
      .filter((row) => channelSet.has(String(row[3])))
      .map((row) => {
        const id = Number(row[0]);
        return {
          id,
          time: String(row[1] || ""),
          message: String(row[2] || ""),
          channel_id: String(row[3]),
          tz: row[4] == null ? "0" : String(row[4]),
        };
      });

    return json({ ok: true, guild_id: guildId, enabled, items, source: "turso" });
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

  try {
    const enabled = body.enabled === 0 || body.enabled === false ? 0 : 1;
    const items = normalizeItems(body.items);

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
    const annRes = await tursoExecute(
      env,
      "SELECT id, time, message, channel_id, tz FROM announcements"
    );
    const exAnn = new Map();
    for (const row of annRes.rows || []) {
      if (channelSet.has(String(row[3]))) {
        exAnn.set(Number(row[0]), {
          time: String(row[1] || ""),
          message: String(row[2] || ""),
          channel_id: String(row[3]),
          tz: row[4] == null ? "0" : String(row[4]),
        });
      }
    }

    const stmts = [];
    // New rows omit id entirely: announcements.id is INTEGER PRIMARY
    // KEY AUTOINCREMENT, so SQLite/Turso assigns the id atomically
    // inside the INSERT. The old code read MAX(id) and allocated
    // ++nextId in JS (TOCTOU): two concurrent saves — even for
    // different guilds — could pick the same id, and the
    // ON CONFLICT(id) DO UPDATE then overwrote the other save's
    // announcement (cross-guild hijack). Existing rows are updated
    // by id only, and only when the id was read back as belonging
    // to this guild (exAnn); an unknown/foreign/duplicate id is
    // treated as a brand-new row instead of an upsert target.
    const usedIds = new Set();
    for (const r of items) {
      const tzVal = r.tz === "" || r.tz == null ? 0 : Number(r.tz);
      let id = Number(r.id) || 0;
      if (!id || usedIds.has(id) || !exAnn.has(id)) {
        stmts.push({
          sql: "INSERT INTO announcements (time, message, channel_id, tz) VALUES (?, ?, ?, ?)",
          args: [r.time, r.message, r.channel_id, tzVal],
        });
        continue;
      }
      usedIds.add(id);
      const ex = exAnn.get(id);
      if (
        ex.time !== r.time ||
        ex.message !== r.message ||
        ex.channel_id !== r.channel_id ||
        Number(ex.tz) !== tzVal
      ) {
        stmts.push({
          sql: "UPDATE announcements SET time = ?, message = ?, channel_id = ?, tz = ? WHERE id = ?",
          args: [r.time, r.message, r.channel_id, tzVal, id],
        });
      }
      // 清掉該列可能殘留的舊 meta，避免遷移邏輯日後誤判
      stmts.push({
        sql: "DELETE FROM time_message_meta WHERE announcement_id = ?",
        args: [id],
      });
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

    // Return the persisted rows with their real AUTOINCREMENT ids:
    // the dashboard adopts data.items as its state, so echoing the
    // input (new rows have no id) would make the next save treat
    // them as new again and churn delete+insert.
    let savedItems = items;
    try {
      const after = await tursoExecute(
        env,
        "SELECT id, time, message, channel_id, tz FROM announcements ORDER BY id"
      );
      savedItems = (after.rows || [])
        .filter((row) => channelSet.has(String(row[3])))
        .map((row) => ({
          id: Number(row[0]),
          time: String(row[1] || ""),
          message: String(row[2] || ""),
          channel_id: String(row[3]),
          tz: row[4] == null ? "0" : String(row[4]),
        }));
    } catch (_) {}

    return json({
      ok: true,
      guild_id: guildId,
      enabled,
      items: savedItems,
      source: "turso",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "turso_write_failed" }, 500);
  }
}
