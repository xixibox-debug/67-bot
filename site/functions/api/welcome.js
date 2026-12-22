import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import { validateGuildChannelRoleIds } from "../_lib/guild-membership.js";
import {
  tursoConfigured,
  tursoExecute,
  tursoBatch,
  ensureWelcomeSchema,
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

const DEFAULTS = {
  enabled: 0,
  channel_id: "",
  w_title: "Hey, welcome to {guild.name}!!!",
  w_desc: "You are the {member.count} member here!\nInviter: {inviter.name}",
  g_title: "{user.name} has leave the server",
  g_desc: "Whyyyyyy u leave us?????",
  role_ids: [],
};

function normalizeEnabled(v, def = 0) {
  if (v === false || v === 0 || v === "0") return 0;
  if (v === true || v === 1 || v === "1") return 1;
  return def;
}

function normalizeRoles(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const r of list) {
    const id = String(typeof r === "object" ? r.role_id || r.id || "" : r).trim();
    if (!/^\d{17,20}$/.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.slice(0, 20);
}

/** Fields aligned with bot WelcomeGoodbyeModal / welcome table. */
function normalize(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let channel_id = String(o.channel_id || "").trim();
  if (channel_id && !/^\d{5,20}$/.test(channel_id)) channel_id = "";
  return {
    enabled: normalizeEnabled(o.enabled, DEFAULTS.enabled),
    channel_id,
    w_title: String(o.w_title != null ? o.w_title : DEFAULTS.w_title).slice(0, 256),
    w_desc: String(o.w_desc != null ? o.w_desc : DEFAULTS.w_desc).slice(0, 2000),
    g_title: String(o.g_title != null ? o.g_title : DEFAULTS.g_title).slice(0, 256),
    g_desc: String(o.g_desc != null ? o.g_desc : DEFAULTS.g_desc).slice(0, 2000),
    role_ids: normalizeRoles(o.role_ids || o.welcome_roles || []),
  };
}

function rowToObj(columns, row) {
  const o = {};
  (columns || []).forEach((c, i) => {
    o[c] = row[i];
  });
  return o;
}

async function readWelcomeFromTurso(env, guildId) {
  await ensureWelcomeSchema(env);
  const up = await tursoExecute(
    env,
    `SELECT channel_id, w_title, w_desc, g_title, g_desc, updated_at
     FROM welcome WHERE guild_id = ?`,
    [guildId]
  );
  let data = normalize(DEFAULTS);
  let updated_at = 0;
  if (up.rows && up.rows[0]) {
    const row = rowToObj(up.columns, up.rows[0]);
    data = normalize(row);
    updated_at = Number(row.updated_at) || 0;
  }
  data.enabled = await readFeatureToggle(env, guildId, "welcome");
  const rr = await tursoExecute(
    env,
    "SELECT role_id FROM welcome_roles WHERE guild_id = ?",
    [guildId]
  );
  data.role_ids = normalizeRoles(
    (rr.rows || []).map((row) => {
      const o = rowToObj(rr.columns, row);
      return o.role_id;
    })
  );
  return { ...data, updated_at };
}

async function writeWelcomeToTurso(env, guildId, data, source) {
  await ensureWelcomeSchema(env);
  const n = normalize(data);
  const now = Date.now();
  const stmts = [
    {
      sql: `INSERT INTO welcome (guild_id, channel_id, w_title, w_desc, g_title, g_desc, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(guild_id) DO UPDATE SET
              channel_id = excluded.channel_id,
              w_title = excluded.w_title,
              w_desc = excluded.w_desc,
              g_title = excluded.g_title,
              g_desc = excluded.g_desc,
              updated_at = excluded.updated_at`,
      args: [
        guildId,
        n.channel_id,
        n.w_title,
        n.w_desc,
        n.g_title,
        n.g_desc,
        now,
      ],
    },
    {
      sql: "DELETE FROM welcome_roles WHERE guild_id = ?",
      args: [guildId],
    },
  ];
  for (const roleId of n.role_ids) {
    stmts.push({
      sql: "INSERT INTO welcome_roles (guild_id, role_id) VALUES (?, ?)",
      args: [guildId, roleId],
    });
  }
  const touchNow = Date.now();
  stmts.push(
    featureToggleStatement(guildId, "welcome", n.enabled),
    syncMetaStatement("welcome", guildId, source, touchNow),
    syncMetaStatement("welcome_roles", guildId, source, touchNow)
  );
  await tursoBatch(env, stmts);
  return { ...n, updated_at: now };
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
      ...normalize(DEFAULTS),
      warning: "turso_not_configured",
      source: "empty",
    });
  }

  try {
    const data = await readWelcomeFromTurso(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      ...data,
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

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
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

  // Cross-guild guard: welcome channel + auto-roles must belong to
  // this guild (fail-closed; see _lib/guild-membership.js).
  const normalized = normalize(body);
  const membershipError = await validateGuildChannelRoleIds(
    env,
    guildId,
    session.access_token,
    {
      channelIds: normalized.channel_id ? [normalized.channel_id] : [],
      roleIds: normalized.role_ids,
    }
  );
  if (membershipError) {
    return json(
      { error: membershipError.error, message: membershipError.message },
      membershipError.status
    );
  }

  try {
    const saved = await writeWelcomeToTurso(
      env,
      guildId,
      body,
      "dashboard"
    );
    return json({
      ok: true,
      guild_id: guildId,
      ...saved,
      source: "turso",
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
