import { getCookie, openSession } from "../_lib/session.js";
import {
  tursoConfigured,
  tursoBatch,
  tursoExecute,
  touchSyncMeta,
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

/**
 * Log rules — aligned with bot main.py:
 * - log_rules: 每條 rule = 一個發送頻道 + 一組種類（join_leave / mute / edit / delete）
 * - bot 事件只讀本地（fastpull scope "log_rules" 拉回），官網是唯一設定寫入端
 * - 每服前 3 條免費；第 4 條起每月 5 Server Coin：
 *   建立 rule 時寫 coin_payments(kind='log_rule_extra', note=rule id, status='pending')
 *   + sync_meta(scope='log_rules') → bot fastpull 扣款開通；錢不夠 bot 自動取消該 rule
 * - 到期續約由 bot 自動處理（有錢續、沒錢刪 rule）
 */
const LOG_RULES_FREE_LIMIT = 3;
const LOG_RULE_EXTRA_PRICE = 5;
const LOG_KINDS = ["join_leave", "mute", "edit", "delete"];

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
}

/** Text channels (type 0 / 5) of the guild via bot token. Returns null on failure. */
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
  return out;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const session = await requireSession(request, env);
  if (!session) return json({ error: "unauthorized" }, 401);

  const url = new URL(request.url);
  const guildId = (url.searchParams.get("guild_id") || "").trim();
  if (!guildId) return json({ error: "missing_guild_id" }, 400);

  if (!tursoConfigured(env)) {
    return json({ ok: true, guild_id: guildId, rules: [], balance: 0, unlimited: false, warning: "no_turso" });
  }

  try {
    await ensureLogRulesSchema(env);
    const rules = await readRules(env, guildId);
    const { balance, unlimited } = await readBalance(env, guildId);
    return json({
      ok: true,
      guild_id: guildId,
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
  const action = String(body.action || "create").trim();

  if (!tursoConfigured(env)) {
    return json({ error: "no_turso", message: "TURSO_DATABASE_URL / TURSO_AUTH_TOKEN missing" }, 500);
  }

  try {
    await ensureLogRulesSchema(env);
    const gid = String(guildId);
    const now = Date.now();

    if (action === "delete") {
      const rid = parseInt(body.rule_id, 10);
      if (!Number.isFinite(rid) || rid <= 0) return json({ error: "bad_rule_id" }, 400);
      await tursoExecute(env, "DELETE FROM log_rules WHERE id = ? AND guild_id = ?", [rid, gid]);
      await touchSyncMeta(env, "log_rules", gid, "dashboard");
      const rules = await readRules(env, gid);
      return json({ ok: true, rules });
    }

    if (action === "toggle") {
      const rid = parseInt(body.rule_id, 10);
      if (!Number.isFinite(rid) || rid <= 0) return json({ error: "bad_rule_id" }, 400);
      const rules = await readRules(env, gid);
      const rule = rules.find((r) => r.id === rid);
      if (!rule) return json({ error: "rule_not_found" }, 404);
      const next = rule.enabled ? 0 : 1;
      await tursoExecute(env, "UPDATE log_rules SET enabled = ?, updated_at = ? WHERE id = ? AND guild_id = ?", [
        next,
        now,
        rid,
        gid,
      ]);
      await touchSyncMeta(env, "log_rules", gid, "dashboard");
      const fresh = await readRules(env, gid);
      return json({ ok: true, rules: fresh });
    }

    if (action === "update") {
      const rid = parseInt(body.rule_id, 10);
      if (!Number.isFinite(rid) || rid <= 0) return json({ error: "bad_rule_id" }, 400);
      const incoming = body.rule && typeof body.rule === "object" ? body.rule : {};
      const kinds = normalizeKinds(incoming.kinds);
      if (!kinds.length) return json({ error: "no_kinds", message: "Pick at least one kind" }, 400);
      const channel_id = String(incoming.channel_id || "").trim();
      if (channel_id && !/^\d{5,20}$/.test(channel_id)) {
        return json({ error: "invalid_channel", message: "Bad channel id" }, 400);
      }
      if (channel_id) {
        const channels = await fetchGuildTextChannels(env, gid);
        if (!channels) return json({ error: "channels_unavailable", message: "Cannot verify guild channels" }, 500);
        if (!channels.includes(channel_id)) return json({ error: "invalid_channel", message: "Channel not in this guild" }, 400);
      }
      await tursoExecute(
        env,
        "UPDATE log_rules SET channel_id = COALESCE(NULLIF(?, ''), channel_id), kinds = ?, updated_at = ? WHERE id = ? AND guild_id = ?",
        [channel_id, kinds.join(","), now, rid, gid]
      );
      await touchSyncMeta(env, "log_rules", gid, "dashboard");
      const rules = await readRules(env, gid);
      return json({ ok: true, rules });
    }

    // action === "create"
    const incoming = body.rule && typeof body.rule === "object" ? body.rule : body;
    const kinds = normalizeKinds(incoming.kinds);
    if (!kinds.length) return json({ error: "no_kinds", message: "Pick at least one kind" }, 400);
    const channel_id = String(incoming.channel_id || "").trim();
    if (!/^\d{5,20}$/.test(channel_id)) return json({ error: "invalid_channel", message: "Pick a channel" }, 400);
    const channels = await fetchGuildTextChannels(env, gid);
    if (!channels) {
      return json({ error: "channels_unavailable", message: "Cannot verify guild channels (bot token missing or Discord fetch failed)" }, 500);
    }
    if (!channels.includes(channel_id)) {
      return json({ error: "invalid_channel", message: "Channel not in this guild: " + channel_id }, 400);
    }

    const existing = await readRules(env, gid);
    const rank = existing.length + 1;
    const needsPayment = rank > LOG_RULES_FREE_LIMIT;

    const inserted = await tursoExecute(
      env,
      "INSERT INTO log_rules (guild_id, channel_id, kinds, enabled, paid_until, created_at, updated_at) VALUES (?, ?, ?, 1, 0, ?, ?)",
      [gid, channel_id, kinds.join(","), now, now]
    );
    let ruleId = 0;
    try {
      ruleId = Number(inserted?.lastInsertRowid ?? 0) || 0;
    } catch (_) {
      ruleId = 0;
    }
    if (!ruleId) {
      // lastInsertRowid 不支援時用最大 id
      try {
        const rr = await tursoExecute(env, "SELECT MAX(id) FROM log_rules WHERE guild_id = ?", [gid]);
        ruleId = Number(rr.rows?.[0]?.[0] ?? 0) || 0;
      } catch (_) {
        ruleId = 0;
      }
    }

    let payment_status = "free";
    if (needsPayment && ruleId) {
      // 第 4+ 條：排扣款佇列，bot 扣 5 Server Coin / 30 天開通；錢不夠會自動取消這條 rule
      await tursoExecute(
        env,
        "INSERT INTO coin_payments (guild_id, kind, amount, status, note, created_at, updated_at) " +
          "VALUES (?, 'log_rule_extra', ?, 'pending', ?, ?, ?)",
        [gid, LOG_RULE_EXTRA_PRICE, String(ruleId), now, now]
      );
      payment_status = "pending";
    }
    await touchSyncMeta(env, "log_rules", gid, "dashboard");

    const rules = await readRules(env, gid);
    const { balance, unlimited } = await readBalance(env, gid);
    return json({
      ok: true,
      guild_id: gid,
      rules,
      rule_id: ruleId,
      rank,
      needs_payment: needsPayment,
      payment_status,
      extra_price: LOG_RULE_EXTRA_PRICE,
      balance,
      unlimited,
      updated_by: String(session.id),
    });
  } catch (e) {
    return json({ error: "turso_write_failed", message: String(e) }, 500);
  }
}
