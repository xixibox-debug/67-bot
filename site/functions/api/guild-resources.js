import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/** GET /api/guild-resources?guild_id=&users=123,456 → channels + roles + emojis + resolved users
 *  主要來源是 bot token；bot token 缺失/失效/限流時自動改用使用者 OAuth token 當備援
 *  （此 API 前面已驗過 userCanManageGuild：owner / ADMINISTRATOR / MANAGE_GUILD）。 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAX_RESOLVE_USERS = 10;
const MEMBER_NAME_TTL_MS = 5 * 60_000;
const MEMBER_NAME_CACHE_MAX = 500;
const _memberNameCache = new Map(); // "guildId:userId" -> { at, name }

function memberNameCacheSet(key, name) {
  const now = Date.now();
  for (const [k, entry] of _memberNameCache) {
    if (now - entry.at >= MEMBER_NAME_TTL_MS) _memberNameCache.delete(k);
  }
  _memberNameCache.delete(key);
  _memberNameCache.set(key, { at: now, name });
  while (_memberNameCache.size > MEMBER_NAME_CACHE_MAX) {
    _memberNameCache.delete(_memberNameCache.keys().next().value);
  }
}

async function fetchJSON(url, headers, retries = 1) {
  let res;
  for (let i = 0; ; i++) {
    try {
      res = await fetch(url, { headers });
    } catch (e) {
      if (i < retries) { await sleep(600); continue; }
      return { ok: false, status: 0, data: null, network_error: true };
    }
    if (res.ok) {
      const data = await res.json().catch(() => null);
      return { ok: true, status: res.status, data };
    }
    // 429 / 5xx：短暫等一下再試一次（Discord rate limit 的 Retry-After）
    if (i < retries && (res.status === 429 || res.status >= 500)) {
      let wait = 700;
      try {
        const j = await res.json().catch(() => null);
        const ra = j && j.retry_after;
        if (typeof ra === "number" && ra > 0) wait = Math.min(Math.ceil(ra * 1000) + 150, 2500);
      } catch (_) {}
      await sleep(wait);
      continue;
    }
    return { ok: false, status: res.status, data: null };
  }
}

async function fetchChannelRolePair(guildId, authHeader) {
  const headers = { Authorization: authHeader };
  const [ch, role] = await Promise.all([
    fetchJSON(`https://discord.com/api/v10/guilds/${guildId}/channels`, headers),
    fetchJSON(`https://discord.com/api/v10/guilds/${guildId}/roles`, headers),
  ]);
  return { ch, role };
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET, raw);
  if (!session?.access_token) return json({ error: "unauthorized" }, 401);

  const guildId = (new URL(request.url).searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

  const botToken = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  const debug = { bot_status: 0, user_status: 0, bot_token_missing: false, source: "none" };

  if (!botToken) debug.bot_token_missing = true;

  // 1) 先試 bot token（有 emojis、使用者代稱解析）
  let pair = botToken ? await fetchChannelRolePair(guildId, `Bot ${botToken}`) : null;
  if (pair) debug.bot_status = pair.ch.status;

  // 2) bot token 沒設或失敗 → 使用者 token 備援
  if (!pair || !pair.ch.ok || !pair.role.ok) {
    const userPair = await fetchChannelRolePair(guildId, `Bearer ${session.access_token}`);
    debug.user_status = userPair.ch.status;
    if (userPair.ch.ok && userPair.role.ok) {
      debug.source = "user";
      pair = userPair;
    }
  } else {
    debug.source = "bot";
  }

  if (!pair || !pair.ch.ok || !pair.role.ok) {
    return json(
      {
        error: "discord_fetch_failed",
        channels_status: debug.bot_status,
        roles_status: pair ? pair.role.status : 0,
        fallback_status: debug.user_status,
        bot_token_missing: debug.bot_token_missing,
        message: debug.bot_token_missing
          ? "Set DISCORD_BOT_TOKEN (or BOT_TOKEN) on Cloudflare Pages"
          : "Bot token and user-token fallback both failed (401 = token invalid, 403 = bot not in guild)",
      },
      400
    );
  }

  const channelsRaw = pair.ch.data;
  const rolesRaw = pair.role.data;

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
  if (botToken && debug.source === "bot") {
    const emojiRes = await fetchJSON(
      `https://discord.com/api/v10/guilds/${guildId}/emojis`,
      { Authorization: `Bot ${botToken}` },
      0
    );
    if (emojiRes.ok && Array.isArray(emojiRes.data)) {
      emojis = emojiRes.data.map((e) => ({
        id: String(e.id),
        name: e.name || "emoji",
        animated: !!e.animated,
      }));
    }
  }

  // Optional: resolve user mention IDs (?users=123,456) to display
  // names. Enumeration guard: resolve through the *guild member*
  // endpoint, never the global /users/{id} endpoint, so this can
  // only name people who are members of a guild the caller manages
  // (previously any guild manager could probe arbitrary Discord
  // user ids with the bot token, 25 parallel lookups per request).
  // Capped at 10 ids, and resolved names are cached per
  // (guild, user) for 5 minutes in-isolate — authorization for this
  // guild was already verified above, and the cache key includes
  // the guild, so a name resolved in one guild is never served to
  // a manager of a different guild the user is not a member of.
  const usersParam = (new URL(request.url).searchParams.get("users") || "").trim();
  let users = [];
  if (usersParam) {
    const ids = [...new Set(usersParam.split(",").map((s) => s.trim()).filter((s) => /^\d{17,20}$/.test(s)))].slice(0, MAX_RESOLVE_USERS);
    const authHeader = debug.source === "bot" && botToken ? `Bot ${botToken}` : `Bearer ${session.access_token}`;
    users = await Promise.all(
      ids.map(async (id) => {
        const cacheKey = guildId + ":" + id;
        const hit = _memberNameCache.get(cacheKey);
        if (hit && Date.now() - hit.at < MEMBER_NAME_TTL_MS) {
          return { id, name: hit.name };
        }
        let name = null;
        try {
          const mRes = await fetch(
            `https://discord.com/api/v10/guilds/${encodeURIComponent(guildId)}/members/${id}`,
            { headers: { Authorization: authHeader } }
          );
          if (mRes.ok) {
            const m = await mRes.json().catch(() => null);
            const u = (m && m.user) || {};
            name = (m && m.nick) || u.global_name || u.username || null;
          }
        } catch (_) {
          name = null;
        }
        // Cache misses too (non-member / lookup failed) so repeated
        // probing of the same id does not re-hit Discord.
        memberNameCacheSet(cacheKey, name);
        return { id, name };
      })
    );
  }

  return json({ ok: true, guild_id: guildId, channels, roles, emojis, users, resource_source: debug.source });
}
