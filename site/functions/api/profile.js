import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  tursoBatch,
  tursoExecute,
  ensureSchema,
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

/**
 * Level-card / leaderboard background URLs are fetched server-side by
 * the bot (aiohttp GET in main.py), so an arbitrary http(s) URL here
 * is an SSRF primitive against whatever the bot host can reach
 * (cloud metadata, localhost panels, ...). Restrict them to the same
 * Discord CDN hosts as avatar/banner, https only, exact hostname
 * (no subdomains, no credentials, no non-default port). Empty =
 * no custom background. data: URLs are not accepted: the bot
 * fetches the value as a URL, so a data: value never worked.
 */
export function validateLevelBgUrl(value) {
  const v = String(value || "").trim();
  if (!v) return null;
  let u;
  try {
    u = new URL(v);
  } catch (_) {
    return "bg_must_be_discord_cdn";
  }
  if (
    u.protocol !== "https:" ||
    !DISCORD_CDN.includes(u.hostname) ||
    u.username ||
    u.password ||
    u.port
  ) {
    return "bg_must_be_discord_cdn";
  }
  return null;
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

export function normalizeStyle(fontId, effectId, colors) {
  let fid = parseInt(fontId, 10);
  // 白名單：與 bot DISPLAY_NAME_FONTS / DISPLAY_NAME_EFFECTS 一致，
  // 直打 API 寫任意 id 會讓 Discord PATCH 失敗，先夾回預設。
  if (!PROFILE_FONTS.some((f) => f.id === fid)) fid = 11;
  let eid = parseInt(effectId, 10);
  if (!PROFILE_EFFECTS.some((e) => e.id === eid)) eid = 1;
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
 * Paid gate for 67profile — 與 bot is_paid_guild 完全一致：
 * 只認 paid_features.feature = '67profile' 精確字串；
 * expires_at = 0/NULL 為永久，> 0 且已過期不算付費。
 * 查不到 / Turso 未設定 / 查詢失敗一律不放行（fail closed），
 * 不接受舊別名字串、不看 KV、未知不放行。
 */
export function profilePaidExpiresOk(expiresAt, nowSec = Math.floor(Date.now() / 1000)) {
  const exp = Number(expiresAt || 0);
  if (!Number.isFinite(exp) || exp === 0) return true;
  return exp > nowSec;
}

export async function isProfilePaid(env, guildId) {
  if (!guildId || !tursoConfigured(env)) return false;
  try {
    await ensureGuildBotProfileSchema(env);
    const r = await tursoExecute(
      env,
      "SELECT COALESCE(expires_at, 0) AS expires_at FROM paid_features " +
        "WHERE guild_id = ? AND feature = '67profile' LIMIT 1",
      [String(guildId)]
    );
    if (!r.rows || !r.rows.length) return false;
    const o = rowToObj(r.columns, r.rows[0]);
    return profilePaidExpiresOk(o.expires_at);
  } catch (_) {
    return false;
  }
}


/**
 * Customize Profile Server Coin 開通（OSLF 2026-12-22）：固定 30 / 30 天，
 * 扣款流程比照「關閉 67 Auto Reply」：官網寫 coin_payments(kind='profile67',
 * status='pending') + sync_meta(scope='coin_payments')，bot fastpull 扣款後
 * 回寫 status 並寫 paid_features(feature='67profile', expires_at=+30d)；
 * 到期 bot 自動續扣，餘額不足回到 locked。價格伺服器端固定，不信前端。
 */
export const PROFILE67_PRICE = 30;

async function ensureProfileCoinSchema(env) {
  return ensureSchema(env, "profile-coin", [
    {
      sql:
        "CREATE TABLE IF NOT EXISTS coin_payments (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, " +
        "kind TEXT DEFAULT 'autoreply67_off', amount INTEGER DEFAULT 0, " +
        "status TEXT DEFAULT 'pending', note TEXT DEFAULT '', " +
        "created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0)",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS coin_prices (" +
        "guild_id TEXT PRIMARY KEY, price INTEGER DEFAULT 0, " +
        "claimers INTEGER DEFAULT 0, balance INTEGER DEFAULT 0, " +
        "updated_at INTEGER DEFAULT 0)",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS sync_meta (" +
        "scope TEXT NOT NULL, guild_id TEXT NOT NULL, " +
        "updated_at INTEGER NOT NULL, source TEXT, " +
        "PRIMARY KEY (scope, guild_id))",
    },
  ], ["ALTER TABLE coin_prices ADD COLUMN balance INTEGER DEFAULT 0"]);
}

async function readProfileCoin(env, gid) {
  const out = { price: PROFILE67_PRICE, balance: 0, paid_until: 0, payment: null, payments: [] };
  if (!tursoConfigured(env)) return out;
  try {
    await ensureProfileCoinSchema(env);
    const [bal, paid, pays] = await Promise.all([
      tursoExecute(env, "SELECT balance FROM coin_prices WHERE guild_id = ?", [gid]),
      tursoExecute(
        env,
        "SELECT COALESCE(expires_at, 0) FROM paid_features WHERE guild_id = ? AND feature = '67profile' LIMIT 1",
        [gid]
      ),
      tursoExecute(
        env,
        "SELECT id, status, amount, note, updated_at FROM coin_payments " +
          "WHERE guild_id = ? AND kind = 'profile67' ORDER BY id DESC LIMIT 8",
        [gid]
      ),
    ]);
    const brow = (bal.rows || [])[0];
    if (brow) out.balance = Number(brow[0] ?? 0) || 0;
    const prow = (paid.rows || [])[0];
    if (prow) out.paid_until = Number(prow[0] ?? 0) || 0;
    const cols = pays.columns || [];
    const idx = (n) => cols.indexOf(n);
    out.payments = (pays.rows || []).map((row) => ({
      id: row[idx("id")],
      status: String(row[idx("status")] ?? "pending"),
      amount: Number(row[idx("amount")] ?? 0) || 0,
      note: String(row[idx("note")] ?? ""),
      updated_at: Number(row[idx("updated_at")] ?? 0) || 0,
    }));
    out.payment = out.payments[0] || null;
  } catch (_) {}
  return out;
}

const PROFILE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const PROFILE_IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** avatar/banner 值驗證：空字串（清除）、Discord CDN URL、或 data: 圖片（≤2MB、magic bytes 對得上）。 */
export function validateProfileImageValue(value) {
  const v = String(value || "").trim();
  if (!v) return null;
  if (v.startsWith("data:")) {
    const m = v.match(/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/);
    if (!m) return "image_data_url_invalid";
    const b64 = m[2].replace(/\s/g, "");
    if (Math.floor((b64.length * 3) / 4) > PROFILE_IMAGE_MAX_BYTES) {
      return "image_too_large";
    }
    let head = "";
    try {
      head = atob(b64.slice(0, 24));
    } catch (_) {
      return "image_data_url_invalid";
    }
    const bytes = [...head].map((c) => c.charCodeAt(0));
    const magicOk =
      (m[1] === "image/png" && bytes[0] === 0x89 && bytes[1] === 0x50) ||
      (m[1] === "image/jpeg" && bytes[0] === 0xff && bytes[1] === 0xd8) ||
      (m[1] === "image/gif" && head.startsWith("GIF8")) ||
      (m[1] === "image/webp" && head.startsWith("RIFF") && head.slice(8, 12) === "WEBP");
    return magicOk ? null : "image_header_mismatch";
  }
  return isDiscordCdnUrl(v) ? null : "image_must_be_discord_cdn";
}

function imageBaseUrl(url) {
  return String(url || "").split("?")[0].trim();
}

function bytesToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/** Discord CDN URL / data: URL → Discord PATCH 用的 data URI；失敗回 null。 */
async function profileImageDataUri(value) {
  const v = String(value || "").trim();
  if (!v) return null;
  if (v.startsWith("data:")) return v;
  if (!isDiscordCdnUrl(v)) return null;
  try {
    const res = await fetch(v);
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > PROFILE_IMAGE_MAX_BYTES) return null;
    let mime = (res.headers.get("content-type") || "").split(";")[0].trim();
    if (!PROFILE_IMAGE_MIMES.includes(mime)) {
      const ext = (new URL(v).pathname.split(".").pop() || "").toLowerCase();
      mime = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }[ext] || "";
    }
    if (!mime) return null;
    return `data:${mime};base64,${bytesToBase64(buf)}`;
  } catch (_) {
    return null;
  }
}

/** bot 全域 + guild 內 avatar/banner 現值（判斷是否真的有改、Restore 是否等於全域）。 */
async function loadBotGuildImages(env, guildId) {
  const botToken = env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "";
  if (!botToken) return null;
  const headers = { Authorization: `Bot ${botToken}` };
  try {
    const meRes = await fetch("https://discord.com/api/v10/users/@me", { headers });
    if (!meRes.ok) return null;
    const botUser = await meRes.json();
    const out = {
      botId: botUser.id,
      globalAvatar: avatarUrl(botUser.id, botUser.avatar, null) || "",
      globalBanner: bannerUrl(botUser.id, botUser.banner) || "",
      guildAvatar: "",
      guildBanner: "",
    };
    const memRes = await fetch(
      `https://discord.com/api/v10/guilds/${guildId}/members/${botUser.id}`,
      { headers }
    );
    if (memRes.ok) {
      const mem = await memRes.json();
      if (mem.avatar) out.guildAvatar = avatarUrl(botUser.id, mem.avatar, guildId) || "";
      if (mem.banner) {
        out.guildBanner = `https://cdn.discordapp.com/guilds/${guildId}/users/${botUser.id}/banners/${mem.banner}.${mem.banner.startsWith("a_") ? "gif" : "png"}?size=600`;
      }
    }
    return out;
  } catch (_) {
    return null;
  }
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
            COALESCE(level_board_bg_url, '') AS level_board_bg_url,
            COALESCE(avatar_url, '') AS avatar_url,
            COALESCE(banner_url, '') AS banner_url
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
    enabled: o.enabled === 1 || o.enabled === "1" || o.enabled === true ? 1 : 0,
    ai_persona: o.ai_persona != null ? String(o.ai_persona) : "",
    level_bg_url: o.level_bg_url != null ? String(o.level_bg_url) : "",
    level_watermark: o.level_watermark === 0 || o.level_watermark === "0" || o.level_watermark === false ? 0 : 1,
    level_accent: o.level_accent != null ? String(o.level_accent) : "",
    level_board_bg_url: o.level_board_bg_url != null ? String(o.level_board_bg_url) : "",
    avatar_url: o.avatar_url != null ? String(o.avatar_url) : "",
    banner_url: o.banner_url != null ? String(o.banner_url) : "",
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
       ai_persona, level_bg_url, level_watermark, level_accent, level_board_bg_url,
       avatar_url, banner_url
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
       level_board_bg_url = excluded.level_board_bg_url,
       avatar_url = excluded.avatar_url,
       banner_url = excluded.banner_url`,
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
      data.avatar_url != null ? String(data.avatar_url) : "",
      data.banner_url != null ? String(data.banner_url) : "",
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
    const session = await openSession(env.SESSION_SECRET, raw);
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
      coin: { price: PROFILE67_PRICE, balance: 0, paid_until: 0, payment: null, payments: [] },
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
            // stored avatar/banner 優先：未開啟時存的待套用編輯、或已套用的 CDN URL，
            // 重整後都要看得到（以前只顯示 Discord 現值，編輯會「還原」）。
            if (stored.avatar_url) avatar_url = stored.avatar_url;
            if (stored.banner_url) banner_url = stored.banner_url;
          }
        } catch (_) {
          source = "turso_error";
        }
      }
    } else {
      bio = globalBio;
    }

    // 付費判定 fail closed；enabled 只看 stored 值（不再 soft-on，
    // 否則關閉後一存檔就被寫回開啟，toggle 語意壞掉）。
    const paid = guildId ? await isProfilePaid(env, guildId) : false;
    const coin = guildId
      ? await readProfileCoin(env, String(guildId))
      : { price: PROFILE67_PRICE, balance: 0, paid_until: 0, payment: null, payments: [] };
    if (!paid) {
      // Level Card / AI Persona 跟 Customize Profile 同付費牆同開關
      // （OSLF 2026-12-21）：未付費不回傳已存值（stored 保留，付費後恢復）。
      ai_persona = "";
      level_bg_url = "";
      level_watermark = 1;
      level_accent = "";
      level_board_bg_url = "";
    }

    return new Response(
      JSON.stringify({
        ok: true,
        guild_id: guildId || null,
        paid,
        coin,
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
    const session = await openSession(env.SESSION_SECRET, raw);
    if (!session || !session.id) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }

    let body;
    try {
      body = await request.json();
      // JSON null / array / scalar is not a valid request object: body.xxx
      // would throw (500) instead of the bad_json 400 below.
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("bad_json");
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

    // Server Coin 開通請求（比照關閉 67 Auto Reply 扣款佇列）：
    // manage 權限已在上方 fail-closed 驗證；已付費不重複扣；pending 去重。
    if (body.unlock_request) {
      if (!tursoConfigured(env)) {
        return new Response(
          JSON.stringify({ error: "turso_not_configured", message: "Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN on Pages" }),
          { status: 500, headers: { "content-type": "application/json" } }
        );
      }
      if (await isProfilePaid(env, guildId)) {
        return new Response(
          JSON.stringify({ ok: true, guild_id: guildId, paid: true, payment_pending: false, already_paid: true, price: PROFILE67_PRICE }),
          { headers: { "content-type": "application/json" } }
        );
      }
      await ensureProfileCoinSchema(env);
      const existingPending = await tursoExecute(
        env,
        "SELECT id FROM coin_payments WHERE guild_id = ? AND kind = 'profile67' AND status = 'pending' ORDER BY id ASC LIMIT 1",
        [guildId]
      );
      if ((existingPending.rows || []).length) {
        return new Response(
          JSON.stringify({ ok: true, guild_id: guildId, paid: false, payment_pending: true, price: PROFILE67_PRICE }),
          { headers: { "content-type": "application/json" } }
        );
      }
      const now = Date.now();
      await tursoBatch(env, [
        {
          sql:
            "INSERT INTO coin_payments (guild_id, kind, amount, status, note, created_at, updated_at) " +
            "VALUES (?, 'profile67', ?, 'pending', '', ?, ?)",
          args: [guildId, PROFILE67_PRICE, now, now],
        },
        {
          sql:
            "INSERT INTO sync_meta (scope, guild_id, updated_at, source) VALUES ('coin_payments', ?, ?, 'dashboard') " +
            "ON CONFLICT(scope, guild_id) DO UPDATE SET updated_at = excluded.updated_at, source = excluded.source",
          args: [guildId, now],
        },
      ]);
      return new Response(
        JSON.stringify({ ok: true, guild_id: guildId, paid: false, payment_pending: true, price: PROFILE67_PRICE }),
        { headers: { "content-type": "application/json" } }
      );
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

    // avatar/banner：缺席保留舊值；空字串 = 清除 guild 圖（回到全域）；
    // 等於全域圖的 URL 視為繼承（Restore 按鈕送的就是全域 URL）。
    const avatarIn =
      body.avatar_url != null ? String(body.avatar_url).trim() : prev?.avatar_url ?? "";
    const bannerIn =
      body.banner_url != null ? String(body.banner_url).trim() : prev?.banner_url ?? "";
    for (const [field, value] of [["avatar", avatarIn], ["banner", bannerIn]]) {
      const err = validateProfileImageValue(value);
      if (err) {
        return new Response(
          JSON.stringify({
            error: `${field}_${err}`,
            message:
              err === "image_too_large"
                ? `${field} image is too large (max 2MB).`
                : `${field} must be a Discord CDN link or an uploaded png/jpg/gif/webp image.`,
          }),
          { status: 400, headers: { "content-type": "application/json" } }
        );
      }
    }

    const ai_persona =
      body.ai_persona != null ? String(body.ai_persona).trim().slice(0, 500) : prev?.ai_persona ?? "";
    // Backgrounds: Discord CDN https only (SSRF guard, see
    // validateLevelBgUrl). A value supplied in this request that
    // fails validation is a 400; a legacy stored non-CDN value that
    // was merely carried over (field absent) is dropped to "" so an
    // unrelated save both succeeds and removes the stored SSRF URL.
    let level_bg_url =
      body.level_bg_url != null ? String(body.level_bg_url).trim().slice(0, 500) : prev?.level_bg_url ?? "";
    if (validateLevelBgUrl(level_bg_url)) {
      if (body.level_bg_url != null) {
        return new Response(
          JSON.stringify({
            error: "level_bg_must_be_discord_cdn",
            message: "Level card background must be a Discord CDN image link (https://cdn.discordapp.com/...).",
          }),
          { status: 400, headers: { "content-type": "application/json" } }
        );
      }
      level_bg_url = "";
    }
    let level_board_bg_url =
      body.level_board_bg_url != null
        ? String(body.level_board_bg_url).trim().slice(0, 500)
        : body.board_bg_url != null
          ? String(body.board_bg_url).trim().slice(0, 500)
          : prev?.level_board_bg_url ?? "";
    if (validateLevelBgUrl(level_board_bg_url)) {
      if (body.level_board_bg_url != null || body.board_bg_url != null) {
        return new Response(
          JSON.stringify({
            error: "board_bg_must_be_discord_cdn",
            message: "Leaderboard background must be a Discord CDN image link (https://cdn.discordapp.com/...).",
          }),
          { status: 400, headers: { "content-type": "application/json" } }
        );
      }
      level_board_bg_url = "";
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

    // 先存 Turso（待套用編輯也要持久化），再依 enabled 決定 PATCH / 還原。
    // 付費已在上方用與 bot 相同的規則驗過；未開啟時絕不 PATCH Discord。
    const botToken = env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "";
    const current = botToken ? await loadBotGuildImages(env, guildId) : null;
    const storedAvatar =
      avatarIn && imageBaseUrl(avatarIn) === imageBaseUrl(current?.globalAvatar)
        ? ""
        : avatarIn;
    const storedBanner =
      bannerIn && imageBaseUrl(bannerIn) === imageBaseUrl(current?.globalBanner)
        ? ""
        : bannerIn;

    const profileData = {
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
      avatar_url: storedAvatar,
      banner_url: storedBanner,
    };
    let saved = await saveTursoProfile(env, guildId, profileData, session.id);

    const applied = {
      nick: false, bio: false, style: false,
      avatar: false, banner: false, reverted: false,
    };
    let warning = "";
    const patchDiscord = async (patchBody) => {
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
      return patch.ok;
    };

    if (!botToken) {
      warning = "Saved, but no bot token is configured to apply it on Discord.";
    } else if (enabled) {
      try {
        const ok = await patchDiscord({
          nick: name || null,
          bio: bio || null,
          display_name_font_id: styleIn.font_id,
          display_name_effect_id: styleIn.effect_id,
          display_name_colors: styleIn.colors,
        });
        applied.nick = applied.bio = applied.style = ok;
        if (!ok) warning = "Saved, but Discord rejected the nickname/bio/style update.";
      } catch (_) {
        warning = "Saved, but applying nickname/bio/style on Discord failed.";
      }

      // avatar/banner 與 Discord 現值不同才上傳（避免每次存檔重傳同一張）
      const imagePatch = {};
      const imageFields = [
        ["avatar", storedAvatar, current?.guildAvatar || ""],
        ["banner", storedBanner, current?.guildBanner || ""],
      ];
      for (const [field, stored, guildCurrent] of imageFields) {
        if (!stored) {
          if (guildCurrent) imagePatch[field] = null; // 明確清除 / Restore
          else applied[field] = true; // 本來就繼承全域，無事可做
        } else if (imageBaseUrl(stored) === imageBaseUrl(guildCurrent)) {
          applied[field] = true;
        } else {
          const dataUri = await profileImageDataUri(stored);
          if (dataUri) imagePatch[field] = dataUri;
          else warning = warning || `Saved, but the ${field} image could not be fetched for Discord.`;
        }
      }
      if (Object.keys(imagePatch).length) {
        try {
          const ok = await patchDiscord(imagePatch);
          for (const field of Object.keys(imagePatch)) applied[field] = ok;
          if (!ok) {
            warning = warning || "Saved, but Discord rejected the avatar/banner update.";
          } else {
            // 套用成功：stored 換成 Discord 新 CDN URL（不再留 data: blob），
            // bot pull 到的也是 CDN URL，不會重複上傳。
            const after = await loadBotGuildImages(env, guildId);
            if (after) {
              let changed = false;
              if ("avatar" in imagePatch && profileData.avatar_url !== after.guildAvatar) {
                profileData.avatar_url = after.guildAvatar;
                changed = true;
              }
              if ("banner" in imagePatch && profileData.banner_url !== after.guildBanner) {
                profileData.banner_url = after.guildBanner;
                changed = true;
              }
              if (changed) {
                saved = await saveTursoProfile(env, guildId, profileData, session.id);
              }
            }
          }
        } catch (_) {
          warning = warning || "Saved, but applying avatar/banner on Discord failed.";
        }
      }
    } else if (prev?.enabled) {
      // 剛關閉 enabled（transition 才還原，避免之後手動設的 nick 被無關存檔清掉；
      // legacy 無 prev 列的情況由 bot pull 套用 disabled 列時還原）：還原 Discord 外觀（nick/bio/avatar/banner 清掉回到全域、
      // style 回預設）。stored 設定保留，重新開啟會再套用。
      // 限制：自訂前的原始值未被記錄，只能還原成全域/預設。
      try {
        applied.reverted = await patchDiscord({
          nick: null,
          bio: null,
          avatar: null,
          banner: null,
          display_name_font_id: 11,
          display_name_effect_id: 1,
          display_name_colors: [0xffffff],
        });
        if (!applied.reverted) {
          warning = "Saved as disabled, but Discord rejected reverting the profile.";
        }
      } catch (_) {
        warning = "Saved as disabled, but reverting the Discord profile failed.";
      }
    }

    return new Response(
      JSON.stringify({
        ok: true,
        source: "turso",
        applied,
        ...(warning ? { warning } : {}),
        guild_id: guildId,
        enabled: saved.enabled ? 1 : 0,
        name: saved.nick || name,
        bio: saved.bio || bio,
        avatar_url: profileData.avatar_url || "",
        banner_url: profileData.banner_url || "",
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
      }),
      { status: 500, headers: { "content-type": "application/json" } }
    );
  }
}
