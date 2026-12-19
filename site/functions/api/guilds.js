import { getCookie, openSession, sealSession, sessionCookie } from "../_lib/session.js";
import { getValidAccessToken } from "../_lib/discord-token.js";

const MANAGE_GUILD = 0x20; // permission bit

/** Guild IDs the bot is currently in (Bot token). Empty set if token missing / failed. */
async function fetchBotGuildIds(env) {
  const botToken = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  if (!botToken) return new Set();

  const ids = new Set();
  let after = null;
  // Discord paginates @me/guilds; 200 is the max per page.
  for (let page = 0; page < 25; page++) {
    const url = new URL("https://discord.com/api/v10/users/@me/guilds");
    url.searchParams.set("limit", "200");
    if (after) url.searchParams.set("after", after);
    let res;
    try {
      res = await fetch(url.toString(), {
        headers: { Authorization: `Bot ${botToken}` },
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      break;
    }
    if (!res.ok) break;
    const batch = await res.json();
    if (!Array.isArray(batch) || !batch.length) break;
    for (const g of batch) {
      if (g && g.id) ids.add(String(g.id));
    }
    if (batch.length < 200) break;
    after = String(batch[batch.length - 1].id);
  }
  return ids;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET, raw);

  if (!session || !session.access_token) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }

  // Token 過期時自動用 refresh_token 換新；換新成功就重包 session cookie（免重登）
  const { token, refreshed } = await getValidAccessToken(env, session);
  if (!token) {
    return new Response(JSON.stringify({ error: "token_expired" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  }
  const outHeaders = { "content-type": "application/json", "cache-control": "no-store" };
  if (refreshed) {
    try {
      const resealed = await sealSession(env.SESSION_SECRET, {
        ...session,
        ...refreshed,
      });
      outHeaders["Set-Cookie"] = sessionCookie(resealed);
    } catch {
      // re-seal 失敗不擋查詢；下次過期再重登
    }
  }

  const res = await fetch("https://discord.com/api/users/@me/guilds", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    // Discord 401 = access_token 已過期/失效 → 明確回 401 token_expired，
    // 讓 dashboard 直接重導登入，而不是包成 400 卡死在使用者面前。
    const status = res.status === 401 ? 401 : 400;
    const code = res.status === 401 ? "token_expired" : "discord_guilds_failed";
    return new Response(JSON.stringify({ error: code }), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  const guilds = await res.json();
  const botIds = await fetchBotGuildIds(env);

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
      botActive: botIds.has(String(g.id)),
    }));

  return new Response(JSON.stringify({ guilds: managed }), {
    headers: outHeaders,
  });
}
