/**
 * 生圖佇列橋（OSLF 2026-12-24）：67+AI generate_image 工具經此
 * endpoint 把請求寫進 Cloudflare D1 `ai_image_queue`，Muse 端經
 * 同一 API 輪詢/claim/回寫結果，bot 輪詢取回。
 * 協定全文：docs/image-queue-bridge.md
 *
 * Auth: Authorization: Bearer <secret> matching
 * DASHBOARD_SYNC_SECRET (or HEARTBEAT_SECRET) — 同 dashboard-sync
 * 憑證路徑，bot 與 Muse 端共用。Bearer only，不收 query secret。
 *
 * 需要 Pages D1 binding 名稱 `DB`（Cloudflare 後台綁定）。
 * 未綁定回 503 {error:"d1_not_bound"}，不假裝成功。
 *
 * GET  /api/image-queue?id=<id>          → {ok,status,result_url,error}
 * GET  /api/image-queue?action=pending   → {ok,items:[{id,prompt,...}]}
 * GET  /api/image-queue?action=pending-count → {ok,pending:<n>}
 *   （唯一免 auth：只回 pending 數量，不回 prompt/id，供 Muse 端
 *    輕量腳本輪詢，有待處理才喚醒 agent，空佇列不燒額度）
 * POST {action:"create",id,prompt,guild_id,user_id}
 * POST {action:"claim",id}               → 原子 pending→claimed
 * POST {action:"complete",id,result_url} → claimed/pending→done
 * POST {action:"fail",id,error}          → claimed/pending→failed
 * POST {action:"expire",id}              → pending/claimed→expired
 */
import { timingSafeEqualStr } from "../_lib/session.js";

const MAX_PENDING = 3;
const PROMPT_MAX_CHARS = 2000;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function authorized(request, env) {
  const authHeader = request.headers.get("Authorization") || "";
  const bearer = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : "";
  const expected =
    (env.DASHBOARD_SYNC_SECRET || env.HEARTBEAT_SECRET || "").trim();
  return !!expected && timingSafeEqualStr(bearer, expected);
}

async function ensureTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ai_image_queue (
         id TEXT PRIMARY KEY,
         prompt TEXT NOT NULL,
         status TEXT NOT NULL DEFAULT 'pending',
         result_url TEXT,
         error TEXT,
         guild_id INTEGER,
         user_id INTEGER,
         created_at INTEGER NOT NULL,
         updated_at INTEGER NOT NULL
       )`
    )
    .run();
  await db
    .prepare(
      `CREATE INDEX IF NOT EXISTS idx_ai_image_queue_status
         ON ai_image_queue(status, created_at)`
    )
    .run();
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const action = url.searchParams.get("action");
  // pending-count 免 auth：只回數量，不洩 prompt/id/來源。
  if (action !== "pending-count" && !authorized(request, env)) {
    return json({ error: "unauthorized" }, 401);
  }
  if (!env.DB) return json({ error: "d1_not_bound" }, 503);
  try {
    await ensureTable(env.DB);
    if (action === "pending-count") {
      const row = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM ai_image_queue WHERE status = 'pending'`
      ).first();
      return json({ ok: true, pending: Number(row?.n ?? 0) });
    }
    if (action === "pending") {
      const { results } = await env.DB.prepare(
        `SELECT id, prompt, guild_id, user_id, created_at
           FROM ai_image_queue WHERE status = 'pending'
           ORDER BY created_at ASC LIMIT 5`
      ).all();
      return json({ ok: true, items: results || [] });
    }
    const id = url.searchParams.get("id") || "";
    if (!ID_RE.test(id)) return json({ error: "bad_id" }, 400);
    const row = await env.DB.prepare(
      `SELECT status, result_url, error FROM ai_image_queue WHERE id = ?`
    )
      .bind(id)
      .first();
    if (!row) return json({ error: "not_found" }, 404);
    return json({
      ok: true,
      status: row.status,
      result_url: row.result_url || null,
      error: row.error || null,
    });
  } catch (e) {
    return json({ error: "d1_error", message: String(e).slice(0, 200) }, 500);
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
  if (!env.DB) return json({ error: "d1_not_bound" }, 503);
  let body;
  try {
    body = await request.json();
  } catch (_) {
    return json({ error: "bad_json" }, 400);
  }
  const action = String(body?.action || "");
  const id = String(body?.id || "");
  if (!ID_RE.test(id)) return json({ error: "bad_id" }, 400);
  const now = nowSec();
  try {
    await ensureTable(env.DB);
    if (action === "create") {
      const prompt = String(body?.prompt || "").trim();
      if (!prompt || prompt.length > PROMPT_MAX_CHARS) {
        return json({ error: "bad_prompt" }, 400);
      }
      const active = await env.DB.prepare(
        `SELECT COUNT(*) AS n FROM ai_image_queue
           WHERE status IN ('pending', 'claimed')`
      ).first();
      if (active && Number(active.n) >= MAX_PENDING) {
        return json({ error: "queue_busy" }, 429);
      }
      await env.DB.prepare(
        `INSERT INTO ai_image_queue
           (id, prompt, status, guild_id, user_id, created_at, updated_at)
           VALUES (?, ?, 'pending', ?, ?, ?, ?)`
      )
        .bind(
          id,
          prompt,
          Number.isFinite(body?.guild_id) ? body.guild_id : null,
          Number.isFinite(body?.user_id) ? body.user_id : null,
          now,
          now
        )
        .run();
      // 順手清 7 天前的終態列，佇列表不無限長
      await env.DB.prepare(
        `DELETE FROM ai_image_queue
           WHERE status IN ('done', 'failed', 'expired')
             AND updated_at < ?`
      )
        .bind(now - 7 * 86400)
        .run();
      return json({ ok: true, status: "pending" });
    }
    if (action === "claim") {
      const res = await env.DB.prepare(
        `UPDATE ai_image_queue SET status = 'claimed', updated_at = ?
           WHERE id = ? AND status = 'pending'`
      )
        .bind(now, id)
        .run();
      const changed = res?.meta?.changes ?? 0;
      return json({ ok: changed > 0, claimed: changed > 0 });
    }
    if (action === "complete") {
      const resultUrl = String(body?.result_url || "").trim();
      if (!resultUrl.startsWith("https://") || resultUrl.length > 2048) {
        return json({ error: "bad_result_url" }, 400);
      }
      const res = await env.DB.prepare(
        `UPDATE ai_image_queue
            SET status = 'done', result_url = ?, error = NULL,
                updated_at = ?
           WHERE id = ? AND status IN ('pending', 'claimed')`
      )
        .bind(resultUrl, now, id)
        .run();
      return json({ ok: (res?.meta?.changes ?? 0) > 0 });
    }
    if (action === "fail") {
      const error = String(body?.error || "generation failed").slice(0, 500);
      const res = await env.DB.prepare(
        `UPDATE ai_image_queue
            SET status = 'failed', error = ?, updated_at = ?
           WHERE id = ? AND status IN ('pending', 'claimed')`
      )
        .bind(error, now, id)
        .run();
      return json({ ok: (res?.meta?.changes ?? 0) > 0 });
    }
    if (action === "expire") {
      const res = await env.DB.prepare(
        `UPDATE ai_image_queue SET status = 'expired', updated_at = ?
           WHERE id = ? AND status IN ('pending', 'claimed')`
      )
        .bind(now, id)
        .run();
      return json({ ok: (res?.meta?.changes ?? 0) > 0 });
    }
    return json({ error: "bad_action" }, 400);
  } catch (e) {
    return json({ error: "d1_error", message: String(e).slice(0, 200) }, 500);
  }
}
