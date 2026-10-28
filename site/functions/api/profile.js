import { getCookie, openSession } from "../_lib/session.js";

const DISCORD_CDN = [
  "cdn.discordapp.com",
  "media.discordapp.net",
  "cdn.discord.com",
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

function kvKey(guildId) {
  return "profile:" + guildId;
}

async function loadStored(env, guildId) {
  if (!env.STATUS_KV || !guildId) return null;
  try {
    const raw = await env.STATUS_KV.get(kvKey(guildId));
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveStored(env, guildId, data) {
  if (!env.STATUS_KV || !guildId) return false;
  try {
    await env.STATUS_KV.put(kvKey(guildId), JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

async function isProfilePaid(env, guildId) {
  if (!env.STATUS_KV || !guildId) return true;
  try {
    const raw = await env.STATUS_KV.get("paid_features:" + guildId);
    if (!raw) return true;
    const o = JSON.parse(raw);
    if (o && typeof o === "object") {
      if (o.profile === false || o.customise_profile === false || o.customize_profile === false)
        return false;
      if (o.profile === true || o.customise_profile === true || o.customize_profile === true)
        return true;
      if (Array.isArray(o.features)) {
        return o.features.some((f) =>
          ["profile", "customise_profile", "customize_profile"].includes(String(f))
        );
      }
    }
  } catch (_) {}
  return true;
}

export async function onRequestGet(context) {
  const { request, env } = context;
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

  const botToken = env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "";
  if (!botToken) {
    return new Response(
      JSON.stringify({
        error: "no_bot_token",
        name: "",
        bio: "",
        avatar_url: "",
        banner_url: "",
        paid: false,
        enabled: 0,
        defaults: {
          name: "67",
          bio: "",
          avatar_url: "",
          banner_url: "",
        },
      }),
      { headers: { "content-type": "application/json" } }
    );
  }

  const meRes = await fetch("https://discord.com/api/v10/users/@me", {
    headers: { Authorization: `Bot ${botToken}` },
  });
  if (!meRes.ok) {
    return new Response(JSON.stringify({ error: "bot_user_failed" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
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
      // keep raw description for preview md; storage still sanitizes on write
      if (app.description) globalBio = String(app.description).slice(0, 190);
    }
  } catch (_) {}

  let name = globalName;
  let avatar_url = globalAvatar;
  let banner_url = globalBanner;
  let bio = globalBio;
  let enabled = 1;

  if (guildId) {
    const memRes = await fetch(
      `https://discord.com/api/v10/guilds/${guildId}/members/${botId}`,
      { headers: { Authorization: `Bot ${botToken}` } }
    );
    if (memRes.ok) {
      const mem = await memRes.json();
      if (mem.nick) name = mem.nick;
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

    const stored = await loadStored(env, guildId);
    if (stored) {
      if (stored.name != null && String(stored.name).trim() !== "") name = String(stored.name);
      if (stored.bio != null) bio = String(stored.bio).slice(0, 190);
      if (stored.avatar_url != null && String(stored.avatar_url).trim() !== "") {
        avatar_url = String(stored.avatar_url);
      }
      if (stored.banner_url != null && String(stored.banner_url).trim() !== "") {
        banner_url = String(stored.banner_url);
      }
      if (stored.enabled === 0 || stored.enabled === false) enabled = 0;
      else if (stored.enabled === 1 || stored.enabled === true) enabled = 1;
    }
  }

  const paid = guildId ? await isProfilePaid(env, guildId) : false;

  return new Response(
    JSON.stringify({
      ok: true,
      guild_id: guildId || null,
      paid,
      enabled,
      bot_username: botUsername,
      bot_discriminator: botDiscriminator,
      name: name || "",
      bio: bio || "",
      avatar_url: avatar_url || "",
      banner_url: banner_url || "",
      defaults: {
        name: globalName || "67",
        bio: globalBio || "",
        avatar_url: globalAvatar || "",
        banner_url: globalBanner || "",
        username: botUsername,
        discriminator: botDiscriminator,
      },
    }),
    { headers: { "content-type": "application/json" } }
  );
}

export async function onRequestPost(context) {
  const { request, env } = context;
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

  if (!(await isProfilePaid(env, guildId))) {
    return new Response(
      JSON.stringify({
        error: "not_paid",
        message: "This server is not on the pay list for Customize profile.",
      }),
      { status: 403, headers: { "content-type": "application/json" } }
    );
  }

  const name = body.name != null ? String(body.name).trim().slice(0, 32) : null;
  const bio = body.bio != null ? sanitizeBio(body.bio) : null;
  const avatar_url = body.avatar_url != null ? String(body.avatar_url).trim() : null;
  const banner_url = body.banner_url != null ? String(body.banner_url).trim() : null;
  const enabled =
    body.enabled === 0 || body.enabled === false
      ? 0
      : body.enabled === 1 || body.enabled === true
        ? 1
        : null;

  if (avatar_url && !avatar_url.startsWith("data:") && !isDiscordCdnUrl(avatar_url)) {
    return new Response(
      JSON.stringify({
        error: "avatar_must_be_discord_cdn",
        message: "Avatar URL must be a Discord CDN link (cdn.discordapp.com / media.discordapp.net).",
      }),
      { status: 400, headers: { "content-type": "application/json" } }
    );
  }
  if (banner_url && !banner_url.startsWith("data:") && !isDiscordCdnUrl(banner_url)) {
    return new Response(
      JSON.stringify({
        error: "banner_must_be_discord_cdn",
        message: "Banner URL must be a Discord CDN link (cdn.discordapp.com / media.discordapp.net).",
      }),
      { status: 400, headers: { "content-type": "application/json" } }
    );
  }

  const botToken = env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "";
  if (!botToken) {
    return new Response(JSON.stringify({ error: "no_bot_token" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }

  let nickApplied = false;
  if (name !== null) {
    const patch = await fetch(
      `https://discord.com/api/v10/guilds/${guildId}/members/@me`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bot ${botToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ nick: name || null }),
      }
    );
    if (!patch.ok) {
      const t = await patch.text();
      return new Response(
        JSON.stringify({ error: "nick_failed", detail: t }),
        { status: 400, headers: { "content-type": "application/json" } }
      );
    }
    nickApplied = true;
  }

  const prev = (await loadStored(env, guildId)) || {};
  const next = {
    name: name !== null ? name : prev.name || "",
    bio: bio !== null ? bio : prev.bio || "",
    avatar_url: avatar_url !== null ? avatar_url : prev.avatar_url || "",
    banner_url: banner_url !== null ? banner_url : prev.banner_url || "",
    enabled: enabled !== null ? enabled : prev.enabled !== 0 ? 1 : 0,
    updated_at: Date.now(),
    updated_by: String(session.id),
  };
  await saveStored(env, guildId, next);

  // sync_pending for bot / Turso consumers
  try {
    if (env.STATUS_KV) {
      let pending = { profile: {} };
      const pr = await env.STATUS_KV.get("sync_pending");
      if (pr) pending = { ...pending, ...JSON.parse(pr) };
      if (!pending.profile) pending.profile = {};
      pending.profile[guildId] = {
        enabled: next.enabled,
        name: next.name,
        bio: next.bio,
        avatar_url: next.avatar_url,
        banner_url: next.banner_url,
      };
      pending.updated_at = Date.now();
      await env.STATUS_KV.put("sync_pending", JSON.stringify(pending));
    }
  } catch (_) {}

  return new Response(
    JSON.stringify({
      ok: true,
      applied: { nick: nickApplied },
      guild_id: guildId,
      enabled: next.enabled,
      name: next.name,
      bio: next.bio,
      avatar_url: next.avatar_url,
      banner_url: next.banner_url,
    }),
    { headers: { "content-type": "application/json" } }
  );
}
