# 67-bot 測試

所有測試都是獨立 script，直接執行即可，不需要 pytest / test runner。

## Python 測試（`tests/test_*.py`）

| 類型 | 說明 | 需求 |
|---|---|---|
| AST 抽取式（多數） | 從 `main.py` 抽出真實函式，在 fake globals 上執行 | 純標準庫，**不需安裝依賴** |
| Runtime 測試 |真的 import discord.py 跑 View/Modal | `pip install -r requirements.txt` |

需要真 discord.py 的檔案：`test_command_registration_runtime.py`、`test_games_views_runtime.py`。
其餘 `.py` 都是離線 AST 測試。

執行：

```bash
python3 -m py_compile main.py mod_cards.py migrate_to_turso.py
for t in tests/test_*.py; do python3 "$t" || exit 1; done
```

## Node 測試（`tests/*.mjs`）

**需 Node ≥ 22.13**（`node:sqlite` 內建可用；22.5–22.12 要加 `--experimental-sqlite`，Node 20 會報 `ERR_UNKNOWN_BUILTIN_MODULE`——那是環境問題不是程式錯）。

```bash
find site/functions -name '*.js' -exec node --check {} \;
for t in tests/*.mjs; do node "$t" || exit 1; done
```

## 測試 secret

`.mjs` 測試用的 `SESSION_SECRET` 必須 ≥ 32 字元（`session.js` 的 fail-closed
硬化會直接拒絕短 secret）。測試統一用
`"test-secret-0123456789abcdef0123456789abcdef"`。

## CI

`.github/workflows/ci.yml` 在每個 push/PR 跑兩個 job：
Python（語法檢查 + 全部 .py 測試）與 Node（JS 語法檢查 + 全部 .mjs 測試）。
若某個 runtime 測試在 CI 缺系統套件，用環境偵測 skip 並在這裡標注，不要靜默吞失敗。
