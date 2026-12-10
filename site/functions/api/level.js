import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import { validateComponentsV2 } from "../_lib/components-v2.js";
import {
  tursoConfigured,
  tursoExecute,
  tursoBatch,
  ensureLevelSchema,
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

function normalizeLevelup(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let enabled = 0;
  if (o.enabled === true || o.enabled === 1 || o.enabled === "1") enabled = 1;
  else if (o.enabled === false || o.enabled === 0 || o.enabled === "0") enabled = 0;
  return {
    channel_id: String(o.channel_id || "").trim(),
    message: String(o.message || "").slice(0, 500),
    // Custom Components V2 definition (JSON string), passed through verbatim;
    // structural validation happens in onRequestPost via validateComponentsV2.
    message_components:
      typeof o.message_components === "string" ? o.message_components : "",
    reply_mode: Number(o.reply_mode) === 1 ? 1 : 0,
    admin_xp_per_level: Math.max(
      1,
      Math.min(100000, parseInt(o.admin_xp_per_level, 10) || 500)
    ),
    enabled,
  };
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
  const up = await tursoExecute(
    env,
    "SELECT channel_id, message, reply_mode, admin_xp_per_level, enabled, message_components FROM levelup WHERE guild_id = ?",
    [guildId]
  );
  let levelup = normalizeLevelup({});
  if (up.rows && up.rows[0]) {
    levelup = normalizeLevelup(rowToObj(up.columns, up.rows[0]));
  }
  levelup.enabled = await readFeatureToggle(env, guildId, "level");
  const rr = await tursoExecute(
    env,
    "SELECT level, role_id FROM level_roles WHERE guild_id = ? ORDER BY level ASC",
    [guildId]
  );
  const roles = normalizeRoles(
    (rr.rows || []).map((row) => rowToObj(rr.columns, row))
  );
  return { levelup, roles };
}

async function writeLevelToTurso(env, guildId, levelup, roles, source) {
  await ensureLevelSchema(env);
  // message_components === null means "field absent from the request":
  // leave the stored definition untouched instead of wiping it.
  const keepComponents = levelup.message_components === null;
  const levelupStmt = keepComponents
    ? {
        sql: `INSERT INTO levelup (guild_id, channel_id, message, reply_mode, admin_xp_per_level, enabled)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(guild_id) DO UPDATE SET
              channel_id = excluded.channel_id,
              message = excluded.message,
              reply_mode = excluded.reply_mode,
              admin_xp_per_level = excluded.admin_xp_per_level,
              enabled = excluded.enabled`,
        args: [
          guildId,
          levelup.channel_id,
          levelup.message,
          levelup.reply_mode,
          levelup.admin_xp_per_level,
          levelup.enabled,
        ],
      }
    : {
        sql: `INSERT INTO levelup (guild_id, channel_id, message, reply_mode, admin_xp_per_level, enabled, message_components)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(guild_id) DO UPDATE SET
              channel_id = excluded.channel_id,
              message = excluded.message,
              reply_mode = excluded.reply_mode,
              admin_xp_per_level = excluded.admin_xp_per_level,
              enabled = excluded.enabled,
              message_components = excluded.message_components`,
        args: [
          guildId,
          levelup.channel_id,
          levelup.message,
          levelup.reply_mode,
          levelup.admin_xp_per_level,
          levelup.enabled,
          levelup.message_components || "",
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
  await tursoBatch(env, stmts);
  await writeFeatureToggle(env, guildId, "level", levelup.enabled);
  const ts = await touchSyncMeta(env, "level", guildId, source);
  await touchSyncMeta(env, "levelup", guildId, source);
  await touchSyncMeta(env, "level_roles", guildId, source);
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
      levelup: normalizeLevelup({}),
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

  const levelup = normalizeLevelup(body.levelup || body);
  const roles = normalizeRoles(body.roles || body.level_roles || []);

  // Custom Components V2 definition: only touch the stored value when the
  // field is actually present in the request (absent = preserve, so saving
  // unrelated settings can never wipe it). Invalid definitions are rejected
  // with 400 before anything is written.
  const rawLevelup = body.levelup || body;
  if (Object.prototype.hasOwnProperty.call(rawLevelup, "message_components")) {
    const v = validateComponentsV2(rawLevelup.message_components);
    if (!v.ok) {
      return json({ error: "invalid_components", message: v.error }, 400);
    }
    levelup.message_components = v.value;
  } else {
    levelup.message_components = null; // preserve marker for writeLevelToTurso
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
    const updated_at = await writeLevelToTurso(
      env,
      guildId,
      levelup,
      roles,
      "dashboard"
    );
    const outLevelup = { ...levelup };
    if (outLevelup.message_components === null) {
      // Preserved server-side; don't clobber the client's copy with the marker.
      delete outLevelup.message_components;
    }
    return json({
      ok: true,
      guild_id: guildId,
      levelup: outLevelup,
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
