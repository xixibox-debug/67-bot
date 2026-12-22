import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import { validateGuildChannelRoleIds } from "../_lib/guild-membership.js";
import {
  validateComponentsV2,
  resolveEffectiveComponentsV2,
  LEVEL_DEFAULT_TEXT,
} from "../_lib/components-v2.js";
import {
  tursoConfigured,
  tursoExecute,
  tursoBatch,
  ensureLevelSchema,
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
// (message_components) is handled separately, and the legacy message column
// is never read from the client nor written back — it survives only as a
// migration source when resolving the effective definition. A legacy
// message field in a request body is therefore ignored.
function normalizeLevelup(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let enabled = 0;
  if (o.enabled === true || o.enabled === 1 || o.enabled === "1") enabled = 1;
  else if (o.enabled === false || o.enabled === 0 || o.enabled === "0") enabled = 0;
  return {
    channel_id: String(o.channel_id || "").trim(),
    reply_mode: Number(o.reply_mode) === 1 ? 1 : 0,
    admin_xp_per_level: Math.max(
      1,
      Math.min(100000, parseInt(o.admin_xp_per_level, 10) || 500)
    ),
    enabled,
  };
}

// API response shape for levelup: base fields plus the effective V2
// definition and whether it was migrated (computed because the saved
// definition was absent/invalid). The legacy message is omitted.
function levelupResponse(levelup, effective) {
  return {
    channel_id: levelup.channel_id,
    message_components: effective.value,
    message_components_migrated: effective.migrated,
    reply_mode: levelup.reply_mode,
    admin_xp_per_level: levelup.admin_xp_per_level,
    enabled: levelup.enabled,
  };
}

function effectiveFromRow(row) {
  return resolveEffectiveComponentsV2(
    row ? row.message_components : null,
    // Internal only: legacy plain-text template from the stored row, used
    // purely to seed the migrated default layout; never exposed or written.
    row && typeof row.message === "string" ? row.message : "",
    LEVEL_DEFAULT_TEXT
  );
}

function normalizeRoles(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const r of list) {
    const level = parseInt(r.level, 10);
    const role_id = String(r.role_id || "").trim();
    if (!Number.isFinite(level) || level < 1 || level > 10000) continue;
    if (!/^\d{17,20}$/.test(role_id)) continue;
    const key = String(level);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ level, role_id });
  }
  out.sort((a, b) => a.level - b.level);
  return out;
}

function rowToObj(columns, row) {
  const o = {};
  columns.forEach((c, i) => {
    o[c] = row[i];
  });
  return o;
}

async function readLevelFromTurso(env, guildId) {
  await ensureLevelSchema(env);
  // message is selected read-only, purely as the migration source for the
  // effective definition; it is never returned or written by this API.
  const up = await tursoExecute(
    env,
    "SELECT channel_id, message, reply_mode, admin_xp_per_level, enabled, message_components FROM levelup WHERE guild_id = ?",
    [guildId]
  );
  const row =
    up.rows && up.rows[0] ? rowToObj(up.columns, up.rows[0]) : null;
  const levelup = normalizeLevelup(row || {});
  levelup.enabled = await readFeatureToggle(env, guildId, "level");
  const rr = await tursoExecute(
    env,
    "SELECT level, role_id FROM level_roles WHERE guild_id = ? ORDER BY level ASC",
    [guildId]
  );
  const roles = normalizeRoles(
    (rr.rows || []).map((row) => rowToObj(rr.columns, row))
  );
  return { levelup: levelupResponse(levelup, effectiveFromRow(row)), roles };
}

// Effective definition of the pre-existing stored row, without persisting
// anything. Used when a POST omits message_components (preserve semantics):
// the response still reports the effective definition + migrated flag.
async function readStoredEffective(env, guildId) {
  await ensureLevelSchema(env);
  const up = await tursoExecute(
    env,
    "SELECT message, message_components FROM levelup WHERE guild_id = ?",
    [guildId]
  );
  const row =
    up.rows && up.rows[0] ? rowToObj(up.columns, up.rows[0]) : null;
  return effectiveFromRow(row);
}

// components === null means "field absent from the request": leave the
// stored definition untouched instead of wiping it. The legacy message
// column is omitted from both the INSERT column list and the ON CONFLICT
// update in either branch — this API never writes it.
async function writeLevelToTurso(env, guildId, levelup, components, roles, source) {
  await ensureLevelSchema(env);
  const keepComponents = components === null;
  const levelupStmt = keepComponents
    ? {
        sql: `INSERT INTO levelup (guild_id, channel_id, reply_mode, admin_xp_per_level, enabled)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(guild_id) DO UPDATE SET
              channel_id = excluded.channel_id,
              reply_mode = excluded.reply_mode,
              admin_xp_per_level = excluded.admin_xp_per_level,
              enabled = excluded.enabled`,
        args: [
          guildId,
          levelup.channel_id,
          levelup.reply_mode,
          levelup.admin_xp_per_level,
          levelup.enabled,
        ],
      }
    : {
        sql: `INSERT INTO levelup (guild_id, channel_id, reply_mode, admin_xp_per_level, enabled, message_components)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(guild_id) DO UPDATE SET
              channel_id = excluded.channel_id,
              reply_mode = excluded.reply_mode,
              admin_xp_per_level = excluded.admin_xp_per_level,
              enabled = excluded.enabled,
              message_components = excluded.message_components`,
        args: [
          guildId,
          levelup.channel_id,
          levelup.reply_mode,
          levelup.admin_xp_per_level,
          levelup.enabled,
          components,
        ],
      };
  const stmts = [
    levelupStmt,
    {
      sql: "DELETE FROM level_roles WHERE guild_id = ?",
      args: [guildId],
    },
  ];
  for (const r of roles) {
    stmts.push({
      sql: "INSERT INTO level_roles (guild_id, level, role_id) VALUES (?, ?, ?)",
      args: [guildId, r.level, r.role_id],
    });
  }
  const ts = Date.now();
  stmts.push(
    featureToggleStatement(guildId, "level", levelup.enabled),
    syncMetaStatement("level", guildId, source, ts),
    syncMetaStatement("levelup", guildId, source, ts),
    syncMetaStatement("level_roles", guildId, source, ts)
  );
  await tursoBatch(env, stmts);
  return ts;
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
      levelup: levelupResponse(normalizeLevelup({}), effectiveFromRow(null)),
      roles: [],
      warning: "turso_not_configured",
      source: "empty",
    });
  }

  try {
    const { levelup, roles } = await readLevelFromTurso(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      levelup,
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

  const levelup = normalizeLevelup(body.levelup || body);
  const roles = normalizeRoles(body.roles || body.level_roles || []);

  // Custom Components V2 definition (the one level-up message): only touch
  // the stored value when the field is actually present in the request
  // (absent = preserve exactly, so saving unrelated settings can never wipe
  // it, and the migration is not persisted merely because the field was
  // absent). A present definition is required to be valid — empty/null/
  // whitespace/[]/non-string/invalid are rejected with 400 before anything
  // is written. A legacy message field, if sent, is ignored.
  const rawLevelup = body.levelup || body;
  let components = null; // preserve marker for writeLevelToTurso
  let effective = null;
  if (Object.prototype.hasOwnProperty.call(rawLevelup, "message_components")) {
    const v = validateComponentsV2(rawLevelup.message_components);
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

  // Cross-guild guard: the level-up channel and every reward role
  // must belong to this guild (fail-closed; 502 when Discord cannot
  // answer, 400 when an id belongs to another guild).
  const membershipError = await validateGuildChannelRoleIds(
    env,
    guildId,
    session.access_token,
    {
      channelIds: levelup.channel_id ? [levelup.channel_id] : [],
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
    const updated_at = await writeLevelToTurso(
      env,
      guildId,
      levelup,
      components,
      roles,
      "dashboard"
    );
    return json({
      ok: true,
      guild_id: guildId,
      levelup: levelupResponse(levelup, effective),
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
