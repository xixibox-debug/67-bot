import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  tursoBatch,
  tursoExecute,
  ensureAiSettingsSchema,
  readFeatureToggle,
  touchSyncMeta,
} from "../_lib/turso.js";

/**
 * 67+AI dashboard ↔ bot (Turso, same tables the bot reads):
 * - enabled        → feature_toggles feature='ai67' (no row = ON, bot is_ai_enabled)
 * - only_selected  → ai_settings.only_selected
 * - channel_id     → ai_settings.channel_id
 * Save touches sync_meta scope='ai_settings'; the bot fastpulls
 * feature_toggles + ai_settings within a few seconds. GET reads Turso, so
 * changes made in Discord /settings show up here too.
 * (Previously this only wrote Cloudflare KV, which the bot never read.)
 */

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

function normalizeEnabled(v, def = 1) {
  if (v === false || v === 0 || v === "0") return 0;
  if (v === true || v === 1 || v === "1") return 1;
  return def;
}

/** Matches Discord /settings 67+AI (feature toggle + ai_settings). */
function normalize(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  let channel_id = String(o.channel_id || "").trim();
  if (channel_id && !/^\d{5,20}$/.test(channel_id)) channel_id = "";
  return {
    enabled: normalizeEnabled(o.enabled, 1),
    only_selected: normalizeEnabled(o.only_selected, 0),
    channel_id,
  };
}

function rowObj(columns, row) {
  const o = {};
  (columns || []).forEach((c, i) => {
    o[c] = Array.isArray(row) ? row[i] : row[c];
  });
  return o;
}

async function loadGuild(env, guildId) {
  await ensureAiSettingsSchema(env);
  const enabled = await readFeatureToggle(env, guildId, "ai67", 1);
  const r = await tursoExecute(
    env,
    "SELECT only_selected, channel_id FROM ai_settings WHERE guild_id = ?",
    [String(guildId)]
  );
  const row = (r.rows || [])[0];
  if (!row) return normalize({ enabled });
  const o = rowObj(r.columns, row);
  return normalize({
    enabled,
    only_selected: o.only_selected,
    channel_id: o.channel_id || "",
  });
}

async function saveGuild(env, guildId, data) {
  const n = normalize(data);
  await ensureAiSettingsSchema(env);
  await tursoBatch(env, [
    {
      sql:
        "INSERT INTO feature_toggles (guild_id, feature, enabled) VALUES (?, 'ai67', ?) " +
        "ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled",
      args: [String(guildId), n.enabled],
    },
    {
      sql:
        "INSERT INTO ai_settings (guild_id, enabled, only_selected, channel_id) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(guild_id) DO UPDATE SET enabled = excluded.enabled, " +
        "only_selected = excluded.only_selected, channel_id = excluded.channel_id",
      args: [String(guildId), n.enabled, n.only_selected, n.channel_id || null],
    },
  ]);
  await touchSyncMeta(env, "ai_settings", guildId, "dashboard");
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
      ...normalize({}),
      warning: "no_turso",
      source: "empty",
    });
  }

  try {
    const data = await loadGuild(env, guildId);
    return json({ ok: true, guild_id: guildId, ...data, source: "turso" });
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
    const saved = await saveGuild(env, guildId, {
      enabled: body.enabled,
      only_selected: body.only_selected,
      channel_id: body.channel_id,
    });
    return json({
      ok: true,
      guild_id: guildId,
      enabled: saved.enabled,
      only_selected: saved.only_selected,
      channel_id: saved.channel_id,
      source: "turso",
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "turso_write_failed", message: String(e) }, 500);
  }
}
