import { getCookie, openSession } from "../_lib/session.js";
import { checkCanManageGuild } from "../_lib/guild-auth.js";
import { validateGuildChannelRoleIds } from "../_lib/guild-membership.js";
import {
  tursoConfigured,
  ensureSchema,
  tursoBatch,
  tursoExecute,
  readFeatureToggle,
  syncMetaStatement,
} from "../_lib/turso.js";

const ACCESS_MODES = new Set(["everyone", "roles", "moderators"]);
const CHANNEL_MODES = new Set(["all", "blacklist", "whitelist"]);
const MAX_IDS = 50;
// OSLF 2027-01-02：Fake 預設關閉，只有小於 2000 人的伺服器才能開
const FAKE_MEMBER_LIMIT = 2000;
const FAKE_GATE_MESSAGE =
  "Fake is only available in servers with fewer than 2,000 members.";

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
      message:
        "Could not verify your server permission with Discord (rate limit or outage) — retry in a moment",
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

async function ensureFakeSchema(env) {
  return ensureSchema(env, "fake", [
    {
      sql:
        "CREATE TABLE IF NOT EXISTS fake_settings (" +
        "guild_id TEXT PRIMARY KEY, " +
        "access_mode TEXT DEFAULT 'everyone', " +
        "allowed_roles TEXT DEFAULT '[]', " +
        "channel_mode TEXT DEFAULT 'blacklist', " +
        "channels TEXT DEFAULT '[]', " +
        "cooldown TEXT DEFAULT '10s', " +
        "protected_roles TEXT DEFAULT '[]', " +
        "log_channel_id TEXT DEFAULT '')",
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
  ]);
}

function parseIdList(raw) {
  let arr = raw;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      arr = [];
    }
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const v of arr) {
    const id = String(v == null ? "" : v).trim();
    if (!/^\d{5,20}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_IDS) break;
  }
  return out;
}

function normalizeCooldown(raw) {
  const s = String(raw == null ? "10s" : raw).trim().toLowerCase().slice(0, 20);
  if (!s || s === "0" || s === "none" || s === "off") return "0";
  const m = s.match(/^(\d+)([smhd])$/);
  if (!m) return null;
  const amount = parseInt(m[1], 10);
  if (!Number.isFinite(amount) || amount < 0) return null;
  if (amount === 0) return "0";
  const mult = m[2] === "s" ? 1 : m[2] === "m" ? 60 : m[2] === "h" ? 3600 : 86400;
  if (amount * mult > 86400) return null;
  return amount + m[2];
}

function normalize(raw, { strict = false } = {}) {
  const o = raw && typeof raw === "object" ? raw : {};
  let enabled = 0;
  if (o.enabled === false || o.enabled === 0 || o.enabled === "0") enabled = 0;
  else if (o.enabled === true || o.enabled === 1 || o.enabled === "1") enabled = 1;

  const accessRaw = String(o.access || o.access_mode || "everyone").trim().toLowerCase();
  const access = ACCESS_MODES.has(accessRaw) ? accessRaw : "everyone";

  const chModeRaw = String(o.channel_mode || "blacklist").trim().toLowerCase();
  const channel_mode = CHANNEL_MODES.has(chModeRaw) ? chModeRaw : "blacklist";

  const allowed_roles = parseIdList(o.allowed_roles);
  const channels = parseIdList(o.channels);
  const protected_roles = parseIdList(o.protected_roles);

  let log_channel_id = String(o.log_channel_id || "").trim();
  if (log_channel_id && !/^\d{5,20}$/.test(log_channel_id)) log_channel_id = "";

  const cd = normalizeCooldown(o.cooldown);
  if (cd === null && strict) {
    return { error: "Invalid cooldown format (use e.g. 10s, 1m, 1h, or 0/none; max 24h)." };
  }
  const cooldown = cd === null ? "10s" : cd;

  return {
    enabled,
    access,
    allowed_roles,
    channel_mode,
    channels,
    cooldown,
    protected_roles,
    log_channel_id,
  };
}

function rowObj(columns, row) {
  const o = {};
  (columns || []).forEach((c, i) => {
    o[c] = Array.isArray(row) ? row[i] : row[c];
  });
  return o;
}

async function fetchMemberCount(env, guildId, session) {
  // bot token 優先、使用者 token 備援；拿不到回 null（開啟時 fail-closed）
  const botToken = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  const headers = [];
  if (botToken) headers.push(`Bot ${botToken}`);
  if (session && session.access_token) headers.push(`Bearer ${session.access_token}`);
  for (const auth of headers) {
    try {
      const res = await fetch(
        `https://discord.com/api/v10/guilds/${encodeURIComponent(guildId)}?with_counts=true`,
        { headers: { Authorization: auth } }
      );
      if (!res.ok) continue;
      const data = await res.json().catch(() => null);
      const count = data && data.approximate_member_count;
      if (typeof count === "number" && Number.isFinite(count)) return count;
    } catch (_) {}
  }
  return null;
}

function gateFields(memberCount) {
  return {
    member_count: memberCount,
    member_limit: FAKE_MEMBER_LIMIT,
    fake_available: memberCount == null ? null : memberCount < FAKE_MEMBER_LIMIT,
  };
}

async function loadGuild(env, guildId) {
  await ensureFakeSchema(env);
  const enabled = await readFeatureToggle(env, guildId, "fake", 0);
  const r = await tursoExecute(
    env,
    "SELECT access_mode, allowed_roles, channel_mode, channels, cooldown, protected_roles, log_channel_id " +
      "FROM fake_settings WHERE guild_id = ?",
    [String(guildId)]
  );
  const row = (r.rows || [])[0];
  if (!row) return normalize({ enabled });
  const o = rowObj(r.columns, row);
  return normalize({
    enabled,
    access: o.access_mode,
    allowed_roles: o.allowed_roles,
    channel_mode: o.channel_mode,
    channels: o.channels,
    cooldown: o.cooldown,
    protected_roles: o.protected_roles,
    log_channel_id: o.log_channel_id || "",
  });
}

async function saveGuild(env, guildId, data) {
  await ensureFakeSchema(env);
  await tursoBatch(env, [
    {
      sql:
        "INSERT INTO feature_toggles (guild_id, feature, enabled) VALUES (?, 'fake', ?) " +
        "ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled",
      args: [String(guildId), data.enabled],
    },
    {
      sql:
        "INSERT INTO fake_settings " +
        "(guild_id, access_mode, allowed_roles, channel_mode, channels, cooldown, protected_roles, log_channel_id) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(guild_id) DO UPDATE SET " +
        "access_mode = excluded.access_mode, " +
        "allowed_roles = excluded.allowed_roles, " +
        "channel_mode = excluded.channel_mode, " +
        "channels = excluded.channels, " +
        "cooldown = excluded.cooldown, " +
        "protected_roles = excluded.protected_roles, " +
        "log_channel_id = excluded.log_channel_id",
      args: [
        String(guildId),
        data.access,
        JSON.stringify(data.allowed_roles),
        data.channel_mode,
        JSON.stringify(data.channels),
        data.cooldown,
        JSON.stringify(data.protected_roles),
        data.log_channel_id || "",
      ],
    },
    syncMetaStatement("fake", guildId, "dashboard"),
  ]);
  return data;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const guildId = (url.searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  const deny = await requireManage(session, guildId);
  if (deny) return deny;

  const memberCount = await fetchMemberCount(env, guildId, session);

  if (!tursoConfigured(env)) {
    return json({
      ok: true,
      guild_id: guildId,
      fake: normalize({}),
      warning: "no_turso",
      source: "empty",
      ...gateFields(memberCount),
    });
  }

  try {
    const fake = await loadGuild(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
      fake,
      source: "turso",
      ...gateFields(memberCount),
    });
  } catch (_) {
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
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("bad_json");
    }
  } catch {
    return json({ error: "bad_json" }, 400);
  }

  const guildId = String(body.guild_id || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  const deny = await requireManage(session, guildId);
  if (deny) return deny;

  if (!tursoConfigured(env)) {
    return json(
      { error: "no_turso", message: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing" },
      500
    );
  }

  const payload =
    body.fake && typeof body.fake === "object"
      ? body.fake
      : body;
  const normalized = normalize(payload, { strict: true });
  if (normalized.error) {
    return json({ error: "invalid_cooldown", message: normalized.error }, 400);
  }

  if (normalized.enabled === 1) {
    const memberCount = await fetchMemberCount(env, guildId, session);
    if (memberCount == null) {
      return json(
        {
          error: "member_count_unavailable",
          message: "Could not verify server member count — retry in a moment.",
        },
        502
      );
    }
    if (memberCount >= FAKE_MEMBER_LIMIT) {
      return json(
        { error: "fake_member_limit", message: FAKE_GATE_MESSAGE },
        403
      );
    }
  }

  const channelIds = [
    ...normalized.channels,
    ...(normalized.log_channel_id ? [normalized.log_channel_id] : []),
  ];
  const roleIds = [
    ...normalized.allowed_roles,
    ...normalized.protected_roles,
  ];
  const membershipError = await validateGuildChannelRoleIds(
    env,
    guildId,
    session.access_token,
    { channelIds, roleIds }
  );
  if (membershipError) {
    return json(
      { error: membershipError.error, message: membershipError.message },
      membershipError.status
    );
  }

  try {
    const fake = await saveGuild(env, guildId, normalized);
    return json({ ok: true, guild_id: guildId, fake });
  } catch (_) {
    return json({ error: "turso_write_failed" }, 500);
  }
}
