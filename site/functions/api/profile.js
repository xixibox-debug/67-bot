import { getCookie, openSession } from "../_lib/session.js";
import {
  tursoConfigured,
  tursoExecute,
  ensureGuildBotProfileSchema,
  touchSyncMeta,
} from "../_lib/turso.js";

const DISCORD_CDN = [
  "cdn.discordapp.com",
  "media.discordapp.net",
  "cdn.discord.com",
];

export const PROFILE_FONTS = [
  { id: 11, label: "GG Sans (default)" },
  { id: 1, label: "Bangers" },
  { id: 2, label: "Bio Rhyme" },
  { id: 3, label: "Cherry Bomb" },
  { id: 4, label: "Chicle" },
  { id: 5, label: "Compagnon" },
  { id: 6, label: "Museo Moderno" },
  { id: 7, label: "Neo-Castel" },
  { id: 8, label: "Pixelify" },
  { id: 9, label: "Ribes" },
  { id: 10, label: "Sinistre" },
  { id: 12, label: "Zilla Slab" },
];

export const PROFILE_EFFECTS = [
  { id: 1, label: "Solid" },
  { id: 2, label: "Gradient" },
  { id: 3, label: "Neon" },
  { id: 4, label: "Toon" },
  { id: 5, label: "Pop" },
  { id: 6, label: "Glow" },
];

function isDiscordCdnUrl(url) {
  if (!url) return true;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    return DISCORD_CDN.some(
      (h) => u.hostname === h || u.hostname.endsWith("." + h)
    );
  } catch {
    return false;
  }
}

function rowToObj(columns, row) {
  if (!Array.isArray(row)) return row || {};
  const o = {};
  (columns || []).forEach((c, i) => {
    o[c] = row[i];
  });
  return o;
}

function parseColors(raw) {
  if (!raw) return [];
  try {
    const v = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(v)) return [];
    return v.map((n) => Number(n) & 0xffffff).filter((n) => Number.isFinite(n));
  } catch {
    return [];
  }
}

function normalizeStyle(fontId, effectId, colors) {
  let fid = Number(fontId);
  if (!Number.isFinite(fid)) fid = 11;
  let eid = Number(effectId);
  if (!Number.isFinite(eid)) eid = 1;
  let cols = Array.isArray(colors) ? colors.map((n) => Number(n) & 0xffffff) : [];
  if (eid === 2) {
    while (cols.length < 2) cols.push(0xffffff);
    cols = cols.slice(0, 2);
  } else if (!cols.length) {
    cols = [0xffffff];
  } else {
    cols = cols.slice(0, 1);
  }
  return { font_id: fid, effect_id: eid, colors: cols };
}

async function isProfilePaid(env, guildId) {
  if (!guildId) return false;
  let sawDefiniteNo = false;
  if (tursoConfigured(env)) {
    try {
      await ensureGuildBotProfileSchema(env);
      for (const feat of ["67profile", "profile", "customise_profile", "customize_profile"]) {
        const r = await tursoExecute(
          env,
          "SELECT 1 FROM paid_features WHERE guild_id = ? AND feature = ? LIMIT 1",
          [String(guildId), feat]
        );
        if (r.rows && r.rows.length) return true;
      }
      sawDefiniteNo = true;
    } catch (_) {}
  }
  if (env.STATUS_KV) {
    try {
      const raw = await env.STATUS_KV.get("paid_features:" + guildId);
      if (raw) {
        const o = JSON.parse(raw);
        if (o && typeof o === "object") {
          if (
            o["67profile"] === true ||
            o.profile === true ||
            o.customise_profile === true ||
            o.customize_profile === true
          ) {
            return true;
          }
          if (
            o["67profile"] === false ||
            o.profile === false ||
            o.customise_profile === false ||
            o.customize_profile === false
          ) {
            return false;
          }
          if (Array.isArray(o.features)) {
            const hit = o.features.some((f) =>
              ["67profile", "profile", "customise_profile", "customize_profile"].includes(
                String(f)
              )
            );
            if (hit) return true;
          }
        }
      }
      if (!raw && !sawDefiniteNo) return true;
      if (!raw && sawDefiniteNo) return false;
    } catch (_) {}
  }
  if (sawDefiniteNo) return false;
  return true;
}

async function loadTursoProfile(env, guildId) {
  await ensureGuildBotProfileSchema(env);
  const rr = await tursoExecute(
    env,
    `SELECT nick, bio, font_id, effect_id, colors_json, enabled, updated_at, updated_by,
            COALESCE(ai_persona, '') AS ai_persona
     FROM guild_bot_profile WHERE guild_id = ?`,
    [String(guildId)]
  );
  if (!rr.rows || !rr.rows[0]) return null;
  const o = rowToObj(rr.columns, rr.rows[0]);
  const style = normalizeStyle(o.font_id, o.effect_id, parseColors(o.colors_json));
  return {
    nick: o.nick != null ? String(o.nick) : "",
    bio: o.bio != null ? String(o.bio) : "",
    ...style,
    colors_json: JSON.stringify(style.colors),
    enabled: o.enabled === false || o.enabled === 0 || o.enabled === "0" ? 0 : 1,
    updated_at: o.updated_at != null ? String(o.updated_at) : null,
    updated_by: o.updated_by != null ? String(o.updated_by) : null,
    ai_persona: o.ai_persona != null ? String(o.ai_persona).slice(0, 500) : "",
  };
}

async function saveTursoProfile(env, guildId, data, sessionId) {
  await ensureGuildBotProfileSchema(env);
  const style = normalizeStyle(data.font_id, data.effect_id, data.colors);
  const nowIso = new Date().toISOString();
  await tursoExecute(
    env,
    `INSERT INTO guild_bot_profile (
       guild_id, nick, bio, font_id, effect_id, colors_json,
       enabled, updated_at, updated_by, ai_persona
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(guild_id) DO UPDATE SET
       nick = excluded.nick,
       bio = excluded.bio,
       font_id = excluded.font_id,
       effect_id = excluded.effect_id,
       colors_json = excluded.colors_json,
       enabled = excluded.enabled,
       updated_at = excluded.updated_at,
       updated_by = excluded.updated_by,
       ai_persona = excluded.ai_persona`,
    [
      String(guildId),
      data.nick || "",
      data.bio || "",
      style.font_id,
      style.effect_id,
      JSON.stringify(style.colors),
      data.enabled ? 1 : 0,
      nowIso,
      String(sessionId || "dashboard"),
      String(data.ai_persona || "").slice(0, 500),
    ]
  );
  try {
    await touchSyncMeta(env, "guild_bot_profile", guildId, "dashboard");
  } catch (_) {}
  return { ...data, ...style, updated_at: nowIso };
}

function avatarUrl(userId, hash, guildId) {
  if (!hash) return "";
  const ext = String(hash).startsWith("a_") ? "gif" : "png";
  if (guildId) {
    return `https://cdn.discordapp.com/guilds/${guildId}/users/${userId}/avatars/${hash}.${ext}?size=256`;
  }
  return `https://cdn.discordapp.com/avatars/${userId}/${hash}.${ext}?size=256`;
}

function bannerUrl(userId, hash) {
  if (!hash) return "";
  const ext = String(hash).startsWith("a_") ? "gif" : "png";
  return `https://cdn.discordapp.com/banners/${userId}/${hash}.${ext}?size=600`;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  try {
    const url = new URL(request.url);
    const guildId = url.searchParams.get("guild_id") || "";

    const raw = getCookie(request, "session");
    const session = await openSession(env.SESSION_SECRET || "", raw);
    if (!session || !session.id) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!guildId) {
      return new Response(JSON.stringify({ error: "missing_guild_id" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const paid = await isProfilePaid(env, guildId);

    let nick = "";
    let bio = "";
    let enabled = 0;
    let font_id = 11;
    let effect_id = 1;
    let colors = [];
    let ai_persona = "";
    let avatar_url = "";
    let banner_url = "";

    if (tursoConfigured(env)) {
      try {
        const stored = await loadTursoProfile(env, guildId);
        if (stored) {
          nick = stored.nick || "";
          bio = stored.bio || "";
          enabled = stored.enabled ? 1 : 0;
          font_id = stored.font_id ?? 11;
          effect_id = stored.effect_id ?? 1;
          colors = stored.colors || [];
          ai_persona = stored.ai_persona != null ? String(stored.ai_persona).slice(0, 500) : "";
        }
      } catch (_) {}
    }

    return new Response(
      JSON.stringify({
        paid,
        nick,
        bio,
        enabled,
        font_id,
        effect_id,
        colors,
        ai_persona: ai_persona || "",
        avatar_url,
        banner_url,
      }),
      { headers: { "Content-Type": "application/json" } }
    );
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e.message || e) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  try {
    const raw = getCookie(request, "session");
    const session = await openSession(env.SESSION_SECRET || "", raw);
    if (!session || !session.id) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const body = await request.json().catch(() => ({}));
    const guildId = String(body.guild_id || "").trim();
    if (!guildId) {
      return new Response(JSON.stringify({ error: "missing_guild_id" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const paid = await isProfilePaid(env, guildId);
    if (!paid) {
      return new Response(JSON.stringify({ error: "not_paid", paid: false }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }

    let prev = null;
    if (tursoConfigured(env)) {
      try {
        prev = await loadTursoProfile(env, guildId);
      } catch (_) {}
    }

    const ai_persona =
      body.ai_persona != null
        ? String(body.ai_persona).slice(0, 500)
        : prev?.ai_persona != null
          ? String(prev.ai_persona).slice(0, 500)
          : "";

    const payload = {
      nick: body.nick != null ? String(body.nick).slice(0, 32) : prev?.nick || "",
      bio: body.bio != null ? String(body.bio).slice(0, 190) : prev?.bio || "",
      font_id: body.font_id != null ? body.font_id : prev?.font_id ?? 11,
      effect_id: body.effect_id != null ? body.effect_id : prev?.effect_id ?? 1,
      colors: Array.isArray(body.colors) ? body.colors : prev?.colors || [0xffffff],
      enabled: body.enabled != null ? (body.enabled ? 1 : 0) : prev?.enabled ? 1 : 0,
      ai_persona,
    };

    let saved = payload;
    if (tursoConfigured(env)) {
      saved = await saveTursoProfile(env, guildId, payload, session.id);
    }

    return new Response(
      JSON.stringify({
        ok: true,
        paid: true,
        ...saved,
        ai_persona: saved.ai_persona != null ? String(saved.ai_persona).slice(0, 500) : ai_persona,
      }),
      { headers: { "Content-Type": "application/json" } }
    );
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e.message || e) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
}
