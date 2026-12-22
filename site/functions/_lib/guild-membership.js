/**
 * Cross-guild injection guard for dashboard settings APIs.
 *
 * A guild manager must not be able to store a channel/role id that
 * belongs to a *different* guild (the bot would then post to / assign
 * roles in that other guild). counting.js, log.js and time-messages.js
 * already verify channel membership inline; this helper gives the
 * remaining settings APIs (level, welcome, warn, auto-ban,
 * ai-settings, streaks) the same check for channels and roles.
 *
 * Cost: at most one Discord list fetch per resource kind actually
 * present in the payload (channels and/or roles, fetched in
 * parallel), plus at most one retry on 429/5xx and one user-token
 * fallback attempt — worst case 3 fetches per kind, 6 total, and
 * zero when the payload carries no channel/role ids. Callers have
 * already verified manage permission via guild-auth (cached).
 *
 * Fail-closed, with the failure kind distinguished:
 *  - Discord answered and the id is not in this guild -> 400
 *    invalid_channel / invalid_role (the caller's input is wrong).
 *  - Discord could not answer (429/5xx after retry, network error,
 *    bot token missing/invalid and user-token fallback also failed)
 *    -> 502 channels_unavailable / roles_unavailable (retryable,
 *    never misreported as a bad id, and nothing is written).
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Fetch one guild resource list ("channels" | "roles").
 * Returns { ids:Set<string> } on success or { unavailable:true }.
 * Bot token first (same as counting/log); user token as fallback —
 * the caller has already verified owner/ADMIN/MANAGE_GUILD.
 */
async function fetchGuildResourceIds(env, guildId, accessToken, kind) {
  const url =
    "https://discord.com/api/v10/guilds/" +
    encodeURIComponent(guildId) +
    "/" +
    kind;
  const attempts = [];
  const botToken = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  if (botToken) attempts.push("Bot " + botToken);
  if (accessToken) attempts.push("Bearer " + accessToken);

  for (let i = 0; i < attempts.length; i++) {
    const auth = attempts[i];
    // Retry budget: only the first credential gets a 429/5xx retry,
    // so the worst case stays at 3 fetches per kind (bot, bot-retry,
    // user) instead of 2 per credential.
    const maxTries = i === 0 ? 2 : 1;
    for (let t = 0; t < maxTries; t++) {
      let res;
      try {
        res = await fetch(url, { headers: { Authorization: auth } });
      } catch (_) {
        break; // network error: try the next credential, if any
      }
      if (res.status === 429 || res.status >= 500) {
        if (t + 1 < maxTries) {
          let wait = 700;
          try {
            const j = await res.clone().json().catch(() => null);
            const ra = j && j.retry_after;
            if (typeof ra === "number" && ra > 0) {
              wait = Math.min(Math.ceil(ra * 1000) + 150, 2500);
            }
          } catch (_) {}
          const headerRa = Number(res.headers.get("retry-after"));
          if (headerRa > 0) {
            wait = Math.min(Math.ceil(headerRa * 1000) + 150, 2500);
          }
          await sleep(wait);
          continue;
        }
        break; // still limited/down: fall through to next credential
      }
      if (!res.ok) break; // 401/403/404: this credential cannot answer
      const list = await res.json().catch(() => null);
      if (!Array.isArray(list)) break;
      const ids = new Set();
      for (const item of list) {
        if (!item || item.id == null) continue;
        // Only text/announcement channels are offered by the
        // dashboard pickers (guild-resources filters the same way);
        // a voice/category/forum id is not a valid message target.
        if (kind === "channels" && item.type !== 0 && item.type !== 5) {
          continue;
        }
        ids.add(String(item.id));
      }
      return { ids };
    }
  }
  return { unavailable: true };
}

function cleanIds(list) {
  const out = [];
  const seen = new Set();
  for (const v of Array.isArray(list) ? list : []) {
    const id = String(v == null ? "" : v).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Validate that every given channel/role id belongs to guildId.
 * Returns null when valid (including "nothing to check"), or
 * { status, error, message } describing the rejection.
 */
export async function validateGuildChannelRoleIds(
  env,
  guildId,
  accessToken,
  { channelIds = [], roleIds = [] } = {}
) {
  const channels = cleanIds(channelIds);
  const roles = cleanIds(roleIds);
  if (!channels.length && !roles.length) return null;

  const [chRes, roleRes] = await Promise.all([
    channels.length
      ? fetchGuildResourceIds(env, guildId, accessToken, "channels")
      : Promise.resolve(null),
    roles.length
      ? fetchGuildResourceIds(env, guildId, accessToken, "roles")
      : Promise.resolve(null),
  ]);

  if (channels.length) {
    if (!chRes || chRes.unavailable) {
      return {
        status: 502,
        error: "channels_unavailable",
        message:
          "Cannot verify guild channels (Discord rate limit/outage or bot token missing) — retry in a moment",
      };
    }
    for (const id of channels) {
      if (!/^\d{5,20}$/.test(id) || !chRes.ids.has(id)) {
        return {
          status: 400,
          error: "invalid_channel",
          message: "Channel not in this guild: " + id,
        };
      }
    }
  }
  if (roles.length) {
    if (!roleRes || roleRes.unavailable) {
      return {
        status: 502,
        error: "roles_unavailable",
        message:
          "Cannot verify guild roles (Discord rate limit/outage or bot token missing) — retry in a moment",
      };
    }
    for (const id of roles) {
      if (!/^\d{5,20}$/.test(id) || !roleRes.ids.has(id)) {
        return {
          status: 400,
          error: "invalid_role",
          message: "Role not in this guild: " + id,
        };
      }
    }
  }
  return null;
}
