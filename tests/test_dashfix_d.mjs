// Dashfix D dashboard 測試：Time Message tz canonical（announcements.tz）
// 直接從 time-messages.js 抽出遷移 SQL 字面值，在 in-memory SQLite 實跑，
// 確認舊 meta 值遷移、bot 已改的非 0 tz 不被 stale meta 蓋掉。
// Run: node tests/test_dashfix_d.mjs
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const js = fs.readFileSync(
  path.join(root, "site/functions/api/time-messages.js"),
  "utf8"
);

// 抽出某段 tursoExecute(env, "..." + "...") 的 SQL（串接字面值）
function extractSql(marker) {
  const start = js.indexOf(marker);
  assert.ok(start >= 0, "marker not found: " + marker);
  // SQL 字面值可能在 tursoExecute(...); 或 batch 物件 { sql: "..." + ... } 內
  const batchEnd = js.slice(start).search(/",\s*\n\s*\}/);
  const ends = [js.indexOf(");", start), batchEnd >= 0 ? start + batchEnd + 1 : -1].filter((i) => i >= 0);
  const end = Math.min(...ends);
  const segment = js.slice(start, end);
  const parts = [...segment.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  return parts.join("");
}

const migrateSql = extractSql('"UPDATE announcements SET tz');
const cleanupSql = extractSql('"DELETE FROM time_message_meta WHERE announcement_id IN');
assert.ok(migrateSql.includes("time_message_meta"));
assert.ok(cleanupSql.includes("announcements"));

function scenario(annTz, metaTz) {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE announcements (id INTEGER PRIMARY KEY, time TEXT, message TEXT, channel_id TEXT, tz INTEGER);" +
      "CREATE TABLE time_message_meta (announcement_id INTEGER PRIMARY KEY, guild_id TEXT, tz TEXT);"
  );
  db.prepare(
    "INSERT INTO announcements (id, time, message, channel_id, tz) VALUES (1, '00:00', 'hi', '222', ?)"
  ).run(annTz);
  if (metaTz !== null) {
    db.prepare(
      "INSERT INTO time_message_meta (announcement_id, guild_id, tz) VALUES (1, '111', ?)"
    ).run(metaTz);
  }
  db.exec(migrateSql);
  db.exec(cleanupSql);
  const tz = db.prepare("SELECT tz FROM announcements WHERE id = 1").get().tz;
  const metaCount = db
    .prepare("SELECT COUNT(*) AS c FROM time_message_meta")
    .get().c;
  db.close();
  return { tz, metaCount };
}

// 舊 dashboard 列：tz 未遷移（NULL）+ meta=8 → canonical 變 8（00:00 UTC = 08:00 UTC+8，不位移）
assert.deepStrictEqual(scenario(null, "8"), { tz: 8, metaCount: 0 });
// 舊表補欄預設 0 + meta=8 → 仍以 meta 遷移
assert.deepStrictEqual(scenario(0, "8"), { tz: 8, metaCount: 0 });
// bot 面板已改成非 0（9），stale meta=8 不回蓋
assert.deepStrictEqual(scenario(9, "8"), { tz: 9, metaCount: 0 });
// 真 UTC+0
assert.deepStrictEqual(scenario(0, "0"), { tz: 0, metaCount: 0 });
assert.deepStrictEqual(scenario(null, "0"), { tz: 0, metaCount: 0 });
// 無 meta 的 bot 列不動
assert.deepStrictEqual(scenario(8, null), { tz: 8, metaCount: 0 });

// POST/GET 只讀寫 canonical，不再寫 meta
// New rows omit id (AUTOINCREMENT assigns it atomically; the old
// MAX(id)+1 allocation was a TOCTOU cross-guild overwrite), and
// existing rows update by id. tz still written canonical.
assert.ok(
  js.includes("INSERT INTO announcements (time, message, channel_id, tz)")
);
assert.ok(js.includes("UPDATE announcements SET time = ?, message = ?, channel_id = ?, tz = ? WHERE id = ?"));
assert.ok(!js.includes("COALESCE(MAX(id)"));
assert.ok(
  js.includes("SELECT id, time, message, channel_id, tz FROM announcements")
);
assert.ok(!js.includes("INSERT INTO time_message_meta"));
assert.ok(!js.includes("metaUpsert"));

// economy ensure 帶 inert max_bet，避免 dashboard 先建表讓 bot pull 整表失敗
const eco = fs.readFileSync(
  path.join(root, "site/functions/api/economy.js"),
  "utf8"
);
assert.ok(eco.includes("max_bet INTEGER DEFAULT 1000"));
assert.ok(
  eco.includes("ALTER TABLE economy_games ADD COLUMN max_bet INTEGER DEFAULT 1000")
);

console.log("test_dashfix_d.mjs: all ok");
