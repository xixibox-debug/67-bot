# 生圖佇列橋協定（67+AI generate_image）

OSLF 2026-12-24：沒有免費生圖 API，Muse 能生圖但工具綁在 agent
身上、雲端 VM 不能接 incoming 連線，所以走共用佇列。

```
Discord 使用者 ──明示要求生圖──▶ 67+AI generate_image 工具
  bot ──POST create──▶ 67.bot.cd/api/image-queue ──▶ Cloudflare D1
                                                        ai_image_queue
  Muse 端定時輪詢 pending → claim → 生圖 → 上傳圖片拿 https URL
  Muse ──POST complete(result_url)──▶ 同一 API ──▶ D1 status=done
  bot 輪詢 GET ?id=（5 秒一次、上限 600 秒）→ 下載圖片
  → 附在回答訊息最後一段（discord.File）
```

## 儲存與憑證

- D1 表 `ai_image_queue`，經 site API endpoint 中繼，bot 與 Muse
  端都不直連 D1。**啟用前置：Cloudflare Pages 後台綁 D1 binding，
  名稱必須是 `DB`**（未綁定 API 回 503 `d1_not_bound`，bot 工具
  回乾淨錯誤、不假裝成功）。表由 endpoint 首次呼叫自動建立。
- Auth：`Authorization: Bearer <secret>`，比對 site env
  `DASHBOARD_SYNC_SECRET`（或 `HEARTBEAT_SECRET`），同
  dashboard-sync 憑證路徑。bot 端讀自己的 env
  `DASHBOARD_SYNC_SECRET` 優先、退 `HEARTBEAT_SECRET`；
  Muse 端用同一把 secret。只走 Bearer header，不進 URL。
  唯一例外 `pending-count` 免 auth，只回數量。
- bot 端 endpoint 可用 env `IMAGE_QUEUE_URL` 覆寫，預設
  `https://67.bot.cd/api/image-queue`。

## 表結構

| 欄位 | 型別 | 說明 |
|---|---|---|
| id | TEXT PK | bot 產生的 32 hex 隨機 id |
| prompt | TEXT | 生圖描述（≤2000 字） |
| status | TEXT | pending → claimed → done / failed / expired |
| result_url | TEXT | done 時的圖片 https URL |
| error | TEXT | failed 時的錯誤訊息（≤500 字） |
| guild_id / user_id | INTEGER | 來源（DM 時 guild_id 為 null） |
| created_at / updated_at | INTEGER | epoch 秒 |

終態列（done/failed/expired）7 天後在 create 時順手刪除。

## API

除 `pending-count` 外全部需要 Bearer auth。回應 JSON，
`cache-control: no-store`。

| 請求 | 說明 |
|---|---|
| `POST {action:"create",id,prompt,guild_id,user_id}` | 建 pending；全域 pending+claimed ≥3 回 429 `queue_busy` |
| `GET ?id=<id>` | `{ok,status,result_url,error}`；查無 404 |
| `GET ?action=pending` | 最舊 5 筆 pending（Muse 輪詢用） |
| `GET ?action=pending-count` | **免 auth**，只回 `{ok,pending:<n>}`（不回 prompt/id）；D1 未綁回 503。供輕量腳本輪詢，有待處理才喚醒 agent |
| `POST {action:"claim",id}` | 原子 pending→claimed；`{ok,claimed}`，搶輸回 false |
| `POST {action:"complete",id,result_url}` | pending/claimed→done；result_url 必須 https |
| `POST {action:"fail",id,error}` | pending/claimed→failed |
| `POST {action:"expire",id}` | pending/claimed→expired（bot 逾時用） |

狀態機只往前：終態（done/failed/expired）不被後續
complete/fail/expire 覆寫（UPDATE 帶狀態條件）。

## bot 端行為

- 工具只在使用者明示要求生圖時由模型呼叫（prompt 規則）；
  每回合上限 1 張、同使用者冷卻 60 秒、全域佇列上限 3（API 端）。
- 圖片回合（使用者附圖）不提供工具，同 run_code。
- FLUX 主力（2026-12-26）：備援順序 FLUX-3 Klein
  `black-forest-labs/flux-3-image-klein`（極簡 payload
  prompt+steps=16+width/height，不送 cfg/guidance/samples/seed）
  → SDXL → SD3-medium → SDXL-Turbo → 本佇列；沿用
  `NVIDIA_API_KEY`，1024x1024，base64 JPEG 直接附件。
  flux.2-klein-4b 已下線移除；Qwen-Image 無 hosted endpoint
  （只有 downloadable 自架，2026-12-26 查證），不接。
- 輪詢 5 秒一次、上限 600 秒；逾時標 expired 並回模型明確錯誤，
  不卡死主回合。輪詢瞬斷（網路錯誤）不放棄，下一輪再查。
- done 後下載 result_url（https only、image content-type、
  ≤10MB）附在回答最後一段；下載失敗跳過附件、不炸交付。
- 主回合與 follow-up 都可用。

## Muse 端行為（輪詢者）

1. 輕量腳本定時 `GET ?action=pending-count`（免 auth、只回數量，
   空佇列不喚醒 agent、不燒額度）；`pending > 0` 才喚醒 agent
   `GET ?action=pending` 取明細。
2. 對每筆先 `claim`，搶到才生圖（避免重複生成燒額度）。
3. 生成後上傳圖片取得 https URL，`complete` 回寫；
   生成失敗 `fail` 回寫原因。
4. claimed 太久沒回寫的列由 bot 逾時標 expired，Muse 端
   complete 會因狀態條件不成立回 `{ok:false}`，丟棄即可。
