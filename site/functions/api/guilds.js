import { getCookie, openSession } from "../_lib/session.js";

const MANAGE_GUILD = 0x20; // permission bit

export async function onRequestGet(context) {
  const { request, env } = context;
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET || "", raw);

  if (!session || !session.access_token) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  const res = await fetch("https://discord.com/api/users/@me/guilds", {
    headers: { Authorization: `Bearer ${session.access_token}` },
  });
  if (!res.ok) {
    return new Response(JSON.stringify({ error: "discord_guilds_failed" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  }

  const guilds = await res.json();
  const managed = (Array.isArray(guilds) ? guilds : [])
    .filter((g) => {
      const perms = BigInt(g.permissions || "0");
      const admin = (perms & 0x8n) === 0x8n;
      const manage = (perms & BigInt(MANAGE_GUILD)) === BigInt(MANAGE_GUILD);
      return admin || manage;
    })
    .map((g) => ({
      id: g.id,
      name: g.name,
      icon: g.icon,
      owner: !!g.owner,
    }));

  return new Response(JSON.stringify({ guilds: managed }), {
    headers: { "content-type": "application/json" },
  });
}
