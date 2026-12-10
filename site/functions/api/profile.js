import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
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

/** Display-name fonts for nickname editor (ids align with bot DISPLAY_NAME_FONTS). */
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

function isHttpUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function sanitizeBio(s) {
  let t = String(s || "");
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  t = t.replace(/(^|\n)\s{0,3}#{1,6}\s+/g, "$1");
  t = t.replace(/#/g, "");
  return t.trim().slice(0, 190);
}

function avatarUrl(userId, hash, guildId) {
  if (!hash) return null;
  const ext = hash.startsWith("a_") ? "gif" : "png";
  if (guildId) {
    return `https://cdn.discordapp.com/guilds/${guildId}/users/${userId}/avatars/${hash}.${ext}?size=256`;
  }
  return `https://cdn.discordapp.com/avatars/${userId}/${hash}.${ext}?size=256`;
}

function bannerUrl(userId, hash) {
  if (!hash) return null;
  const ext = hash.startsWith("a_") ? "gif" : "png";
  return `https://cdn.discordapp.com/banners/${userId}/${hash}.${ext}?size=600`;
}

function rowToObj(columns, row) {
  const o = {};
  if (!row) return o;
  if (!Array.isArray(row) && typeof row === "object") return { ...row };
  (columns || []).forEach((c, i) => {
    o[c] = row[i];
  });
  return o;
}

function parseColors(raw) {
  try {
    const a = typeof raw === "string" ? JSON.parse(raw || "[]") : raw;
    if (!Array.isArray(a)) return [];
    return a.map((n) => Number(n) & 0xffffff).filter((n) => !Number.isNaN(n));
  } catch {
    return [];
  }
}

function normalizeStyle(fontId, effectId, colors) {
  let fid = parseInt(fontId, 10);
  if (!Number.isFinite(fid)) fid = 11;
  let eid = parseInt(effectId, 10);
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

/**
 * Paid gate for 67profile.
 * Order: Turso paid_features → KV → soft allow if unknown
 */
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
            COALESCE(ai_persona, '') AS ai_persona,
            COALESCE(level_bg_url, '') AS level_bg_url,
            COALESCE(level_watermark, 1) AS level_watermark,
            COALESCE(level_accent, '') AS level_accent,
            COALESCE(level_board_bg_url, '') AS level_board_bg_url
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
    ai_persona: o.ai_persona != null ? String(o.ai_persona) : "",
    level_bg_url: o.level_bg_url != null ? String(o.level_bg_url) : "",
    level_watermark: o.level_watermark === 0 || o.level_watermark === "0" || o.level_watermark === false ? 0 : 1,
    level_accent: o.level_accent != null ? String(o.level_accent) : "",
    level_board_bg_url: o.level_board_bg_url != null ? String(o.level_board_bg_url) : "",
    updated_at: o.updated_at != null ? String(o.updated_at) : null,
    updated_by: o.updated_by != null ? String(o.updated_by) : null,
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
       enabled, updated_at, updated_by,
       ai_persona, level_bg_url, level_watermark, level_accent, level_board_bg_url
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(guild_id) DO UPDATE SET
       nick = excluded.nick,
       bio = excluded.bio,
       font_id = excluded.font_id,
       effect_id = excluded.effect_id,
       colors_json = excluded.colors_json,
       enabled = excluded.enabled,
       updated_at = excluded.updated_at,
       updated_by = excluded.updated_by,
       ai_persona = excluded.ai_persona,
       level_bg_url = excluded.level_bg_url,
       level_watermark = excluded.level_watermark,
       level_accent = excluded.level_accent,
       level_board_bg_url = excluded.level_board_bg_url`,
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
      data.ai_persona != null ? String(data.ai_persona).slice(0, 500) : "",
      data.level_bg_url != null ? String(data.level_bg_url).slice(0, 500) : "",
      data.level_watermark === 0 || data.level_watermark === false ? 0 : 1,
      data.level_accent != null ? String(data.level_accent).slice(0, 7) : "",
      data.level_board_bg_url != null ? String(data.level_board_bg_url).slice(0, 500) : "",
    ]
  );
  try {
    await touchSyncMeta(env, "guild_bot_profile", guildId, "dashboard");
  } catch (_) {}
  return { ...data, ...style, updated_at: nowIso };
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
        headers: { "content-type": "application/json" },
      });
    }

    if (guildId && !(await userCanManageGuild(session.access_token, guildId))) {
      return new Response(JSON.stringify({ error: "forbidden" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }

    const emptyPayload = {
      ok: true,
      guild_id: guildId || null,
      paid: false,
      enabled: 0,
      name: "",
      bio: "",
      avatar_url: "",
      banner_url: "",
      font_id: 11,
      effect_id: 1,
      colors: [],
      ai_persona: "",
      level_bg_url: "",
      level_watermark: 1,
      level_accent: "",
      level_board_bg_url: "",
      board_bg_url: "",
      fonts: PROFILE_FONTS,
      effects: PROFILE_EFFECTS,
      defaults: {
        name: "67",
        bio: "",
        avatar_url: "",
        banner_url: "",
        font_id: 11,
        effect_id: 1,
        colors: [],
      },
    };

    const botToken = env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "";
    if (!botToken) {
      return new Response(JSON.stringify({ ...emptyPayload, error: "no_bot_token" }), {
        headers: { "content-type": "application/json" },
      });
    }

    const meRes = await fetch("https://discord.com/api/v10/users/@me", {
      headers: { Authorization: `Bot ${botToken}` },
    });
    if (!meRes.ok) {
      return new Response(
        JSON.stringify({ ...emptyPayload, error: "bot_user_failed" }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    const botUser = await meRes.json();
    const botId = botUser.id;
    const botUsername = botUser.username || "67";
    const botDiscriminator =
      botUser.discriminator != null ? String(botUser.discriminator) : "0";

    let globalName = botUser.global_name || botUser.username || "67";
    let globalAvatar = avatarUrl(botId, botUser.avatar, null) || "";
    let globalBanner = bannerUrl(botId, botUser.banner) || "";
    let globalBio = "";

    try {
      const appRes = await fetch("https://discord.com/api/v10/oauth2/applications/@me", {
        headers: { Authorization: `Bot ${botToken}` },
      });
      if (appRes.ok) {
        const app = await appRes.json();
        if (app.description) globalBio = String(app.description).slice(0, 190);
      }
    } catch (_) {}

    let name = globalName;
    let avatar_url = globalAvatar;
    let banner_url = globalBanner;
    // 有 guild 時不要用全域 App 說明當 bio
    let bio = "";
    let enabled = 0;
    let font_id = 11;
    let effect_id = 1;
    let colors = [];
    let ai_persona = "";
    let level_bg_url = "";
    let level_watermark = 1;
    let level_accent = "";
    let level_board_bg_url = "";
    let source = "discord";
    let hasGuildNick = false;

    if (guildId) {
      try {
        const memRes = await fetch(
          `https://discord.com/api/v10/guilds/${guildId}/members/${botId}`,
          { headers: { Authorization: `Bot ${botToken}` } }
        );
        if (memRes.ok) {
          const mem = await memRes.json();
          if (mem.nick) {
            name = mem.nick;
            hasGuildNick = true;
          }
          if (mem.avatar) {
            avatar_url = avatarUrl(botId, mem.avatar, guildId) || avatar_url;
          }
          if (mem.banner) {
            banner_url =
              `https://cdn.discordapp.com/guilds/${guildId}/users/${botId}/banners/${mem.banner}.${
                mem.banner.startsWith("a_") ? "gif" : "png"
              }?size=600` || banner_url;
          }
        }
      } catch (_) {}

      if (tursoConfigured(env)) {
        try {
          const stored = await loadTursoProfile(env, guildId);
          if (stored) {
            source = "turso";
            if (stored.nick != null && String(stored.nick).trim() !== "") {
              name = stored.nick;
              hasGuildNick = true;
            }
            if (stored.bio != null) bio = String(stored.bio).slice(0, 190);
            enabled = stored.enabled ? 1 : 0;
            font_id = stored.font_id;
            effect_id = stored.effect_id;
            colors = stored.colors || [];
            ai_persona = stored.ai_persona || "";
            level_bg_url = stored.level_bg_url || "";
            level_watermark = stored.level_watermark === 0 ? 0 : 1;
            level_accent = stored.level_accent || "";
            level_board_bg_url = stored.level_board_bg_url || "";
          }
        } catch (_) {
          source = "turso_error";
        }
      }
    } else {
      bio = globalBio;
    }

    let paid = false;
    try {
      paid = guildId ? await isProfilePaid(env, guildId) : false;
    } catch (_) {
      paid = true;
    }

    // Soft-on:已付費 + 已有自訂 nick/bio → 官網當開著
    if (paid && !enabled && guildId) {
      const nickCustom = hasGuildNick && name && name !== globalName;
      const bioCustom = !!(bio && bio.trim() && bio !== globalBio);
      if (nickCustom || bioCustom) {
        enabled = 1;
        source = (source || "discord") + "_soft_on";
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        guild_id: guildId || null,
        paid,
        enabled,
        source,
        bot_username: botUsername,
        bot_discriminator: botDiscriminator,
        name: name || "",
        bio: bio || "",
        avatar_url: avatar_url || "",
        banner_url: banner_url || "",
        font_id,
        effect_id,
        colors,
        ai_persona,
        level_bg_url,
        level_watermark,
        level_accent,
        level_board_bg_url,
        board_bg_url: level_board_bg_url,
        fonts: PROFILE_FONTS,
        effects: PROFILE_EFFECTS,
        defaults: {
          name: globalName || "67",
          bio: globalBio || "",
          avatar_url: globalAvatar || "",
          banner_url: globalBanner || "",
          username: botUsername,
          discriminator: botDiscriminator,
          font_id: 11,
          effect_id: 1,
          colors: [],
        },
      }),
      { headers: { "content-type": "application/json" } }
    );
  } catch (e) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: "profile_get_failed",
        message: String(e && e.message ? e.message : e),
        fonts: PROFILE_FONTS,
        effects: PROFILE_EFFECTS,
        enabled: 0,
        paid: false,
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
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
        headers: { "content-type": "application/json" },
      });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return new Response(JSON.stringify({ error: "bad_json" }), { status: 400 });
    }

    const guildId = String(body.guild_id || "");
    if (!guildId) {
      return new Response(JSON.stringify({ error: "missing_guild_id" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }

    if (!(await userCanManageGuild(session.access_token, guildId))) {
      return new Response(JSON.stringify({ error: "forbidden" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      });
    }

    if (!(await isProfilePaid(env, guildId))) {
      return new Response(
        JSON.stringify({
          error: "not_paid",
          message: "This server is not on the pay list for Customize profile.",
        }),
        { status: 403, headers: { "content-type": "application/json" } }
      );
    }

    if (!tursoConfigured(env)) {
      return new Response(
        JSON.stringify({
          error: "turso_not_configured",
          message: "Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN on Pages",
        }),
        { status: 500, headers: { "content-type": "application/json" } }
      );
    }

    let prev = null;
    try {
      prev = await loadTursoProfile(env, guildId);
    } catch (_) {}

    const name =
      body.name != null ? String(body.name).trim().slice(0, 32) : prev?.nick ?? "";
    const bio = body.bio != null ? sanitizeBio(body.bio) : prev?.bio ?? "";
    const enabled =
      body.enabled === 0 || body.enabled === false
        ? 0
        : body.enabled === 1 || body.enabled === true
          ? 1
          : prev?.enabled
            ? 1
            : 0;

    const styleIn = normalizeStyle(
      body.font_id != null ? body.font_id : prev?.font_id,
      body.effect_id != null ? body.effect_id : prev?.effect_id,
      body.colors != null ? body.colors : prev?.colors
    );

    const avatar_url = body.avatar_url != null ? String(body.avatar_url).trim() : null;
    const banner_url = body.banner_url != null ? String(body.banner_url).trim() : null;

    if (avatar_url && !avatar_url.startsWith("data:") && !isDiscordCdnUrl(avatar_url)) {
      return new Response(
        JSON.stringify({
          error: "avatar_must_be_discord_cdn",
          message: "Avatar URL must be a Discord CDN link.",
        }),
        { status: 400, headers: { "content-type": "application/json" } }
      );
    }
    if (banner_url && !banner_url.startsWith("data:") && !isDiscordCdnUrl(banner_url)) {
      return new Response(
        JSON.stringify({
          error: "banner_must_be_discord_cdn",
          message: "Banner URL must be a Discord CDN link.",
        }),
        { status: 400, headers: { "content-type": "application/json" } }
      );
    }

    const ai_persona =
      body.ai_persona != null ? String(body.ai_persona).trim().slice(0, 500) : prev?.ai_persona ?? "";
    const level_bg_url =
      body.level_bg_url != null ? String(body.level_bg_url).trim().slice(0, 500) : prev?.level_bg_url ?? "";
    if (level_bg_url && !level_bg_url.startsWith("data:") && !isHttpUrl(level_bg_url)) {
      return new Response(
        JSON.stringify({
          error: "level_bg_must_be_url",
          message: "Level card background must be an image URL.",
        }),
        { status: 400, headers: { "content-type": "application/json" } }
      );
    }
    const level_board_bg_url =
      body.level_board_bg_url != null
        ? String(body.level_board_bg_url).trim().slice(0, 500)
        : body.board_bg_url != null
          ? String(body.board_bg_url).trim().slice(0, 500)
          : prev?.level_board_bg_url ?? "";
    if (level_board_bg_url && !level_board_bg_url.startsWith("data:") && !isHttpUrl(level_board_bg_url)) {
      return new Response(
        JSON.stringify({
          error: "board_bg_must_be_url",
          message: "Leaderboard background must be an image URL.",
        }),
        { status: 400, headers: { "content-type": "application/json" } }
      );
    }
    const level_watermark =
      body.level_watermark === 0 || body.level_watermark === false
        ? 0
        : body.level_watermark === 1 || body.level_watermark === true
          ? 1
          : prev?.level_watermark === 0
            ? 0
            : 1;

    const level_accent =
      body.level_accent != null ? String(body.level_accent).trim().slice(0, 7) : prev?.level_accent ?? "";
    if (level_accent && !/^#?[0-9a-fA-F]{6}$/.test(level_accent)) {
      return new Response(
        JSON.stringify({
          error: "level_accent_invalid",
          message: "Level card accent must be a hex color like #ff9f9f.",
        }),
        { status: 400, headers: { "content-type": "application/json" } }
      );
    }

    const saved = await saveTursoProfile(
      env,
      guildId,
      {
        nick: name,
        bio,
        enabled,
        font_id: styleIn.font_id,
        effect_id: styleIn.effect_id,
        colors: styleIn.colors,
        ai_persona,
        level_bg_url,
        level_board_bg_url,
        level_watermark,
        level_accent,
      },
      session.id
    );

    const botToken = env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "";
    let nickApplied = false;
    let styleApplied = false;
    if (enabled && botToken) {
      const patchBody = {
        nick: name || null,
        display_name_font_id: styleIn.font_id,
        display_name_effect_id: styleIn.effect_id,
        display_name_colors: styleIn.colors,
      };
      try {
        const patch = await fetch(
          `https://discord.com/api/v10/guilds/${guildId}/members/@me`,
          {
            method: "PATCH",
            headers: {
              Authorization: `Bot ${botToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(patchBody),
          }
        );
        if (patch.ok) {
          nickApplied = true;
          styleApplied = true;
        }
      } catch (_) {}
    }

    return new Response(
      JSON.stringify({
        ok: true,
        source: "turso",
        applied: { nick: nickApplied, style: styleApplied },
        guild_id: guildId,
        enabled: saved.enabled ? 1 : 0,
        name: saved.nick || name,
        bio: saved.bio || bio,
        font_id: styleIn.font_id,
        effect_id: styleIn.effect_id,
        colors: styleIn.colors,
        fonts: PROFILE_FONTS,
        effects: PROFILE_EFFECTS,
      }),
      { headers: { "content-type": "application/json" } }
    );
  } catch (e) {
    return new Response(
      JSON.stringify({
        ok: false,
        error: "profile_post_failed",
        message: String(e && e.message ? e.message : e),
      }),
      { status: 500, headers: { "content-type": "application/json" } }
    );
  }
}
