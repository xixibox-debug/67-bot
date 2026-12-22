/**
 * Public leaderboard API (Arcane-style page, 67 data).
 *
 * GET /api/leaderboard?guild_id=<17-20 digits>
 * No session: this backs the public /leaderboard/{guild_id} page, so it
 * only returns ranking fields (rank/name/avatar/level/xp/67 times),
 * the guild name/icon, read-only role rewards, and the data timestamp.
 * Editing (role rewards, reset) stays in the authenticated dashboard.
 *
 * Data is Turso `levels`; while progress sync is paused the values can
 * lag the bot, so `updated_at` (MAX(levels.updated_at), epoch seconds)
 * is returned and the page shows it honestly.
 *
 * Subrequest budget (Cloudflare free: 50/invocation, house cap ~32):
 * ensure schemas (memoized, <=2) + 1 Turso pipeline (board+count+roles)
 * + Discord guild (1) + roles (1) + member pages (<=10, stops once the
 * top-100 are all resolved) = <=15 worst case. 60s isolate cache.
 */
import {
  tursoConfigured,
  ensureSchema,
  ensureLevelSchema,
  tursoBatch,
} from "../_lib/turso.js";
import { totalXpOf } from "./level-board.js";

const TOP = 100;
const CACHE_MS = 60_000;
// Hard cap: guild_id is attacker-chosen on this public endpoint, so
// an unbounded Map is a memory-growth vector for the isolate.
// Evict expired entries first, then least-recently-used.
const CACHE_MAX_ENTRIES = 100;
const _cache = new Map(); // guild_id -> { at, body }

export function clearLeaderboardCache() {
  _cache.clear();
}

export function leaderboardCacheSize() {
  return _cache.size;
}

function cacheGet(guildId) {
  const hit = _cache.get(guildId);
  if (!hit) return null;
  if (Date.now() - hit.at >= CACHE_MS) {
    _cache.delete(guildId);
    return null;
  }
  // Refresh LRU order.
  _cache.delete(guildId);
  _cache.set(guildId, hit);
  return hit;
}

function cacheSet(guildId, body) {
  const now = Date.now();
  for (const [key, entry] of _cache) {
    if (now - entry.at >= CACHE_MS) _cache.delete(key);
  }
  _cache.delete(guildId);
  _cache.set(guildId, { at: now, body });
  while (_cache.size > CACHE_MAX_ENTRIES) {
    _cache.delete(_cache.keys().next().value);
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": status === 200 ? "public, max-age=60" : "no-store",
    },
  });
}

function rowToObj(columns, row) {
  const o = {};
  columns.forEach((c, i) => {
    o[c] = row[i];
  });
  return o;
}

async function ensureLevelsTable(env) {
  return ensureSchema(env, "levels", [
    {
      sql: `CREATE TABLE IF NOT EXISTS levels (
        guild_id TEXT,
        user_id TEXT,
        xp INTEGER DEFAULT 0,
        level INTEGER DEFAULT 1,
        count_67 INTEGER DEFAULT 0,
        updated_at INTEGER DEFAULT 0,
        PRIMARY KEY (guild_id, user_id)
      )`,
    },
  ], [
    "ALTER TABLE levels ADD COLUMN updated_at INTEGER DEFAULT 0",
  ]);
}

function defaultAvatarUrl(userId) {
  let idx = 0;
  try {
    idx = Number((BigInt(userId) >> 22n) % 6n);
  } catch (_) {
    idx = 0;
  }
  return `https://cdn.discordapp.com/embed/avatars/${idx}.png`;
}

function memberAvatarUrl(guildId, member) {
  const u = member.user || {};
  if (member.avatar && u.id) {
    return `https://cdn.discordapp.com/guilds/${guildId}/users/${u.id}/avatars/${member.avatar}.png?size=128`;
  }
  if (u.avatar && u.id) {
    return `https://cdn.discordapp.com/avatars/${u.id}/${u.avatar}.png?size=128`;
  }
  return defaultAvatarUrl(u.id || "0");
}

async function discordGet(env, path) {
  const token = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  if (!token) return null;
  try {
    const res = await fetch(`https://discord.com/api/v10${path}`, {
      headers: { Authorization: `Bot ${token}` },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  }
}

/** Resolve display name/avatar for the wanted ids, paging members. */
async function resolveMembers(env, guildId, wantIds) {
  const found = new Map();
  if (!wantIds.size) return found;
  const token = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  if (!token) return found;
  let after = "";
  for (let page = 0; page < 10 && found.size < wantIds.size; page++) {
    const members = await discordGet(
      env,
      `/guilds/${guildId}/members?limit=1000` + (after ? `&after=${after}` : "")
    );
    if (!Array.isArray(members) || !members.length) break;
    for (const m of members) {
      const u = m.user || {};
      if (!u.id || !wantIds.has(String(u.id))) continue;
      found.set(String(u.id), {
        name: m.nick || u.global_name || u.username || "Unknown user",
        avatar_url: memberAvatarUrl(guildId, m),
      });
    }
    if (members.length < 1000) break;
    after = String(members[members.length - 1]?.user?.id || "");
    if (!after) break;
  }
  return found;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const guildId = (new URL(request.url).searchParams.get("guild_id") || "").trim();
  if (!/^\d{17,20}$/.test(guildId)) return json({ error: "bad_guild_id" }, 400);

  const hit = cacheGet(guildId);
  if (hit) return json(hit.body);

  if (!tursoConfigured(env)) {
    return json({
      ok: true, guild_id: guildId, guild: null, entries: [], total: 0,
      role_rewards: [], updated_at: null, warning: "turso_not_configured",
    });
  }

  try {
    await ensureLevelsTable(env);
    await ensureLevelSchema(env);
    const [board, meta, rewards] = await tursoBatch(env, [
      {
        sql: `SELECT user_id, xp, level, count_67 FROM levels WHERE guild_id = ?
              ORDER BY level DESC, xp DESC, user_id ASC LIMIT ?`,
        args: [guildId, TOP],
      },
      {
        sql: `SELECT COUNT(*) AS total, MAX(updated_at) AS updated_at
              FROM levels WHERE guild_id = ?`,
        args: [guildId],
      },
      {
        sql: `SELECT level, role_id FROM level_roles WHERE guild_id = ?
              ORDER BY level ASC`,
        args: [guildId],
      },
    ]);

    const rawEntries = (board.rows || []).map((row) => rowToObj(board.columns, row));
    const metaRow = meta.rows && meta.rows[0] ? rowToObj(meta.columns, meta.rows[0]) : {};
    const rawRewards = (rewards.rows || []).map((row) => rowToObj(rewards.columns, row));

    // Bot writes epoch seconds, dashboard import writes ms; normalize.
    let updatedAt = parseInt(metaRow.updated_at, 10) || 0;
    if (updatedAt > 1e12) updatedAt = Math.floor(updatedAt / 1000);

    const [guild, roles, members] = await Promise.all([
      discordGet(env, `/guilds/${guildId}`),
      rawRewards.length ? discordGet(env, `/guilds/${guildId}/roles`) : Promise.resolve(null),
      resolveMembers(env, guildId, new Set(rawEntries.map((r) => String(r.user_id)))),
    ]);

    const roleById = new Map(
      (Array.isArray(roles) ? roles : []).map((r) => [String(r.id), r])
    );

    const entries = rawEntries.map((r, i) => {
      const level = Math.max(1, parseInt(r.level, 10) || 1);
      const xp = Math.max(0, parseInt(r.xp, 10) || 0);
      const who = members.get(String(r.user_id));
      return {
        rank: i + 1,
        user_id: String(r.user_id),
        name: who ? who.name : "Unknown user",
        avatar_url: who ? who.avatar_url : defaultAvatarUrl(r.user_id),
        level,
        xp,
        total_xp: totalXpOf(level, xp),
        count_67: Math.max(0, parseInt(r.count_67, 10) || 0),
      };
    });

    const body = {
      ok: true,
      guild_id: guildId,
      guild: guild
        ? {
            name: guild.name || null,
            icon_url: guild.icon
              ? `https://cdn.discordapp.com/icons/${guildId}/${guild.icon}.png?size=128`
              : null,
          }
        : null,
      entries,
      total: parseInt(metaRow.total, 10) || entries.length,
      role_rewards: rawRewards
        .map((r) => {
          const role = roleById.get(String(r.role_id));
          return {
            level: parseInt(r.level, 10) || 0,
            role_id: String(r.role_id),
            role_name: role ? role.name : null,
            color: role && role.color ? role.color : 0,
          };
        })
        .filter((r) => r.level >= 1),
      updated_at: updatedAt || null,
    };
    cacheSet(guildId, body);
    return json(body);
  } catch (e) {
    return json({ error: "leaderboard_read_failed" }, 500);
  }
}
