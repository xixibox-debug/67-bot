/**
 * Minimal Turso / libSQL HTTP client for Cloudflare Pages Functions.
 * Env: TURSO_DATABASE_URL (libsql:// or https://), TURSO_AUTH_TOKEN
 */

function toHttpUrl(url) {
  let u = String(url || "").trim();
  if (!u) return "";
  if (u.startsWith("libsql://")) u = "https://" + u.slice("libsql://".length);
  else if (u.startsWith("wss://")) u = "https://" + u.slice("wss://".length);
  else if (u.startsWith("ws://")) u = "http://" + u.slice("ws://".length);
  if (!u.includes("/v2/pipeline")) {
    u = u.replace(/\/$/, "") + "/v2/pipeline";
  }
  return u;
}

export function tursoConfigured(env) {
  return !!(env.TURSO_DATABASE_URL && env.TURSO_AUTH_TOKEN);
}

function arg(value) {
  if (value === null || value === undefined) {
    return { type: "null", value: null };
  }
  if (typeof value === "number") {
    if (Number.isInteger(value)) {
      return { type: "integer", value: String(value) };
    }
    return { type: "float", value: String(value) };
  }
  if (typeof value === "boolean") {
    return { type: "integer", value: value ? "1" : "0" };
  }
  return { type: "text", value: String(value) };
}

export async function tursoBatch(env, statements) {
  if (!tursoConfigured(env)) {
    throw new Error("turso_not_configured");
  }
  const url = toHttpUrl(env.TURSO_DATABASE_URL);
  const requests = statements.map((s) => ({
    type: "execute",
    stmt: {
      sql: s.sql,
      args: (s.args || []).map(arg),
    },
  }));
  requests.push({ type: "close" });

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + env.TURSO_AUTH_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ requests }),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg =
      body?.error || body?.message || JSON.stringify(body).slice(0, 300);
    throw new Error("turso_http_" + res.status + ": " + msg);
  }

  const results = [];
  const list = body.results || body.result || [];
  for (const item of list) {
    if (item.type === "error" || item.error) {
      throw new Error(
        "turso_stmt: " +
          (item.error?.message || item.message || JSON.stringify(item))
      );
    }
    const r = item.response?.result || item.result;
    if (!r) continue;
    const cols = (r.cols || r.columns || []).map((c) =>
      typeof c === "string" ? c : c.name || c.colnames || ""
    );
    const rowsRaw = r.rows || [];
    const rows = rowsRaw.map((row) => {
      if (!Array.isArray(row)) return row;
      return row.map((cell) => {
        if (cell && typeof cell === "object" && "value" in cell) {
          return cell.value;
        }
        return cell;
      });
    });
    results.push({ columns: cols, rows });
  }
  return results;
}

export async function tursoExecute(env, sql, args = []) {
  const results = await tursoBatch(env, [{ sql, args }]);
  return results[0] || { columns: [], rows: [] };
}

/**
 * Schema bootstrap without burning Cloudflare subrequests.
 *
 * The old pattern ran CREATEs in one pipeline, then one fetch per
 * "ALTER TABLE ... ADD COLUMN" (try/catch duplicate-column). Profile
 * alone had 14 ALTERs and its ensure ran 4-5x per POST, blowing the
 * free-plan 50-subrequest limit on save.
 *
 * ensureSchema instead:
 *  1. sends CREATEs + PRAGMA table_info for every ALTER target table in
 *     ONE pipeline (statements run sequentially, so PRAGMA sees the
 *     just-created tables),
 *  2. sends only the genuinely missing columns' ALTERs in one more
 *     pipeline (steady state: zero ALTERs, so exactly 1 subrequest),
 *  3. memoizes per isolate + database URL, so repeat ensure calls in
 *     the same invocation (and later invocations on a warm isolate)
 *     cost 0 subrequests. A failed ensure is evicted, never cached.
 *
 * First-run bootstrap is unchanged: fresh DBs get the CREATEs, old
 * DBs get exactly the columns they are missing. If two isolates race
 * to add the same column, the loser re-checks PRAGMA and succeeds
 * once the column exists (the old code swallowed duplicate-column
 * errors the same way).
 */
const _ensureCache = new Map();

export function clearEnsureSchemaCache() {
  _ensureCache.clear();
}

function _alterTarget(sql) {
  const m = String(sql).match(
    /ALTER\s+TABLE\s+["'`]?(\w+)["'`]?\s+ADD\s+COLUMN\s+["'`]?(\w+)["'`]?/i
  );
  return m ? { table: m[1], column: m[2], sql } : null;
}

async function _pragmaColumns(env, tables) {
  const results = await tursoBatch(
    env,
    tables.map((t) => ({ sql: `PRAGMA table_info(${t})` }))
  );
  const byTable = new Map();
  tables.forEach((t, i) => {
    const cols = new Set();
    for (const row of results[i]?.rows || []) {
      const name = Array.isArray(row) ? row[1] : row?.name;
      if (name) cols.add(String(name));
    }
    byTable.set(t, cols);
  });
  return byTable;
}

export function ensureSchema(env, key, creates, alterSqls = [], after = null) {
  const cacheKey = `${env.TURSO_DATABASE_URL || ""}|${key}`;
  let pending = _ensureCache.get(cacheKey);
  if (pending) return pending;
  pending = (async () => {
    const alters = alterSqls.map(_alterTarget).filter(Boolean);
    const tables = [...new Set(alters.map((a) => a.table))];
    const first = await tursoBatch(env, [
      ...creates.map((c) => (typeof c === "string" ? { sql: c } : c)),
      ...tables.map((t) => ({ sql: `PRAGMA table_info(${t})` })),
    ]);
    if (!alters.length) {
      if (after) await after();
      return;
    }
    const byTable = new Map();
    tables.forEach((t, i) => {
      const cols = new Set();
      for (const row of first[creates.length + i]?.rows || []) {
        const name = Array.isArray(row) ? row[1] : row?.name;
        if (name) cols.add(String(name));
      }
      byTable.set(t, cols);
    });
    const missing = alters.filter((a) => !byTable.get(a.table)?.has(a.column));
    if (!missing.length) {
      if (after) await after();
      return;
    }
    try {
      await tursoBatch(env, missing.map((a) => ({ sql: a.sql })));
    } catch (e) {
      // Another isolate may have added the column(s) concurrently;
      // succeed if everything is present now, else surface the error.
      const now = await _pragmaColumns(env, tables);
      const still = missing.filter((a) => !now.get(a.table)?.has(a.column));
      if (still.length) throw e;
    }
    if (after) await after();
  })();
  _ensureCache.set(cacheKey, pending);
  pending.catch(() => {
    if (_ensureCache.get(cacheKey) === pending) _ensureCache.delete(cacheKey);
  });
  return pending;
}

export async function ensureLevelSchema(env) {
  return ensureSchema(env, "level", [
    {
      sql: `CREATE TABLE IF NOT EXISTS levelup (
        guild_id TEXT PRIMARY KEY,
        channel_id TEXT,
        message TEXT,
        reply_mode INTEGER DEFAULT 0,
        admin_xp_per_level INTEGER DEFAULT 500,
        enabled INTEGER DEFAULT 0,
        message_components TEXT
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS level_roles (
        guild_id TEXT,
        level INTEGER,
        role_id TEXT,
        PRIMARY KEY (guild_id, level)
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS sync_meta (
        scope TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT,
        PRIMARY KEY (scope, guild_id)
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS feature_toggles (
        guild_id TEXT NOT NULL,
        feature TEXT NOT NULL,
        enabled INTEGER DEFAULT 0,
        PRIMARY KEY (guild_id, feature)
      )`,
    },
  ], [
    "ALTER TABLE levelup ADD COLUMN enabled INTEGER DEFAULT 0",
    "ALTER TABLE levelup ADD COLUMN message_components TEXT",
  ]);
}

export async function ensureStreaksSchema(env) {
  return ensureSchema(env, "streaks", [
    {
      sql: `CREATE TABLE IF NOT EXISTS streaks_settings (
        guild_id TEXT PRIMARY KEY,
        messages_needed INTEGER DEFAULT 20,
        notify_channel_id TEXT,
        nick_threshold INTEGER DEFAULT 3,
        nick_emoji TEXT DEFAULT '🔥',
        notify_message TEXT,
        notify_components TEXT,
        enabled INTEGER DEFAULT 0,
        timezone_offset INTEGER DEFAULT 0
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS streaks_roles (
        guild_id TEXT,
        streak_count INTEGER,
        role_id TEXT,
        PRIMARY KEY (guild_id, streak_count)
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS sync_meta (
        scope TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT,
        PRIMARY KEY (scope, guild_id)
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS feature_toggles (
        guild_id TEXT NOT NULL,
        feature TEXT NOT NULL,
        enabled INTEGER DEFAULT 0,
        PRIMARY KEY (guild_id, feature)
      )`,
    },
  ], [
    "ALTER TABLE streaks_settings ADD COLUMN notify_message TEXT",
    "ALTER TABLE streaks_settings ADD COLUMN notify_components TEXT",
    "ALTER TABLE streaks_settings ADD COLUMN enabled INTEGER DEFAULT 0",
    "ALTER TABLE streaks_settings ADD COLUMN timezone_offset INTEGER DEFAULT 0",
  ]);
}
/** Welcome / goodbye — aligned with bot main.py welcome + welcome_roles. */
export async function ensureWelcomeSchema(env) {
  return ensureSchema(env, "welcome", [
    {
      sql: `CREATE TABLE IF NOT EXISTS welcome (
        guild_id TEXT PRIMARY KEY,
        channel_id TEXT,
        w_title TEXT,
        w_desc TEXT,
        g_title TEXT,
        g_desc TEXT,
        updated_at INTEGER DEFAULT 0
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS welcome_roles (
        guild_id TEXT NOT NULL,
        role_id TEXT NOT NULL,
        PRIMARY KEY (guild_id, role_id)
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS sync_meta (
        scope TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT,
        PRIMARY KEY (scope, guild_id)
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS feature_toggles (
        guild_id TEXT NOT NULL,
        feature TEXT NOT NULL,
        enabled INTEGER DEFAULT 0,
        PRIMARY KEY (guild_id, feature)
      )`,
    },
  ], [
    "ALTER TABLE welcome ADD COLUMN updated_at INTEGER DEFAULT 0",
  ]);
}
/** Auto-ban — aligned with bot auto_ban_settings (single ban channel + optional notify). */
export async function ensureAutoBanSchema(env) {
  return ensureSchema(env, "auto-ban", [
    {
      sql: `CREATE TABLE IF NOT EXISTS auto_ban_settings (
        guild_id TEXT PRIMARY KEY,
        enabled INTEGER DEFAULT 0,
        ban_channel_id TEXT,
        notify_channel_id TEXT,
        set_by TEXT,
        updated_at TEXT
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS sync_meta (
        scope TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT,
        PRIMARY KEY (scope, guild_id)
      )`,
    },
  ], [
    "ALTER TABLE auto_ban_settings ADD COLUMN enabled INTEGER DEFAULT 0",
    "ALTER TABLE auto_ban_settings ADD COLUMN ban_channel_id TEXT",
    "ALTER TABLE auto_ban_settings ADD COLUMN notify_channel_id TEXT",
    "ALTER TABLE auto_ban_settings ADD COLUMN set_by TEXT",
    "ALTER TABLE auto_ban_settings ADD COLUMN updated_at TEXT",
    "ALTER TABLE sync_meta ADD COLUMN source TEXT",
  ]);
}
/** Customize profile — aligned with bot guild_bot_profile (+ AI persona). */
export async function ensureGuildBotProfileSchema(env) {
  return ensureSchema(env, "guild-bot-profile", [
    {
      sql: `CREATE TABLE IF NOT EXISTS guild_bot_profile (
        guild_id TEXT PRIMARY KEY,
        nick TEXT,
        bio TEXT,
        font_id INTEGER DEFAULT 11,
        effect_id INTEGER DEFAULT 1,
        colors_json TEXT DEFAULT '[]',
        enabled INTEGER DEFAULT 0,
        updated_at TEXT,
        updated_by TEXT,
        ai_persona TEXT,
        level_bg_url TEXT DEFAULT '',
        level_watermark INTEGER DEFAULT 1,
        level_accent TEXT DEFAULT '',
        level_board_bg_url TEXT DEFAULT '',
        avatar_url TEXT DEFAULT '',
        banner_url TEXT DEFAULT ''
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS paid_features (
        guild_id TEXT,
        feature TEXT,
        expires_at INTEGER DEFAULT 0,
        PRIMARY KEY (guild_id, feature)
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS sync_meta (
        scope TEXT NOT NULL,
        guild_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT,
        PRIMARY KEY (scope, guild_id)
      )`,
    },
  ], [
    "ALTER TABLE guild_bot_profile ADD COLUMN nick TEXT",
    "ALTER TABLE guild_bot_profile ADD COLUMN bio TEXT",
    "ALTER TABLE guild_bot_profile ADD COLUMN font_id INTEGER DEFAULT 11",
    "ALTER TABLE guild_bot_profile ADD COLUMN effect_id INTEGER DEFAULT 1",
    "ALTER TABLE guild_bot_profile ADD COLUMN colors_json TEXT DEFAULT '[]'",
    "ALTER TABLE guild_bot_profile ADD COLUMN enabled INTEGER DEFAULT 0",
    "ALTER TABLE guild_bot_profile ADD COLUMN updated_at TEXT",
    "ALTER TABLE guild_bot_profile ADD COLUMN updated_by TEXT",
    "ALTER TABLE guild_bot_profile ADD COLUMN ai_persona TEXT",
    "ALTER TABLE guild_bot_profile ADD COLUMN level_bg_url TEXT DEFAULT ''",
    "ALTER TABLE guild_bot_profile ADD COLUMN level_watermark INTEGER DEFAULT 1",
    "ALTER TABLE guild_bot_profile ADD COLUMN level_accent TEXT DEFAULT ''",
    "ALTER TABLE guild_bot_profile ADD COLUMN level_board_bg_url TEXT DEFAULT ''",
    "ALTER TABLE guild_bot_profile ADD COLUMN avatar_url TEXT DEFAULT ''",
    "ALTER TABLE guild_bot_profile ADD COLUMN banner_url TEXT DEFAULT ''",
    "ALTER TABLE paid_features ADD COLUMN expires_at INTEGER DEFAULT 0",
  ]);
}
/** sync_meta touch as a statement, so callers can fold it into an
 * existing tursoBatch instead of spending a separate subrequest. */
export function syncMetaStatement(scope, guildId, source, now = Date.now()) {
  return {
    sql: `INSERT INTO sync_meta (scope, guild_id, updated_at, source)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(scope, guild_id) DO UPDATE SET
       updated_at = excluded.updated_at,
       source = excluded.source`,
    args: [scope, String(guildId), now, source || "dashboard"],
  };
}

export async function touchSyncMeta(env, scope, guildId, source) {
  const now = Date.now();
  const stmt = syncMetaStatement(scope, guildId, source, now);
  await tursoExecute(env, stmt.sql, stmt.args);
  return now;
}

/** feature_toggles — same table the bot uses for /settings switches. */
export async function ensureFeatureTogglesSchema(env) {
  return ensureSchema(env, "feature-toggles", [
    {
      sql: `CREATE TABLE IF NOT EXISTS feature_toggles (
        guild_id TEXT NOT NULL,
        feature TEXT NOT NULL,
        enabled INTEGER DEFAULT 0,
        PRIMARY KEY (guild_id, feature)
      )`,
    },
  ]);
}
/**
 * No row → defaultValue (0 unless caller says otherwise; matches bot
 * is_feature_enabled). Default-on features (autoreply67, ai67) pass 1 so the
 * dashboard shows the same state the bot actually runs with.
 */
export async function readFeatureToggle(env, guildId, feature, defaultValue = 0) {
  await ensureFeatureTogglesSchema(env);
  const r = await tursoExecute(
    env,
    "SELECT enabled FROM feature_toggles WHERE guild_id = ? AND feature = ?",
    [String(guildId), String(feature)]
  );
  if (!r.rows || !r.rows[0]) return defaultValue ? 1 : 0;
  const cols = r.columns || [];
  const row = r.rows[0];
  let en;
  if (Array.isArray(row)) {
    const i = cols.indexOf("enabled");
    en = i >= 0 ? row[i] : row[0];
  } else {
    en = row.enabled;
  }
  return en === false || en === 0 || en === "0" ? 0 : 1;
}

/** feature_toggles write as a statement (see syncMetaStatement). */
export function featureToggleStatement(guildId, feature, enabled) {
  return {
    sql: `INSERT INTO feature_toggles (guild_id, feature, enabled)
     VALUES (?, ?, ?)
     ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled`,
    args: [String(guildId), String(feature), enabled ? 1 : 0],
  };
}

export async function writeFeatureToggle(env, guildId, feature, enabled) {
  await ensureFeatureTogglesSchema(env);
  const en = enabled ? 1 : 0;
  const stmt = featureToggleStatement(guildId, feature, enabled);
  await tursoExecute(env, stmt.sql, stmt.args);
  return en;
}

/** sync_meta version for snapshot-save guards (0 = never touched). */
export async function readSyncVersion(env, scope, guildId) {
  try {
    const r = await tursoExecute(
      env,
      "SELECT updated_at FROM sync_meta WHERE scope = ? AND guild_id = ?",
      [String(scope), String(guildId)]
    );
    const row = (r.rows || [])[0];
    if (!row) return 0;
    const cols = r.columns || [];
    const i = cols.indexOf("updated_at");
    const v = Array.isArray(row) ? row[i >= 0 ? i : 0] : row.updated_at;
    return Number(v) || 0;
  } catch (_) {
    return 0;
  }
}

const SYNC_META_DDL = `CREATE TABLE IF NOT EXISTS sync_meta (
  scope TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  source TEXT,
  PRIMARY KEY (scope, guild_id)
)`;

/**
 * 67+AI — aligned with bot: master switch is feature_toggles 'ai67'
 * (no row = ON, bot is_ai_enabled); only_selected/channel_id live in
 * ai_settings. The enabled column mirrors the toggle for readability;
 * the bot's generic pull selects only its local columns and ignores it.
 */
export async function ensureAiSettingsSchema(env) {
  return ensureSchema(env, "ai-settings", [
    {
      sql: `CREATE TABLE IF NOT EXISTS ai_settings (
        guild_id TEXT PRIMARY KEY,
        enabled INTEGER DEFAULT 1,
        only_selected INTEGER DEFAULT 0,
        channel_id TEXT
      )`,
    },
    { sql: SYNC_META_DDL },
    { sql: `CREATE TABLE IF NOT EXISTS feature_toggles (
        guild_id TEXT NOT NULL,
        feature TEXT NOT NULL,
        enabled INTEGER DEFAULT 0,
        PRIMARY KEY (guild_id, feature)
      )` },
  ], [
    "ALTER TABLE ai_settings ADD COLUMN enabled INTEGER DEFAULT 1",
    "ALTER TABLE ai_settings ADD COLUMN only_selected INTEGER DEFAULT 0",
    "ALTER TABLE ai_settings ADD COLUMN channel_id TEXT",
  ]);
}
/** Warn — aligned with bot warn_settings / warns (stats read from warns). */
export async function ensureWarnSchema(env) {
  return ensureSchema(env, "warn", [
    {
      sql: `CREATE TABLE IF NOT EXISTS warn_settings (
        guild_id TEXT PRIMARY KEY,
        dashboard_enabled INTEGER DEFAULT 1,
        reply_allowed INTEGER DEFAULT 1,
        reply_channel_id TEXT
      )`,
    },
    {
      sql: `CREATE TABLE IF NOT EXISTS warns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        warner_id TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        dm_message_id TEXT,
        reply_text TEXT,
        reply_at TEXT
      )`,
    },
    { sql: SYNC_META_DDL },
  ], [
    "ALTER TABLE warn_settings ADD COLUMN dashboard_enabled INTEGER DEFAULT 1",
    "ALTER TABLE warn_settings ADD COLUMN reply_allowed INTEGER DEFAULT 1",
    "ALTER TABLE warn_settings ADD COLUMN reply_channel_id TEXT",
  ]);
}
