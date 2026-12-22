import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import { validateGuildChannelRoleIds } from "../_lib/guild-membership.js";
import {
  validateComponentsV2,
  resolveEffectiveComponentsV2,
  STREAKS_DEFAULT_TEXT,
} from "../_lib/components-v2.js";
import {
  tursoConfigured,
  tursoExecute,
  tursoBatch,
  ensureStreaksSchema,
  readFeatureToggle,
  featureToggleStatement,
  syncMetaStatement,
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

// Non-message settings only. The Components V2 definition
// (notify_components) is handled separately, and the legacy notify_message
// column is never read from the client nor written back — it survives only
// as a migration source when resolving the effective definition. A legacy
// notify_message field in a request body is therefore ignored.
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
    nick_threshold,
    nick_emoji,
    timezone_offset,
  };
}

// API response shape for settings: base fields plus the effective V2
// definition and whether it was migrated (computed because the saved
// definition was absent/invalid). The legacy notify_message is omitted.
function settingsResponse(settings, effective) {
  return {
    enabled: settings.enabled,
    messages_needed: settings.messages_needed,
    notify_channel_id: settings.notify_channel_id,
    notify_components: effective.value,
    notify_components_migrated: effective.migrated,
    nick_threshold: settings.nick_threshold,
    nick_emoji: settings.nick_emoji,
    timezone_offset: settings.timezone_offset,
  };
}

// Internal only: pull the legacy plain-text template out of a stored row so
// it can seed the migrated default layout. Never exposed in API responses.
function legacyNotifyMessage(row) {
  if (!row || typeof row !== "object") return "";
  const v = row.notify_message;
  if (typeof v === "string") return v;
  if (v && typeof v === "object") {
    if (typeof v.text === "string") return v.text;
    if (typeof v.message === "string") return v.message;
    return "";
  }
  if (v != null) {
    const s = String(v);
    return s === "[object Object]" ? "" : s;
  }
  return "";
}

function effectiveFromRow(row) {
  return resolveEffectiveComponentsV2(
    row ? row.notify_components : null,
    legacyNotifyMessage(row),
    STREAKS_DEFAULT_TEXT
  );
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
  // notify_message is selected read-only, purely as the migration source for
  // the effective definition; it is never returned or written by this API.
  const up = await tursoExecute(
    env,
    `SELECT messages_needed, notify_channel_id, nick_threshold, nick_emoji,
            notify_message, notify_components, enabled, timezone_offset FROM streaks_settings WHERE guild_id = ?`,
    [guildId]
  );
  const row =
    up.rows && up.rows[0] ? rowToObj(up.columns, up.rows[0]) : null;
  const settings = normalizeSettings(row || {});
  settings.enabled = await readFeatureToggle(env, guildId, "streaks");
  const rr = await tursoExecute(
    env,
    "SELECT streak_count, role_id FROM streaks_roles WHERE guild_id = ? ORDER BY streak_count ASC",
    [guildId]
  );
  const roles = normalizeRoles(
    (rr.rows || []).map((row) => rowToObj(rr.columns, row))
  );
  return { settings: settingsResponse(settings, effectiveFromRow(row)), roles };
}

// Effective definition of the pre-existing stored row, without persisting
// anything. Used when a POST omits notify_components (preserve semantics):
// the response still reports the effective definition + migrated flag.
async function readStoredEffective(env, guildId) {
  await ensureStreaksSchema(env);
  const up = await tursoExecute(
    env,
    "SELECT notify_message, notify_components FROM streaks_settings WHERE guild_id = ?",
    [guildId]
  );
  const row =
    up.rows && up.rows[0] ? rowToObj(up.columns, up.rows[0]) : null;
  return effectiveFromRow(row);
}

// components === null means "field absent from the request": leave the
// stored definition untouched instead of wiping it. The legacy
// notify_message column is omitted from both the INSERT column list and the
// ON CONFLICT update in either branch — this API never writes it.
async function writeStreaksToTurso(env, guildId, settings, components, roles, source) {
  await ensureStreaksSchema(env);
  const keepComponents = components === null;
  const settingsStmt = keepComponents
    ? {
        sql: `INSERT INTO streaks_settings (
                guild_id, messages_needed, notify_channel_id, nick_threshold,
                nick_emoji, enabled, timezone_offset
              ) VALUES (?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(guild_id) DO UPDATE SET
                messages_needed = excluded.messages_needed,
                notify_channel_id = excluded.notify_channel_id,
                nick_threshold = excluded.nick_threshold,
                nick_emoji = excluded.nick_emoji,
                enabled = excluded.enabled,
                timezone_offset = excluded.timezone_offset`,
        args: [
          guildId,
          settings.messages_needed,
          settings.notify_channel_id,
          settings.nick_threshold,
          settings.nick_emoji,
          settings.enabled,
          settings.timezone_offset,
        ],
      }
    : {
        sql: `INSERT INTO streaks_settings (
                guild_id, messages_needed, notify_channel_id, nick_threshold,
                nick_emoji, notify_components, enabled, timezone_offset
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(guild_id) DO UPDATE SET
                messages_needed = excluded.messages_needed,
                notify_channel_id = excluded.notify_channel_id,
                nick_threshold = excluded.nick_threshold,
                nick_emoji = excluded.nick_emoji,
                notify_components = excluded.notify_components,
                enabled = excluded.enabled,
                timezone_offset = excluded.timezone_offset`,
        args: [
          guildId,
          settings.messages_needed,
          settings.notify_channel_id,
          settings.nick_threshold,
          settings.nick_emoji,
          components,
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
  // Toggle + sync touches fold into the same pipeline (was 5 subrequests).
  const touchNow = Date.now();
  stmts.push(
    featureToggleStatement(guildId, "streaks", settings.enabled),
    syncMetaStatement("streaks", guildId, source, touchNow),
    syncMetaStatement("streaks_settings", guildId, source, touchNow),
    syncMetaStatement("streaks_roles", guildId, source, touchNow)
  );
  await tursoBatch(env, stmts);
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
      settings: settingsResponse(
        normalizeSettings({}),
        effectiveFromRow(null)
      ),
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
      { error: "turso_read_failed" },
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

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

  const settings = normalizeSettings(body.settings || body);
  const roles = normalizeRoles(body.roles || body.streaks_roles || []);

  // Custom Components V2 definition (the one streak-up message): only touch
  // the stored value when the field is actually present in the request
  // (absent = preserve exactly, so saving unrelated settings can never wipe
  // it, and the migration is not persisted merely because the field was
  // absent). A present definition is required to be valid — empty/null/
  // whitespace/[]/non-string/invalid are rejected with 400 before anything
  // is written. A legacy notify_message field, if sent, is ignored.
  const rawSettings = body.settings || body;
  let components = null; // preserve marker for writeStreaksToTurso
  let effective = null;
  if (Object.prototype.hasOwnProperty.call(rawSettings, "notify_components")) {
    const v = validateComponentsV2(rawSettings.notify_components);
    if (!v.ok) {
      return json({ error: "invalid_components", message: v.error }, 400);
    }
    components = v.value;
    effective = { value: v.value, migrated: false };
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

  // Cross-guild guard: notify channel + reward roles must belong to
  // this guild (fail-closed; see _lib/guild-membership.js).
  const membershipError = await validateGuildChannelRoleIds(
    env,
    guildId,
    session.access_token,
    {
      channelIds: settings.notify_channel_id
        ? [settings.notify_channel_id]
        : [],
      roleIds: roles.map((r) => r.role_id),
    }
  );
  if (membershipError) {
    return json(
      { error: membershipError.error, message: membershipError.message },
      membershipError.status
    );
  }

  try {
    if (effective === null) {
      // Field absent: report the pre-existing row's effective definition
      // without persisting any migration.
      effective = await readStoredEffective(env, guildId);
    }
    const updated_at = await writeStreaksToTurso(
      env,
      guildId,
      settings,
      components,
      roles,
      "dashboard"
    );
    return json({
      ok: true,
      guild_id: guildId,
      settings: settingsResponse(settings, effective),
      roles,
      source: "turso",
      updated_at,
      updated_by: String(session.id),
    });
  } catch (e) {
    return json(
      { error: "turso_write_failed" },
      500
    );
  }
}
