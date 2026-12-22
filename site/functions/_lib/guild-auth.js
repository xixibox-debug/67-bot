const MANAGE_GUILD = 0x20n;
const ADMIN = 0x8n;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Per-isolate cache of the Discord guild list, keyed by a hash of the
 * access token (never the raw token). A settings page fires several API
 * calls in parallel (e.g. /api/auto-ban + /api/guild-resources) and each
 * one re-verifies manage permission; without sharing, every page load
 * burns multiple /users/@me/guilds calls on the user's token and Discord
 * rate-limits (429) it — which used to surface as a bogus "forbidden".
 * 30s is short enough that a permission change is picked up quickly,
 * and only successful guild lists are cached.
 */
const _guildListCache = new Map(); // tokenHash -> { at, guilds } | { promise }
const CACHE_TTL_MS = 30000;
// Bound the isolate cache: entries are keyed by token hash and only
// ever served back to the same token, but an unbounded Map still
// grows with every distinct user who hits the dashboard.
const CACHE_MAX_ENTRIES = 200;

function cacheSetBounded(key, value) {
  const now = Date.now();
  for (const [k, entry] of _guildListCache) {
    if (entry.guilds && now - entry.at >= CACHE_TTL_MS) {
      _guildListCache.delete(k);
    }
  }
  _guildListCache.delete(key);
  _guildListCache.set(key, value);
  while (_guildListCache.size > CACHE_MAX_ENTRIES) {
    _guildListCache.delete(_guildListCache.keys().next().value);
  }
}

async function tokenHash(accessToken) {
  const data = new TextEncoder().encode(String(accessToken || ""));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function fetchGuildList(accessToken) {
  // Returns { guilds } on success, or { errorStatus } when Discord could
  // not answer (429/5xx/network after retries, or 401 for a dead token).
  // A non-answer must never be read as "no permission".
  let lastStatus = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await fetch("https://discord.com/api/users/@me/guilds", {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    } catch (_) {
      lastStatus = 0;
      if (attempt < 2) { await sleep(600); continue; }
      break;
    }
    if (res.ok) {
      const guilds = await res.json().catch(() => null);
      if (Array.isArray(guilds)) return { guilds };
      lastStatus = res.status;
      break;
    }
    lastStatus = res.status;
    if (res.status === 429 || res.status >= 500) {
      if (attempt < 2) {
        let wait = 700;
        try {
          const j = await res.json().catch(() => null);
          const ra = j && j.retry_after;
          if (typeof ra === "number" && ra > 0) {
            wait = Math.min(Math.ceil(ra * 1000) + 150, 2500);
          }
        } catch (_) {}
        const headerRa = Number(res.headers.get("retry-after"));
        if (headerRa > 0) wait = Math.min(Math.ceil(headerRa * 1000) + 150, 2500);
        await sleep(wait);
        continue;
      }
    }
    break; // 401/403 from Discord: token dead, retrying will not help
  }
  return { errorStatus: lastStatus };
}

async function guildList(accessToken) {
  const key = await tokenHash(accessToken);
  const hit = _guildListCache.get(key);
  if (hit && hit.guilds && Date.now() - hit.at < CACHE_TTL_MS) {
    return { guilds: hit.guilds };
  }
  if (hit && hit.promise) return hit.promise;
  const promise = (async () => {
    const out = await fetchGuildList(accessToken);
    if (out.guilds) {
      cacheSetBounded(key, { at: Date.now(), guilds: out.guilds });
    } else if (_guildListCache.get(key)?.promise === promise) {
      _guildListCache.delete(key); // never cache failures
    }
    return out;
  })();
  cacheSetBounded(key, { promise });
  return promise;
}

/**
 * Server-side per-guild authorization: re-verifies against Discord
 * (/users/@me/guilds) with the user's session access_token.
 * Passes for the guild owner, or when the user's permission bitfield
 * includes ADMINISTRATOR (0x8) or MANAGE_GUILD (0x20).
 *
 * Returns "ok" | "forbidden" | "auth_check_failed".
 * "forbidden" only when Discord answered and the guild is absent or the
 * user lacks the permission. Rate limits / Discord outages / network
 * errors are "auth_check_failed" (retryable) — fail closed, but do not
 * misreport them as a permission problem.
 */
export async function checkCanManageGuild(accessToken, guildId) {
  if (!accessToken) return "auth_check_failed";
  const { guilds, errorStatus } = await guildList(accessToken);
  if (!guilds) return "auth_check_failed";
  const g = guilds.find((x) => String(x.id) === String(guildId));
  if (!g) return "forbidden";
  if (g.owner) return "ok";
  let perms;
  try {
    perms = BigInt(g.permissions || "0");
  } catch (_) {
    return "forbidden";
  }
  return (perms & ADMIN) === ADMIN || (perms & MANAGE_GUILD) === MANAGE_GUILD
    ? "ok"
    : "forbidden";
}

/** Boolean wrapper for existing callers: anything but "ok" fails closed. */
export async function userCanManageGuild(accessToken, guildId) {
  return (await checkCanManageGuild(accessToken, guildId)) === "ok";
}
