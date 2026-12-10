import { getCookie, openSession } from "../_lib/session.js";
import { userCanManageGuild } from "../_lib/guild-auth.js";
import {
  tursoConfigured,
  tursoBatch,
  tursoExecute,
  touchSyncMeta,
  readFeatureToggle,
  writeFeatureToggle,
  ensureFeatureTogglesSchema,
} from "../_lib/turso.js";

async function requireSession(request, env) {
  const raw = getCookie(request, "session");
  const session = await openSession(env.SESSION_SECRET || "", raw);
  if (!session || !session.id) return null;
  return session;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

const LOG_RULES_FREE_LIMIT = 3;
const LOG_RULE_EXTRA_PRICE = 5;
const LOG_KINDS = ["join_leave", "mute", "edit", "delete"];
const LOG_FEATURE = "log";

async function ensureLogRulesSchema(env) {
  await tursoBatch(env, [
    {
      sql:
        "CREATE TABLE IF NOT EXISTS log_rules (" +
        "id INTEGER PRIMARY KEY AUTOINCREMENT, " +
        "guild_id TEXT NOT NULL, " +
        "channel_id TEXT NOT NULL, " +
        "kinds TEXT DEFAULT '', " +
        "enabled INTEGER DEFAULT 1, " +
        "paid_until INTEGER DEFAULT 0, " +
        "created_at INTEGER DEFAULT 0, " +
        "updated_at INTEGER DEFAULT 0)",
    },
    {
      sql:
        "CREATE TABLE IF NOT EXISTS sync_meta (" +
        "scope TEXT NOT NULL, guild_id TEXT NOT NULL, " +
        "updated_at INTEGER NOT NULL, source TEXT, " +
        "PRIMARY KEY (scope, guild_id))",
    },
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
  ]);
  await ensureFeatureTogglesSchema(env);
}

async function fetchGuildTextChannels(env, guildId) {
  const botToken = (env.DISCORD_BOT_TOKEN || env.BOT_TOKEN || "").trim();
  if (!botToken) return null;
  const res = await fetch(
    "https://discord.com/api/v10/guilds/" + encodeURIComponent(guildId) + "/channels",
    { headers: { Authorization: "Bot " + botToken } }
  );
  if (!res.ok) return null;
  const list = await res.json().catch(() => null);
  if (!Array.isArray(list)) return null;
  return list.filter((c) => c.type === 0 || c.type === 5).map((c) => String(c.id));
}

async function readRules(env, gid) {
  const r = await tursoExecute(
    env,
    "SELECT id, channel_id, kinds, enabled, paid_until, created_at FROM log_rules WHERE guild_id = ? ORDER BY id ASC",
    [gid]
  );
  const cols = r.columns || [];
  const idx = (n) => cols.indexOf(n);
  return (r.rows || []).map((row) => ({
    id: Number(row[idx("id")] ?? 0) || 0,
    channel_id: String(row[idx("channel_id")] ?? ""),
    kinds: String(row[idx("kinds")] ?? "")
      .split(",")
      .map((k) => k.trim())
      .filter((k) => LOG_KINDS.includes(k)),
    enabled: Number(row[idx("enabled")] ?? 1) ? 1 : 0,
    paid_until: Number(row[idx("paid_until")] ?? 0) || 0,
    created_at: Number(row[idx("created_at")] ?? 0) || 0,
  }));
}

async function readBalance(env, gid) {
  try {
    const r = await tursoExecute(
      env,
      "SELECT price, claimers, balance FROM coin_prices WHERE guild_id = ?",
      [gid]
    );
    const cols = r.columns || [];
    const bi = cols.indexOf("balance");
    const row = (r.rows || [])[0];
    if (!row) return { balance: 0, unlimited: false };
    const b = Number(row[bi] ?? 0) || 0;
    return { balance: b < 0 ? 0 : b, unlimited: b < 0 };
  } catch (_) {
    return { balance: 0, unlimited: false };
  }
}

function normalizeKinds(list) {
  const out = [];
  for (const k of Array.isArray(list) ? list : []) {
    const s = String(k || "").trim();
    if (LOG_KINDS.includes(s) && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 1);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const guildId = (url.searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }

  if (!tursoConfigured(env)) {
    return json({
      ok: true,
      guild_id: guildId,
      enabled: 0,
      rules: [],
      balance: 0,
      unlimited: false,
      warning: "no_turso",
    });
  }

  try {
    await ensureLogRulesSchema(env);
    const rules = await readRules(env, guildId);
    const { balance, unlimited } = await readBalance(env, guildId);
    const enabled = await readFeatureToggle(env, guildId, LOG_FEATURE);
    return json({
      ok: true,
      guild_id: guildId,
      enabled,
      rules,
      free_limit: LOG_RULES_FREE_LIMIT,
      extra_price: LOG_RULE_EXTRA_PRICE,
      balance,
      unlimited,
    });
  } catch (e) {
    return json({ error: "turso_read_failed", message: String(e) }, 500);
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "bad_json" }, 400);
  }

  const guildId = String(body.guild_id || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);
  if (!(await userCanManageGuild(session.access_token, guildId))) {
    return json({ error: "forbidden" }, 403);
  }
  const action = String(body.action || "create").trim();

  if (!tursoConfigured(env)) {
    return json({ error: "no_turso", message: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing" }, 500);
  }

  try {
    await ensureLogRulesSchema(env);
    const gid = String(guildId);
    const now = Date.now();

    if (action === "save") {
      const en = body.enabled === true || body.enabled === 1 || body.enabled === "1" ? 1 : 0;

      const incoming = Array.isArray(body.rules) ? body.rules : [];
      const existing = await readRules(env, gid);
      const byId = new Map(existing.map((r) => [r.id, r]));
      const keepIds = new Set();
      const channels = await fetchGuildTextChannels(env, gid);
      if (!channels) {
        return json({
          error: "channels_unavailable",
          message: "Cannot verify guild channels (bot token missing or Discord fetch failed)",
        }, 500);
      }

      // 先全體驗證、再寫入：任一條 rule 的 channel 不合法就整批拒絕（400），
      // 此時尚未寫入任何資料。舊寫法先寫開關、再在迴圈中途 return 400，
      // 先前已寫入的 toggle/rules 又沒走到 touchSyncMeta → bot 永遠不會同步到。
      for (const raw of incoming) {
        const kinds = normalizeKinds(raw.kinds);
        if (!kinds.length) continue;
        const channel_id = String(raw.channel_id || "").trim();
        if (!/^\d{5,20}$/.test(channel_id) || !channels.includes(channel_id)) {
          return json({ error: "invalid_channel", message: "Invalid channel: " + channel_id }, 400);
        }
      }

      await writeFeatureToggle(env, gid, LOG_FEATURE, en);

      let payment_status = "ok";
      let rank = 0;

      for (const raw of incoming) {
        const kinds = normalizeKinds(raw.kinds);
        if (!kinds.length) continue;
        const channel_id = String(raw.channel_id || "").trim();
        if (!/^\d{5,20}$/.test(channel_id) || !channels.includes(channel_id)) {
          return json({ error: "invalid_channel", message: "Invalid channel: " + channel_id }, 400);
        }
        const ruleEnabled = raw.enabled === false || raw.enabled === 0 || raw.enabled === "0" ? 0 : 1;
        const rid = parseInt(raw.id, 10);
        rank += 1;

        if (Number.isFinite(rid) && rid > 0 && byId.has(rid)) {
          keepIds.add(rid);
          await tursoExecute(
            env,
            "UPDATE log_rules SET channel_id = ?, kinds = ?, enabled = ?, updated_at = ? WHERE id = ? AND guild_id = ?",
            [channel_id, kinds.join(","), ruleEnabled, now, rid, gid]
          );
        } else {
          const needsPayment = rank > LOG_RULES_FREE_LIMIT;
          const inserted = await tursoExecute(
            env,
            "INSERT INTO log_rules (guild_id, channel_id, kinds, enabled, paid_until, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
            [gid, channel_id, kinds.join(","), ruleEnabled, now, now]
          );
          let ruleId = 0;
          try {
            ruleId = Number(inserted?.lastInsertRowid ?? 0) || 0;
          } catch (_) {
            ruleId = 0;
          }
          if (!ruleId) {
            try {
              const rr = await tursoExecute(env, "SELECT MAX(id) FROM log_rules WHERE guild_id = ?", [gid]);
              ruleId = Number(rr.rows?.[0]?.[0] ?? 0) || 0;
            } catch (_) {}
          }
          if (needsPayment && ruleId) {
            await tursoExecute(
              env,
              "INSERT INTO coin_payments (guild_id, kind, amount, status, note, created_at, updated_at) " +
                "VALUES (?, 'log_rule_extra', ?, 'pending', ?, ?, ?)",
              [gid, LOG_RULE_EXTRA_PRICE, String(ruleId), now, now]
            );
            payment_status = "pending";
          }
        }
      }

      for (const old of existing) {
        if (!keepIds.has(old.id)) {
          await tursoExecute(env, "DELETE FROM log_rules WHERE id = ? AND guild_id = ?", [old.id, gid]);
        }
      }

      await touchSyncMeta(env, "log_rules", gid, "dashboard");
      await touchSyncMeta(env, "feature_toggles", gid, "dashboard");
      const rules = await readRules(env, gid);
      const { balance, unlimited } = await readBalance(env, gid);
      return json({
        ok: true,
        enabled: en,
        rules,
        payment_status,
        free_limit: LOG_RULES_FREE_LIMIT,
        extra_price: LOG_RULE_EXTRA_PRICE,
        balance,
        unlimited,
      });
    }

    if (action === "set_enabled") {
      const en = body.enabled === true || body.enabled === 1 || body.enabled === "1" ? 1 : 0;
      await writeFeatureToggle(env, gid, LOG_FEATURE, en);
      await touchSyncMeta(env, "log_rules", gid, "dashboard");
      await touchSyncMeta(env, "feature_toggles", gid, "dashboard");
      const rules = await readRules(env, gid);
      return json({ ok: true, enabled: en, rules });
    }

    return json({ error: "unknown_action", message: "Use action=save from the dashboard" }, 400);
  } catch (e) {
    return json({ error: "turso_write_failed", message: String(e) }, 500);
  }
}
