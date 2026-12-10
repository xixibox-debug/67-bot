import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import { validateComponentsV2 } from "../_lib/components-v2.js";
import {
  tursoConfigured,
  tursoExecute,
  tursoBatch,
  ensureStreaksSchema,
  touchSyncMeta,
  readFeatureToggle,
  writeFeatureToggle,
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

function normalizeSettings(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let enabled = 0;
  if (o.enabled === true || o.enabled === 1 || o.enabled === "1") enabled = 1;
  else if (o.enabled === false || o.enabled === 0 || o.enabled === "0") enabled = 0;

  let messages_needed = parseInt(o.messages_needed, 10);
  if (!Number.isFinite(messages_needed) || messages_needed < 1) messages_needed = 20;
  if (messages_needed > 10000) messages_needed = 10000;

  let notify_channel_id = String(o.notify_channel_id || "").trim();
  if (notify_channel_id && !/^\d{5,20}$/.test(notify_channel_id)) notify_channel_id = "";

  let notify_message = "";
  if (typeof o.notify_message === "string") notify_message = o.notify_message;
  else if (o.notify_message && typeof o.notify_message === "object") {
    if (typeof o.notify_message.text === "string") notify_message = o.notify_message.text;
    else if (typeof o.notify_message.message === "string") notify_message = o.notify_message.message;
  } else if (o.notify_message != null) {
    notify_message = String(o.notify_message);
    if (notify_message === "[object Object]") notify_message = "";
  }
  notify_message = notify_message.slice(0, 500);

  // Custom Components V2 definition (JSON string). Passed through verbatim;
  // structural validation happens in onRequestPost via validateComponentsV2.
  const notify_components =
    typeof o.notify_components === "string" ? o.notify_components : "";

  let nick_threshold = parseInt(o.nick_threshold, 10);
  if (!Number.isFinite(nick_threshold) || nick_threshold < 0) nick_threshold = 3;
  if (nick_threshold > 10000) nick_threshold = 10000;

  let nick_emoji = String(o.nick_emoji || "🔥").trim().slice(0, 80);
  if (!nick_emoji) nick_emoji = "🔥";

  let timezone_offset = parseInt(o.timezone_offset, 10);
  if (!Number.isFinite(timezone_offset)) timezone_offset = 0;
  if (timezone_offset < -12) timezone_offset = -12;
  if (timezone_offset > 14) timezone_offset = 14;

  return {
    enabled,
    messages_needed,
    notify_channel_id,
    notify_message,
    notify_components,
    nick_threshold,
    nick_emoji,
    timezone_offset,
  };
}

function normalizeRoles(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const r of list) {
    const streak_count = parseInt(r.streak_count ?? r.level ?? r.count, 10);
    const role_id = String(r.role_id || "").trim();
    if (!Number.isFinite(streak_count) || streak_count < 1 || streak_count > 10000) continue;
    if (!/^\d{17,20}$/.test(role_id)) continue;
    const key = String(streak_count);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ streak_count, role_id });
  }
  out.sort((a, b) => a.streak_count - b.streak_count);
  return out;
}

function rowToObj(columns, row) {
  const o = {};
  columns.forEach((c, i) => {
    o[c] = row[i];
  });
  return o;
}

async function readStreaksFromTurso(env, guildId) {
  await ensureStreaksSchema(env);
  const up = await tursoExecute(
    env,
    `SELECT messages_needed, notify_channel_id, nick_threshold, nick_emoji,
            notify_message, notify_components, enabled, timezone_offset FROM streaks_settings WHERE guild_id = ?`,
    [guildId]
  );
  let settings = normalizeSettings({});
  if (up.rows && up.rows[0]) {
    settings = normalizeSettings(rowToObj(up.columns, up.rows[0]));
  }
  settings.enabled = await readFeatureToggle(env, guildId, "streaks");
  const rr = await tursoExecute(
    env,
    "SELECT streak_count, role_id FROM streaks_roles WHERE guild_id = ? ORDER BY streak_count ASC",
    [guildId]
  );
  const roles = normalizeRoles(
    (rr.rows || []).map((row) => rowToObj(rr.columns, row))
  );
  return { settings, roles };
}

async function writeStreaksToTurso(env, guildId, settings, roles, source) {
  await ensureStreaksSchema(env);
  // notify_components === null means "field absent from the request":
  // leave the stored definition untouched instead of wiping it.
  const keepComponents = settings.notify_components === null;
  const settingsStmt = keepComponents
    ? {
        sql: `INSERT INTO streaks_settings (
                guild_id, messages_needed, notify_channel_id, nick_threshold,
                nick_emoji, notify_message, enabled, timezone_offset
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(guild_id) DO UPDATE SET
                messages_needed = excluded.messages_needed,
                notify_channel_id = excluded.notify_channel_id,
                nick_threshold = excluded.nick_threshold,
                nick_emoji = excluded.nick_emoji,
                notify_message = excluded.notify_message,
                enabled = excluded.enabled,
                timezone_offset = excluded.timezone_offset`,
        args: [
          guildId,
          settings.messages_needed,
          settings.notify_channel_id,
          settings.nick_threshold,
          settings.nick_emoji,
          settings.notify_message,
          settings.enabled,
          settings.timezone_offset,
        ],
      }
    : {
        sql: `INSERT INTO streaks_settings (
                guild_id, messages_needed, notify_channel_id, nick_threshold,
                nick_emoji, notify_message, notify_components, enabled, timezone_offset
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(guild_id) DO UPDATE SET
                messages_needed = excluded.messages_needed,
                notify_channel_id = excluded.notify_channel_id,
                nick_threshold = excluded.nick_threshold,
                nick_emoji = excluded.nick_emoji,
                notify_message = excluded.notify_message,
                notify_components = excluded.notify_components,
                enabled = excluded.enabled,
                timezone_offset = excluded.timezone_offset`,
        args: [
          guildId,
          settings.messages_needed,
          settings.notify_channel_id,
          settings.nick_threshold,
          settings.nick_emoji,
          settings.notify_message,
          settings.notify_components || "",
          settings.enabled,
          settings.timezone_offset,
        ],
      };
  const stmts = [
    settingsStmt,
    {
      sql: "DELETE FROM streaks_roles WHERE guild_id = ?",
      args: [guildId],
    },
  ];
  for (const r of roles) {
    stmts.push({
      sql: "INSERT INTO streaks_roles (guild_id, streak_count, role_id) VALUES (?, ?, ?)",
      args: [guildId, r.streak_count, r.role_id],
    });
  }
  await tursoBatch(env, stmts);
  await writeFeatureToggle(env, guildId, "streaks", settings.enabled);
  await touchSyncMeta(env, "streaks", guildId, source);
  await touchSyncMeta(env, "streaks_settings", guildId, source);
  await touchSyncMeta(env, "streaks_roles", guildId, source);
  return Date.now();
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
      roles: [],
      warning: "turso_not_configured",
      source: "empty",
    });
  }

  try {
    const { settings, roles } = await readStreaksFromTurso(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      settings,
      roles,
      source: "turso",
    });
  } catch (e) {
    return json(
      { error: "turso_read_failed", message: String(e && e.message ? e.message : e) },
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
  } catch {
    return json({ error: "bad_json" }, 400);
  }

  const guildId = String(body.guild_id || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

  const settings = normalizeSettings(body.settings || body);
  const roles = normalizeRoles(body.roles || body.streaks_roles || []);

  // Custom Components V2 definition: only touch the stored value when the
  // field is actually present in the request (absent = preserve, so saving
  // unrelated settings can never wipe it). Invalid definitions are rejected
  // with 400 before anything is written.
  const rawSettings = body.settings || body;
  if (Object.prototype.hasOwnProperty.call(rawSettings, "notify_components")) {
    const v = validateComponentsV2(rawSettings.notify_components);
    if (!v.ok) {
      return json({ error: "invalid_components", message: v.error }, 400);
    }
    settings.notify_components = v.value;
  } else {
    settings.notify_components = null; // preserve marker for writeStreaksToTurso
  }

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
    const updated_at = await writeStreaksToTurso(
      env,
      guildId,
      settings,
      roles,
      "dashboard"
    );
    const outSettings = { ...settings };
    if (outSettings.notify_components === null) {
      // Preserved server-side; don't clobber the client's copy with the marker.
      delete outSettings.notify_components;
    }
    return json({
      ok: true,
      guild_id: guildId,
      settings: outSettings,
      roles,
      source: "turso",
      updated_at,
      updated_by: String(session.id),
    });
  } catch (e) {
    return json(
      { error: "turso_write_failed", message: String(e && e.message ? e.message : e) },
      500
    );
  }
}
