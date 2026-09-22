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

function avatarUrl(userId, hash, guildId) {
  if (!hash) return null;
  // Guild avatar uses a_ prefix for animated same as user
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

  // Bot user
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

  let globalName = botUser.global_name || botUser.username || "67";
  let globalAvatar = avatarUrl(botId, botUser.avatar, null) || "";
  let globalBanner = bannerUrl(botId, botUser.banner) || "";
  let globalBio = "";

  // Application description as global bio fallback
  try {
    const appRes = await fetch("https://discord.com/api/v10/oauth2/applications/@me", {
      headers: { Authorization: `Bot ${botToken}` },
    });
    if (appRes.ok) {
      const app = await appRes.json();
      if (app.description) globalBio = app.description;
    }
  } catch (_) {}

  let name = globalName;
  let avatar_url = globalAvatar;
  let banner_url = globalBanner;
  let bio = globalBio;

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
      // Some bots expose banner on member in newer API builds
      if (mem.banner) {
        banner_url =
          `https://cdn.discordapp.com/guilds/${guildId}/users/${botId}/banners/${mem.banner}.${
            mem.banner.startsWith("a_") ? "gif" : "png"
          }?size=600` || banner_url;
      }
    }
  }

  // Optional: override from KV if we stored web edits (future)
  // key: profile:{guildId}

  return new Response(
    JSON.stringify({
      guild_id: guildId || null,
      name: name || "",
      bio: bio || "",
      avatar_url: avatar_url || "",
      banner_url: banner_url || "",
      defaults: {
        name: globalName || "67",
        bio: globalBio || "",
        avatar_url: globalAvatar || "",
        banner_url: globalBanner || "",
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

  const name = body.name != null ? String(body.name).trim().slice(0, 32) : null;
  const bio = body.bio != null ? String(body.bio).trim().slice(0, 190) : null;
  const avatar_url = body.avatar_url != null ? String(body.avatar_url).trim() : null;
  const banner_url = body.banner_url != null ? String(body.banner_url).trim() : null;

  if (avatar_url && !isDiscordCdnUrl(avatar_url)) {
    return new Response(
      JSON.stringify({
        error: "avatar_must_be_discord_cdn",
        message: "Avatar URL must be a Discord CDN link (cdn.discordapp.com / media.discordapp.net).",
      }),
      { status: 400, headers: { "content-type": "application/json" } }
    );
  }
  if (banner_url && !isDiscordCdnUrl(banner_url)) {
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

  // Apply nickname via Discord (empty string clears nick → global name)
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
  }

  // Avatar / banner / bio via Discord require uploading image bytes for avatar.
  // URL-only: we store desired URLs in response for bot to apply later if needed.
  // For now nickname is live; image/bio stored client-side until bot pipeline exists.

  return new Response(
    JSON.stringify({
      ok: true,
      applied: { nick: name !== null },
      guild_id: guildId,
      name,
      bio,
      avatar_url,
      banner_url,
      note:
        "Nickname applied when possible. Avatar/banner/bio need bot-side apply from Discord CDN URLs.",
    }),
    { headers: { "content-type": "application/json" } }
  );
}
