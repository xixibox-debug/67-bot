import { getCookie, openSession } from "../_lib/session.js";

const MANAGE_GUILD = 0x20n;
const ADMIN = 0x8n;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function userCanManageGuild(accessToken, guildId) {
  const res = await fetch("https://discord.com/api/users/@me/guilds", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return false;
  const guilds = await res.json();
  const g = (Array.isArray(guilds) ? guilds : []).find(
    (x) => String(x.id) === String(guildId)
  );
  if (!g) return false;
  if (g.owner) return true;
  const perms = BigInt(g.permissions || "0");
  return (perms & ADMIN) === ADMIN || (perms & MANAGE_GUILD) === MANAGE_GUILD;
}

/** GET /api/guild-resources?guild_id=&users=123,456 → channels + roles + emojis + resolved users (bot token) */
export async function onRequestGet(context) {
  const { request, env } = context;
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET || "", raw);
  if (!session?.access_token) return json({ error: "unauthorized" }, 401);

  const guildId = (new URL(request.url).searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

  const botToken = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  if (!botToken) {
    return json(
      {
        error: "bot_token_missing",
        message: "Set DISCORD_BOT_TOKEN (or BOT_TOKEN) on Cloudflare Pages",
      },
      500
    );
  }

  const headers = { Authorization: `Bot ${botToken}` };
  const [chRes, roleRes, emojiRes] = await Promise.all([
    fetch(`https://discord.com/api/v10/guilds/${guildId}/channels`, { headers }),
    fetch(`https://discord.com/api/v10/guilds/${guildId}/roles`, { headers }),
    fetch(`https://discord.com/api/v10/guilds/${guildId}/emojis`, { headers }),
  ]);

  if (!chRes.ok || !roleRes.ok) {
    return json(
      {
        error: "discord_fetch_failed",
        channels_status: chRes.status,
        roles_status: roleRes.status,
      },
      400
    );
  }

  const channelsRaw = await chRes.json();
  const rolesRaw = await roleRes.json();

  const channels = (Array.isArray(channelsRaw) ? channelsRaw : [])
    .filter((c) => c.type === 0 || c.type === 5)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((c) => ({
      id: String(c.id),
      name: c.name || "channel",
      type: c.type,
    }));

  const roles = (Array.isArray(rolesRaw) ? rolesRaw : [])
    .filter((r) => r.name !== "@everyone")
    .sort((a, b) => (b.position ?? 0) - (a.position ?? 0))
    .map((r) => ({
      id: String(r.id),
      name: r.name || "role",
      color: Number(r.color) || 0,
      managed: !!r.managed,
    }));

  let emojis = [];
  if (emojiRes && emojiRes.ok) {
    try {
      const emojiRaw = await emojiRes.json();
      emojis = (Array.isArray(emojiRaw) ? emojiRaw : []).map((e) => ({
        id: String(e.id),
        name: e.name || "emoji",
        animated: !!e.animated,
      }));
    } catch (_) {}
  }

  // Optional: resolve user mention IDs (?users=123,456) via GET /users/{id}
  const usersParam = (new URL(request.url).searchParams.get("users") || "").trim();
  let users = [];
  if (usersParam) {
    const ids = [...new Set(usersParam.split(",").map((s) => s.trim()).filter((s) => /^\d{5,25}$/.test(s)))].slice(0, 25);
    users = await Promise.all(
      ids.map(async (id) => {
        try {
          const uRes = await fetch(`https://discord.com/api/v10/users/${id}`, { headers });
          if (!uRes.ok) return { id, name: null };
          const u = await uRes.json();
          return { id: String(u.id), name: u.global_name || u.username || null };
        } catch (_) {
          return { id, name: null };
        }
      })
    );
  }

  return json({ ok: true, guild_id: guildId, channels, roles, emojis, users });
}
