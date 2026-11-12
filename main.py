from dotenv import load_dotenv
load_dotenv()

import discord
from discord.ext import commands, tasks
from discord import app_commands, ui
import datetime
import logging
import os
import random
try:
    import wavelink
    WAVELINK_OK = True
except Exception as _wl_err:
    wavelink = None  # type: ignore
    WAVELINK_OK = False
    # logger 若尚未建立，可先不 log；或在 logger = ... 之後再 warning
import re
import json
import sqlite3
import aiohttp
import asyncio
import time  
from typing import Optional
from openai import AsyncOpenAI 

# =================================================================
# ⚙️ 1. GLOBAL BOT CONFIGURATIONS (全局設定)
# =================================================================
WATCHING_STATUSES = [
    "67",
    "/settings is outdated",
    "Your server is burning down?",
    "Someone need a auto mute",
    "Devs are delaying 67+AI (3) again",
    "Lonely afking...",
    "Why there is Never Gonna Give u Up again?"
]

DB_PATH = os.getenv("DATABASE_PATH", "data/bot.db")
if os.path.dirname(DB_PATH):
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)

def db_connect() -> sqlite3.Connection:
    """所有 SQLite 讀寫都走這裡，避免 database is locked 立刻失敗。"""
    conn = sqlite3.connect(DB_PATH, timeout=30.0)
    try:
        conn.execute("PRAGMA busy_timeout=30000")  # 毫秒，等鎖最多 30 秒
        conn.execute("PRAGMA journal_mode=WAL")
    except Exception:
        pass
    return conn

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("SixSevenBot")

# ===== Turso（可選；沒設就不連，不影響啟動）=====
TURSO_URL = (os.getenv("TURSO_DATABASE_URL") or "").strip()
TURSO_TOKEN = (os.getenv("TURSO_AUTH_TOKEN") or "").strip()
try:
    TURSO_SYNC_INTERVAL_SEC = max(60, int(os.getenv("TURSO_SYNC_INTERVAL_SEC", "600")))
except ValueError:
    TURSO_SYNC_INTERVAL_SEC = 600

# Auto Mute 即時同步：bot 每 N 秒看一次 sync_meta(scope='auto_mute')；預設 3 秒，可用 env 調
try:
    TURSO_FASTPULL_SEC = max(2, int(os.getenv("TURSO_FASTPULL_SEC", "3")))
except ValueError:
    TURSO_FASTPULL_SEC = 3

def turso_enabled() -> bool:
    return bool(TURSO_URL and TURSO_TOKEN)

import threading
_turso_pull_lock = threading.Lock()

_turso_client = None
_turso_init_done = False

def _get_turso():
    """取得 Turso 同步 client；失敗回 None，不讓 bot 掛掉。"""
    global _turso_client
    if not turso_enabled():
        return None
    if _turso_client is not None:
        return _turso_client
    try:
        from libsql_client import create_client_sync
        url = TURSO_URL
        # Termux / 部分網路對 wss 易 400，強制走 HTTPS
        if url.startswith("libsql://"):
            url = "https://" + url[len("libsql://"):]
        elif url.startswith("wss://"):
            url = "https://" + url[len("wss://"):]
        elif url.startswith("ws://"):
            url = "http://" + url[len("ws://"):]
        _turso_client = create_client_sync(url=url, auth_token=TURSO_TOKEN)
        return _turso_client
    except Exception as e:
        logger.warning(f"[Turso] client init failed: {e}")
        return None


# Settings 面板會動到的表（近即時同步）
TURSO_SETTINGS_TABLES = (
    "feature_toggles",
    "paid_features",
    # welcome / welcome_roles 改走 push_welcome_guild_to_turso / pull_welcome_from_turso 專用同步；
    # 放在這裡會讓「任何其他 /settings 寫入」順手把本地（可能較舊）的 welcome 整列推上 Turso，
    # 蓋掉官網較新的編輯（整表刪蓋的殘餘 race）。
    # levelup / level_roles 改走 push_level_guild / pull_level，勿整表 DELETE
    "streaks_settings",
    "streaks_roles",
    # "counting_settings",  # 改走 push/pull_counting_settings（進度欄位不同步）
    "ai_settings",
    "mutes",
    "auto_reactions",
    "auto_replies",
    "announcements",
    "guild_bot_profile",
    "warn_settings",
    "warns",
    "server_stats",
    "guild_webhooks",
    "auto_ban_settings",
)

# 本地有、Turso 沒有的欄位不參與 settings 同步
# （例：mutes 本地第 4 欄 delete_message，Turso 端對應的是 auto_mute_rule_meta side table）
_TURSO_SETTINGS_SYNC_COLS = {
    "mutes": ("guild_id", "banned_word", "duration_str"),
}

# 高頻進度表（定時同步）
TURSO_PROGRESS_TABLES = (
    "levels",
    "streaks_data",
    "streaks_weekly",
)

_turso_io_lock = threading.RLock()
_turso_err_last_log = {}  # sql前綴 -> monotonic

def turso_query(sql: str, args=None):
    """
    - 串行執行，避免 sync client 併發 → KeyError('result')
    - KeyError 重試一次
    - 同類錯誤最多 5 分鐘 log 一次
    """
    client = _get_turso()
    if client is None:
        return []
    args = args or []
    for attempt in range(2):
        try:
            with _turso_io_lock:
                rr = client.execute(sql, args)
            rows = getattr(rr, "rows", None)
            if rows is None and isinstance(rr, dict):
                rows = rr.get("rows") or rr.get("result") or []
            return list(rows or [])
        except KeyError as e:
            if attempt == 0:
                time.sleep(0.15)
                continue
            key = sql.strip()[:60]
            now = time.monotonic()
            if now - _turso_err_last_log.get(key, 0) > 300:
                _turso_err_last_log[key] = now
                logger.warning(f"[Turso] execute KeyError {e!r} sql={sql[:80]!r}")
            return []
        except Exception as e:
            key = sql.strip()[:60]
            now = time.monotonic()
            if now - _turso_err_last_log.get(key, 0) > 300:
                _turso_err_last_log[key] = now
                logger.warning(f"[Turso] execute failed: {e} sql={sql[:80]!r}")
            return []
    return []

def turso_execute(sql: str, args=None):
    """
    寫入 / DDL 專用。必須和 turso_query 同一把 _turso_io_lock，
    否則 progress/settings 併發會讓 libsql sync client 回傳沒有 result 的 JSON。
    KeyError('result')（沒有 result 的回應）比照 turso_query 重試一次。
    """
    client = _get_turso()
    if client is None:
        return None
    args = args if args is not None else []
    for attempt in range(2):
        try:
            with _turso_io_lock:
                rr = client.execute(sql, args)
            return rr
        except KeyError:
            if attempt == 0:
                time.sleep(0.15)
                continue
            raise

def _turso_select_rows(sql: str, args=None):
    """
    SELECT 專用（pull 用）：成功回 rows list（可為空）；失敗回 None。
    和 turso_query 的差別：絕不能把「查詢失敗」當成「表是空的」，
    否則 pull 會把本地列全部誤刪。
    """
    client = _get_turso()
    if client is None:
        return None
    args = args or []
    try:
        with _turso_io_lock:
            rr = client.execute(sql, args)
        rows = getattr(rr, "rows", None)
        if rows is None and isinstance(rr, dict):
            rows = rr.get("rows") or rr.get("result") or []
        return list(rows or [])
    except Exception as e:
        key = sql.strip()[:60]
        now = time.monotonic()
        if now - _turso_err_last_log.get(key, 0) > 300:
            _turso_err_last_log[key] = now
            logger.warning(f"[Turso] select failed: {e} sql={sql[:80]!r}")
        return None

def _as_updated_at(v) -> int:
    if v is None or v == "":
        return 0
    if isinstance(v, (int, float)):
        return int(v)
    s = str(v).strip()
    if s.isdigit():
        return int(s)
    try:
        dt = datetime.datetime.fromisoformat(s.replace("Z", "+00:00"))
        return int(dt.timestamp() * 1000)
    except Exception:
        return 0

def turso_ensure_schema():
    """從零 CREATE（IF NOT EXISTS），結構對齊本地 init_db。"""
    global _turso_init_done
    if _turso_init_done or not turso_enabled():
        return
    client = _get_turso()
    if client is None:
        return
    stmts = [
        """CREATE TABLE IF NOT EXISTS welcome (
            guild_id TEXT PRIMARY KEY, channel_id TEXT,
            w_title TEXT, w_desc TEXT, g_title TEXT, g_desc TEXT)""",
        """CREATE TABLE IF NOT EXISTS welcome_roles (
            guild_id TEXT, role_id TEXT, PRIMARY KEY (guild_id, role_id))""",
        """CREATE TABLE IF NOT EXISTS levelup (
            guild_id TEXT PRIMARY KEY, channel_id TEXT, message TEXT,
            reply_mode INTEGER DEFAULT 0, admin_xp_per_level INTEGER DEFAULT 500)""",
        """CREATE TABLE IF NOT EXISTS announcements (
            id INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT, message TEXT, channel_id TEXT)""",
        """CREATE TABLE IF NOT EXISTS levels (
            guild_id TEXT, user_id TEXT, xp INTEGER DEFAULT 0, level INTEGER DEFAULT 1,
            count_67 INTEGER DEFAULT 0, PRIMARY KEY (guild_id, user_id))""",
        """CREATE TABLE IF NOT EXISTS mutes (
            guild_id TEXT, banned_word TEXT, duration_str TEXT,
            PRIMARY KEY (guild_id, banned_word))""",
        """CREATE TABLE IF NOT EXISTS economy (
            guild_id TEXT, user_id TEXT, balance INTEGER DEFAULT 0,
            last_daily TEXT DEFAULT '', last_work INTEGER DEFAULT 0, last_pay INTEGER DEFAULT 0,
            last_rob INTEGER DEFAULT 0, server_coins INTEGER DEFAULT 0,
            PRIMARY KEY (guild_id, user_id))""",
        """CREATE TABLE IF NOT EXISTS level_roles (
            guild_id TEXT, level INTEGER, role_id TEXT, PRIMARY KEY (guild_id, level))""",
        """CREATE TABLE IF NOT EXISTS feature_toggles (
            guild_id TEXT, feature TEXT, enabled INTEGER DEFAULT 1,
            PRIMARY KEY (guild_id, feature))""",
        """CREATE TABLE IF NOT EXISTS paid_features (
            guild_id TEXT, feature TEXT, expires_at INTEGER DEFAULT 0, PRIMARY KEY (guild_id, feature))""",
        """CREATE TABLE IF NOT EXISTS guild_bot_profile (
            guild_id TEXT PRIMARY KEY,
            nick TEXT,
            bio TEXT,
            font_id INTEGER DEFAULT 11,
            effect_id INTEGER DEFAULT 1,
            colors_json TEXT DEFAULT '[]',
            enabled INTEGER DEFAULT 0,
            updated_at TEXT,
            updated_by TEXT,
            ai_persona TEXT DEFAULT ''
        )""",
        """CREATE TABLE IF NOT EXISTS streaks_settings (
            guild_id TEXT PRIMARY KEY,
            messages_needed INTEGER DEFAULT 20,
            notify_channel_id TEXT,
            nick_threshold INTEGER DEFAULT 3,
            nick_emoji TEXT DEFAULT '🔥',
            notify_message TEXT,
            timezone_offset INTEGER DEFAULT 0)""",
        """CREATE TABLE IF NOT EXISTS streaks_data (
            guild_id TEXT, user_id TEXT, current_streak INTEGER DEFAULT 0,
            longest_streak INTEGER DEFAULT 0, messages_today INTEGER DEFAULT 0,
            last_message_date TEXT DEFAULT '', last_streak_date TEXT DEFAULT '',
            PRIMARY KEY (guild_id, user_id))""",
        """CREATE TABLE IF NOT EXISTS streaks_roles (
            guild_id TEXT, streak_count INTEGER, role_id TEXT,
            PRIMARY KEY (guild_id, streak_count))""",
        """CREATE TABLE IF NOT EXISTS streaks_weekly (
            guild_id TEXT, user_id TEXT, week_start TEXT, day_status TEXT DEFAULT '0000000',
            PRIMARY KEY (guild_id, user_id, week_start))""",
        """CREATE TABLE IF NOT EXISTS guild_webhooks (
            guild_id TEXT PRIMARY KEY, webhook_url TEXT, channel_id TEXT)""",
        """CREATE TABLE IF NOT EXISTS counting_settings (
            guild_id TEXT PRIMARY KEY, channel_id TEXT, current_count INTEGER DEFAULT 0,
            last_user_id TEXT, mute_duration TEXT DEFAULT '10m')""",
        """CREATE TABLE IF NOT EXISTS server_stats (
            guild_id TEXT PRIMARY KEY, category_id TEXT, all_id TEXT, members_id TEXT,
            bots_id TEXT, bans_id TEXT, mutes_id TEXT)""",
        """CREATE TABLE IF NOT EXISTS ai_settings (
            guild_id TEXT PRIMARY KEY, enabled INTEGER DEFAULT 1,
            only_selected INTEGER DEFAULT 0, channel_id TEXT)""",
        """CREATE TABLE IF NOT EXISTS auto_reactions (
            id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL,
            trigger_text TEXT NOT NULL, emoji TEXT NOT NULL,
            emojis TEXT DEFAULT '[]', blacklist TEXT DEFAULT '[]',
            position INTEGER DEFAULT 0)""",
        """CREATE TABLE IF NOT EXISTS auto_replies (
            id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL,
            keyword TEXT NOT NULL, mode TEXT DEFAULT 'reply',
            responses TEXT DEFAULT '[]', enabled INTEGER DEFAULT 1)""",
        """CREATE TABLE IF NOT EXISTS coin_payments (
            id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL,
            kind TEXT DEFAULT 'autoreply67_off', amount INTEGER DEFAULT 0,
            status TEXT DEFAULT 'pending', note TEXT DEFAULT '',
            created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0)""",
        """CREATE TABLE IF NOT EXISTS coin_prices (
            guild_id TEXT PRIMARY KEY, price INTEGER DEFAULT 0,
            claimers INTEGER DEFAULT 0, balance INTEGER DEFAULT 0,
            updated_at INTEGER DEFAULT 0)""",
        """CREATE TABLE IF NOT EXISTS warn_settings (
            guild_id TEXT PRIMARY KEY, dashboard_enabled INTEGER DEFAULT 1,
            reply_allowed INTEGER DEFAULT 1, reply_channel_id TEXT)""",
        """CREATE TABLE IF NOT EXISTS warns (
            id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL,
            target_id TEXT NOT NULL, warner_id TEXT NOT NULL, message TEXT NOT NULL,
            created_at TEXT NOT NULL, dm_message_id TEXT, reply_text TEXT, reply_at TEXT)""",
        """CREATE TABLE IF NOT EXISTS auto_ban_settings (
            guild_id TEXT PRIMARY KEY,
            enabled INTEGER DEFAULT 1,
            ban_channel_id TEXT,
            notify_channel_id TEXT,
            set_by TEXT,
            updated_at TEXT
        )""",
    ]
    try:
        for s in stmts:
            turso_execute(s)
        for _alter in (
            "ALTER TABLE economy ADD COLUMN last_rob INTEGER DEFAULT 0",
            "ALTER TABLE economy ADD COLUMN server_coins INTEGER DEFAULT 0",
            "ALTER TABLE auto_reactions ADD COLUMN emojis TEXT DEFAULT '[]'",
            "ALTER TABLE auto_reactions ADD COLUMN blacklist TEXT DEFAULT '[]'",
            "ALTER TABLE auto_reactions ADD COLUMN position INTEGER DEFAULT 0",
            "ALTER TABLE paid_features ADD COLUMN expires_at INTEGER DEFAULT 0",
            "ALTER TABLE coin_prices ADD COLUMN balance INTEGER DEFAULT 0",
        ):
            try:
                turso_execute(_alter)
            except Exception:
                pass
        _turso_init_done = True
        logger.info("[Turso] schema ensured")
    except Exception as e:
        logger.warning(f"[Turso] schema failed: {e}")


def _sqlite_table_exists(cursor, name: str) -> bool:
    cursor.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
    )
    return cursor.fetchone() is not None


def _settings_val_norm(v) -> str:
    """列值正規化：None → ""，其餘轉字串（SQLite 型別鬆散，diff 比對用）。"""
    if v is None:
        return ""
    return str(v)


def _turso_row_get(row, cols):
    """把 turso_query 回傳的列轉成 list（依 cols 順序）。"""
    if hasattr(row, "keys"):
        try:
            return [row[c] for c in cols]
        except Exception:
            pass
    return list(row)


def _settings_table_columns(conn, table):
    """回傳 (cols, pk)；pk 依 PRAGMA table_info 的主鍵順序。"""
    cur = conn.cursor()
    cur.execute(f"PRAGMA table_info({table})")
    info = cur.fetchall()
    cols = [c[1] for c in info]
    pk = [c[1] for c in sorted((c for c in info if c[5] > 0), key=lambda c: c[5])]
    return cols, pk


def _push_settings_guild(table, cols, pk, gid) -> None:
    """單一 guild 的 row-level diff push：只 upsert 有變動的列、刪掉 Turso 多出來的列（不再整表 DELETE 重推）。"""
    client = _get_turso()
    if client is None or not pk:
        return
    conn = sqlite3.connect(DB_PATH)
    try:
        cur = conn.cursor()
        col_list = ", ".join(cols)
        if table == "announcements":
            # announcements 沒有 guild_id，用頻道歸屬；guild 未快取時跳過，避免刪掉離線期間網頁寫入的排程
            try:
                guild = bot.get_guild(int(gid))
            except Exception:
                guild = None
            if guild is None:
                return
            chan_ids = {str(c.id) for c in guild.channels}
            ci = cols.index("channel_id")
            cur.execute(f"SELECT {col_list} FROM {table}")
            local_rows = [list(r) for r in cur.fetchall() if str(r[ci]) in chan_ids]
            remote_raw = turso_query(f"SELECT {col_list} FROM {table}")
            remote_rows = [
                rv
                for rv in (_turso_row_get(r, cols) for r in remote_raw)
                if len(rv) == len(cols) and str(rv[ci]) in chan_ids
            ]
        else:
            if "guild_id" not in cols:
                return
            cur.execute(f"SELECT {col_list} FROM {table} WHERE guild_id = ?", (gid,))
            local_rows = [list(r) for r in cur.fetchall()]
            remote_raw = turso_query(f"SELECT {col_list} FROM {table} WHERE guild_id = ?", (gid,))
            remote_rows = [
                rv
                for rv in (_turso_row_get(r, cols) for r in remote_raw)
                if len(rv) == len(cols)
            ]
        pk_idx = [cols.index(c) for c in pk]
        local_map = {tuple(_settings_val_norm(r[i]) for i in pk_idx): r for r in local_rows}
        remote_map = {tuple(_settings_val_norm(r[i]) for i in pk_idx): r for r in remote_rows}
        placeholders = ", ".join("?" for _ in cols)
        non_pk = [c for c in cols if c not in pk]
        # 1) upsert 有變動 / 新增的列（沒變的列完全不碰）
        for key, r in local_map.items():
            old = remote_map.get(key)
            if old is not None and [_settings_val_norm(v) for v in old] == [_settings_val_norm(v) for v in r]:
                continue
            if non_pk:
                sets = ", ".join(f"{c} = excluded.{c}" for c in non_pk)
                turso_execute(
                    f"INSERT INTO {table} ({col_list}) VALUES ({placeholders}) "
                    f"ON CONFLICT({', '.join(pk)}) DO UPDATE SET {sets}",
                    r,
                )
            else:
                turso_execute(f"INSERT OR REPLACE INTO {table} ({col_list}) VALUES ({placeholders})", r)
        # 2) Turso 有、本地沒有 → 逐列刪掉（官網端已刪掉的規則）
        for key in remote_map:
            if key not in local_map:
                turso_execute(
                    f"DELETE FROM {table} WHERE " + " AND ".join(f"{c} = ?" for c in pk),
                    list(key),
                )
    except Exception as e:
        logger.warning(f"[Turso] push_settings {table} guild {gid} failed: {e}")
    finally:
        conn.close()


def sync_settings_guild_to_turso(guild_id) -> None:
    """單一 guild 的 settings → Turso row diff push（/settings 寫入後近即時用）。"""
    gid = str(guild_id)
    if not turso_enabled():
        return
    conn = sqlite3.connect(DB_PATH)
    try:
        cur = conn.cursor()
        for t in TURSO_SETTINGS_TABLES:
            try:
                if not _sqlite_table_exists(cur, t):
                    continue
                cols, pk = _settings_table_columns(conn, t)
                if not cols:
                    continue
                cols = list(_TURSO_SETTINGS_SYNC_COLS.get(t, cols))
                _push_settings_guild(t, cols, pk, gid)
            except Exception as e:
                logger.warning(f"[Turso] push_settings {t} guild {gid} error: {e}")
    finally:
        conn.close()


def sync_settings_to_turso() -> None:
    """Settings 相關表 → Turso（逐 guild row diff，不再整表覆蓋）。失敗只打 log。"""
    if not turso_enabled():
        return
    try:
        turso_ensure_schema()
        gids = set()
        conn = sqlite3.connect(DB_PATH)
        try:
            cur = conn.cursor()
            for t in TURSO_SETTINGS_TABLES:
                try:
                    if not _sqlite_table_exists(cur, t):
                        continue
                    cur.execute(f"SELECT DISTINCT guild_id FROM {t}")
                    gids.update(str(r[0]) for r in cur.fetchall())
                except Exception:
                    pass
        finally:
            conn.close()
        try:
            for g in bot.guilds:
                gids.add(str(g.id))
        except Exception:
            pass
        for gid in sorted(gids):
            sync_settings_guild_to_turso(gid)
        logger.info("[Turso] settings sync ok")
    except Exception as e:
        logger.warning(f"[Turso] settings sync error: {e}")


def _push_table_rowdiff(table: str) -> None:
    """整表 row-level diff push（進度表專用）：只 upsert 有變動的列、刪掉 Turso 多出來的列；不再 DELETE 全表重插。"""
    if _get_turso() is None:
        return
    conn = sqlite3.connect(DB_PATH)
    try:
        cur = conn.cursor()
        if not _sqlite_table_exists(cur, table):
            return
        cols, pk = _settings_table_columns(conn, table)
        if not cols or not pk:
            return
        col_list = ", ".join(cols)
        cur.execute(f"SELECT {col_list} FROM {table}")
        local_rows = [list(r) for r in cur.fetchall()]
        remote_raw = _turso_select_rows(f"SELECT {col_list} FROM {table}")
        if remote_raw is None:
            return
        remote_rows = [
            rv
            for rv in (_turso_row_get(r, cols) for r in remote_raw)
            if len(rv) == len(cols)
        ]
        pk_idx = [cols.index(c) for c in pk]
        local_map = {tuple(_settings_val_norm(r[i]) for i in pk_idx): r for r in local_rows}
        remote_map = {tuple(_settings_val_norm(r[i]) for i in pk_idx): r for r in remote_rows}
        placeholders = ", ".join("?" for _ in cols)
        non_pk = [c for c in cols if c not in pk]
        for key, r in local_map.items():
            old = remote_map.get(key)
            if old is not None and [_settings_val_norm(v) for v in old] == [_settings_val_norm(v) for v in r]:
                continue
            if non_pk:
                sets = ", ".join(f"{c} = excluded.{c}" for c in non_pk)
                turso_execute(
                    f"INSERT INTO {table} ({col_list}) VALUES ({placeholders}) "
                    f"ON CONFLICT({', '.join(pk)}) DO UPDATE SET {sets}",
                    r,
                )
            else:
                turso_execute(f"INSERT OR REPLACE INTO {table} ({col_list}) VALUES ({placeholders})", r)
        for key in remote_map:
            if key not in local_map:
                turso_execute(
                    f"DELETE FROM {table} WHERE " + " AND ".join(f"{c} = ?" for c in pk),
                    list(key),
                )
    except Exception as e:
        logger.warning(f"[Turso] sync {table} failed: {e}")
    finally:
        conn.close()


def sync_progress_to_turso() -> None:
    """levels / streaks → Turso（定時、row-level diff）。失敗只打 log。"""
    if not turso_enabled():
        return
    try:
        turso_ensure_schema()
        for t in TURSO_PROGRESS_TABLES:
            _push_table_rowdiff(t)
        logger.info("[Turso] progress sync ok")
    except Exception as e:
        logger.warning(f"[Turso] progress sync error: {e}")

def push_level_user_to_turso(guild_id: str, user_id: str) -> None:
    """只推單一使用者 levels 列，禁止整表 DELETE。"""
    if not turso_enabled() or _get_turso() is None:
        return
    gid, uid = str(guild_id), str(user_id)
    try:
        turso_ensure_schema()
        conn = sqlite3.connect(DB_PATH)
        cur = conn.cursor()
        cur.execute(
            "SELECT guild_id, user_id, xp, level, count_67 FROM levels "
            "WHERE guild_id = ? AND user_id = ?",
            (gid, uid),
        )
        row = cur.fetchone()
        conn.close()
        if not row:
            return
        turso_execute(
            """
            INSERT INTO levels (guild_id, user_id, xp, level, count_67)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(guild_id, user_id) DO UPDATE SET
                xp = excluded.xp,
                level = excluded.level,
                count_67 = excluded.count_67
            """,
            [str(row[0]), str(row[1]), int(row[2] or 0), int(row[3] or 1), int(row[4] or 0)],
        )
    except Exception as e:
        logger.warning(f"[Turso] push_level_user {gid}/{uid}: {e}")


def schedule_settings_sync(guild_id=None) -> None:
    """在寫入設定後呼叫；帶 guild_id 時只推該 guild（row diff），不阻塞、不影響啟動。"""
    if not turso_enabled():
        return
    try:
        loop = asyncio.get_event_loop()
        if guild_id:
            loop.create_task(asyncio.to_thread(sync_settings_guild_to_turso, str(guild_id)))
        else:
            loop.create_task(asyncio.to_thread(sync_settings_to_turso))
    except Exception:
        try:
            if guild_id:
                sync_settings_guild_to_turso(str(guild_id))
            else:
                sync_settings_to_turso()
        except Exception as e:
            logger.warning(f"[Turso] schedule settings: {e}")

def schedule_progress_sync() -> None:
    """levels 等高頻表：背景推到 Turso（給官網 /level 排行用）。"""
    if not turso_enabled():
        return
    try:
        asyncio.get_event_loop().create_task(asyncio.to_thread(sync_progress_to_turso))
    except Exception:
        try:
            sync_progress_to_turso()
        except Exception as e:
            logger.warning(f"[Turso] schedule progress: {e}")


def turso_ensure_sync_meta() -> None:
    if _get_turso() is None:
        return
    try:
        turso_execute(
            """
            CREATE TABLE IF NOT EXISTS sync_meta (
                scope TEXT NOT NULL,
                guild_id TEXT NOT NULL,
                updated_at TEXT,
                source TEXT,
                PRIMARY KEY (scope, guild_id)
            )
            """
        )
    except Exception as e:
        logger.warning(f"[Turso] sync_meta: {e}")


def _turso_query_all(sql: str, args: list | None = None) -> list[dict]:
    rows = turso_query(sql, args or [])
    out = []
    for row in rows:
        if isinstance(row, dict) or hasattr(row, "keys"):
            out.append(dict(row) if not isinstance(row, dict) else row)
        else:
            # tuple / list：沒有 columns 時無法還原 dict，整包略過或當 list
            out.append(row)
    return out

def eco_get_row(guild_id: str, user_id: str) -> tuple:
    """回傳 (balance, last_daily, last_work, last_pay, last_rob, server_coins)
    指令熱路徑：本機優先；Turso 僅在本機沒列時備援。"""
    gid, uid = str(guild_id), str(user_id)

    conn = db_connect()
    cur = conn.cursor()
    cur.execute(
        "SELECT balance, last_daily, last_work, last_pay, "
        "COALESCE(last_rob,0), COALESCE(server_coins,0) "
        "FROM economy WHERE guild_id = ? AND user_id = ?",
        (gid, uid),
    )
    row = cur.fetchone()
    conn.close()
    if row:
        return (
            int(row[0] or 0),
            row[1] or "",
            int(row[2] or 0),
            int(row[3] or 0),
            int(row[4] or 0),
            int(row[5] or 0),
        )

    if turso_enabled():
        try:
            turso_ensure_schema()
            rows = _turso_query_all(
                "SELECT balance, last_daily, last_work, last_pay, last_rob, server_coins "
                "FROM economy WHERE guild_id = ? AND user_id = ?",
                [gid, uid],
            )
            if rows:
                r = rows[0]
                return (
                    int(r.get("balance") or 0),
                    r.get("last_daily") or "",
                    int(r.get("last_work") or 0),
                    int(r.get("last_pay") or 0),
                    int(r.get("last_rob") or 0),
                    int(r.get("server_coins") or 0),
                )
        except Exception as e:
            logger.warning(f"[Turso] eco_get_row: {e}")

    return (0, "", 0, 0, 0, 0)


def eco_save_row(
    guild_id: str,
    user_id: str,
    balance: int,
    last_daily: str = "",
    last_work: int = 0,
    last_pay: int = 0,
    last_rob: int = 0,
    server_coins: int = 0,
) -> None:
    """單列 upsert：Turso（若有）+ 本機。绝不 DELETE 整表。"""
    gid, uid = str(guild_id), str(user_id)
    bal = int(balance)
    ld = last_daily or ""
    lw, lp, lr = int(last_work), int(last_pay), int(last_rob)
    sc = int(server_coins)

    # 本機
    conn = db_connect()  # 順便：不要裸 sqlite3.connect
    cur = conn.cursor()
    cur.execute(
        """INSERT INTO economy
           (guild_id, user_id, balance, last_daily, last_work, last_pay, last_rob, server_coins)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(guild_id, user_id) DO UPDATE SET
             balance=excluded.balance,
             last_daily=excluded.last_daily,
             last_work=excluded.last_work,
             last_pay=excluded.last_pay,
             last_rob=excluded.last_rob,
             server_coins=excluded.server_coins""",
        (gid, uid, bal, ld, lw, lp, lr, sc),
    )
    conn.commit()
    conn.close()

    # Turso：背景寫，不擋 slash 回覆
    if not turso_enabled():
        return

    def _push():
        try:
            turso_ensure_schema()
            if _get_turso() is None:
                return
            turso_execute(
                """INSERT INTO economy
                   (guild_id, user_id, balance, last_daily, last_work, last_pay, last_rob, server_coins)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(guild_id, user_id) DO UPDATE SET
                     balance=excluded.balance,
                     last_daily=excluded.last_daily,
                     last_work=excluded.last_work,
                     last_pay=excluded.last_pay,
                     last_rob=excluded.last_rob,
                     server_coins=excluded.server_coins""",
                (gid, uid, bal, ld, lw, lp, lr, sc),
            )
        except Exception as e:
            logger.warning(f"[Turso] eco_save_row: {e}")

    try:
        loop = asyncio.get_event_loop()
        if loop.is_running():
            loop.create_task(asyncio.to_thread(_push))
        else:
            _push()
    except Exception:
        try:
            _push()
        except Exception as e:
            logger.warning(f"[Turso] eco_save_row schedule: {e}")


def pull_level_settings_from_turso(guild_id: str | None = None) -> int:
    """
    Turso → 本地 SQLite（levelup / level_roles / feature_toggles:level）。
    Dashboard 寫入後 Bot 用這段吃回來。回傳更新的 guild 數。
    """
    if not turso_enabled():
        return 0
    try:
        turso_ensure_schema()
        _c = _get_turso()
        if _c is not None:
            turso_ensure_sync_meta(_c)
    except Exception as e:
        logger.warning(f"[Turso] pull level prep: {e}")
        return 0

    updated = 0
    try:
        if guild_id:
            gids = [str(guild_id)]
        else:
            rows = _turso_query_all("SELECT DISTINCT guild_id FROM levelup")
            gids = [str(r.get("guild_id")) for r in rows if r.get("guild_id")]
            # 也掃有改過 level 的 meta
            meta = _turso_query_all(
                "SELECT guild_id FROM sync_meta WHERE scope IN ('level','levelup','level_roles') AND source = 'dashboard'"
            )
            for r in meta:
                g = str(r.get("guild_id") or "")
                if g and g not in gids:
                    gids.append(g)

        conn = sqlite3.connect(DB_PATH)
        cur = conn.cursor()

        for gid in gids:
            # levelup
            up = _turso_query_all(
                "SELECT channel_id, message, reply_mode, admin_xp_per_level FROM levelup WHERE guild_id = ?",
                [gid],
            )
            if up:
                u = up[0]
                cur.execute(
                    """
                    INSERT INTO levelup (guild_id, channel_id, message, reply_mode, admin_xp_per_level)
                    VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(guild_id) DO UPDATE SET
                        channel_id = excluded.channel_id,
                        message = excluded.message,
                        reply_mode = excluded.reply_mode,
                        admin_xp_per_level = excluded.admin_xp_per_level
                    """,
                    (
                        gid,
                        u.get("channel_id"),
                        u.get("message") or "Level up to {level}!",
                        int(u.get("reply_mode") or 0),
                        int(u.get("admin_xp_per_level") or 500),
                    ),
                )

            # level_roles：以 Turso 為準整表置換該 guild
            roles = _turso_query_all(
                "SELECT level, role_id FROM level_roles WHERE guild_id = ? ORDER BY level ASC",
                [gid],
            )
            cur.execute("DELETE FROM level_roles WHERE guild_id = ?", (gid,))
            for r in roles:
                try:
                    lvl = int(r.get("level"))
                    rid = str(r.get("role_id") or "")
                    if lvl >= 1 and rid.isdigit():
                        cur.execute(
                            "INSERT OR REPLACE INTO level_roles (guild_id, level, role_id) VALUES (?, ?, ?)",
                            (gid, lvl, rid),
                        )
                except Exception:
                    continue

            # 可選：若 dashboard 也寫 feature_toggles
            ft = _turso_query_all(
                "SELECT enabled FROM feature_toggles WHERE guild_id = ? AND feature = 'level'",
                [gid],
            )
            if ft:
                en = 1 if int(ft[0].get("enabled") or 0) else 0
                cur.execute(
                    """
                    INSERT INTO feature_toggles (guild_id, feature, enabled) VALUES (?, 'level', ?)
                    ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled
                    """,
                    (gid, en),
                )

            updated += 1

        conn.commit()
        conn.close()
        if updated:
            logger.info(f"[Turso] pulled level settings for {updated} guild(s)")
    except Exception as e:
        logger.warning(f"[Turso] pull level settings: {e}")
    return updated

# ---------- Turso 雙向：Level（dashboard ↔ 本機）----------
_turso_last_pull_ms = 0

def turso_touch_meta(scope: str, guild_id: str, source: str = "bot") -> None:
    if _get_turso() is None:
        return
    try:
        turso_ensure_sync_meta()
        now = int(time.time() * 1000)
        turso_execute(
            """INSERT INTO sync_meta (scope, guild_id, updated_at, source)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(scope, guild_id) DO UPDATE SET
                 updated_at=excluded.updated_at, source=excluded.source""",
            [scope, str(guild_id), now, source],
        )
    except Exception as e:
        logger.warning(f"[Turso] touch_meta: {e}")

def push_level_guild_to_turso(guild_id: str) -> None:
    """本機 level 設定 → Turso（只動該服，不做整表 DELETE）。"""
    client = _get_turso()
    if client is None:
        return
    gid = str(guild_id)
    try:
        turso_ensure_schema()
        turso_ensure_sync_meta()
        conn = sqlite3.connect(DB_PATH)
        cur = conn.cursor()
        cur.execute(
            "SELECT channel_id, message, reply_mode, admin_xp_per_level FROM levelup WHERE guild_id=?",
            (gid,),
        )
        row = cur.fetchone()
        cur.execute(
            "SELECT level, role_id FROM level_roles WHERE guild_id=? ORDER BY level",
            (gid,),
        )
        roles = cur.fetchall()
        conn.close()

        if row:
            channel_id, message, reply_mode, admin_xp = row
            turso_execute(
                """INSERT INTO levelup (guild_id, channel_id, message, reply_mode, admin_xp_per_level)
                   VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT(guild_id) DO UPDATE SET
                     channel_id=excluded.channel_id, message=excluded.message,
                     reply_mode=excluded.reply_mode, admin_xp_per_level=excluded.admin_xp_per_level""",
                [gid, channel_id or "", message or "", int(reply_mode or 0), int(admin_xp or 500)],
            )
        turso_execute("DELETE FROM level_roles WHERE guild_id = ?", [gid])
        for lvl, rid in roles:
            turso_execute(
                "INSERT INTO level_roles (guild_id, level, role_id) VALUES (?, ?, ?)",
                [gid, int(lvl), str(rid)],
            )
        turso_touch_meta("level", gid, "bot")
        turso_touch_meta("levelup", gid, "bot")
        turso_touch_meta("level_roles", gid, "bot")
        logger.info(f"[Turso] pushed level guild={gid}")
    except Exception as e:
        logger.warning(f"[Turso] push_level: {e}")

def pull_level_from_turso(since_ms: int | None = None) -> int:
    """Turso → 本機；回傳這次看到的 max updated_at。"""
    global _turso_last_pull_ms
    client = _get_turso()
    if client is None:
        return _turso_last_pull_ms
    try:
        turso_ensure_schema()
        turso_ensure_sync_meta()
        since = since_ms if since_ms is not None else _turso_last_pull_ms
        # 只拉 dashboard 寫入、且比上次新的
        rows = turso_query(
            """SELECT guild_id, updated_at, source FROM sync_meta
               WHERE scope = 'level' AND updated_at > ?
               ORDER BY updated_at ASC""",
            [since],
        )
        max_ts = since
        for r in rows:
            # libsql_client 可能回 tuple 或 Row
            if hasattr(r, "keys"):
                gid, ts, source = r["guild_id"], int(r["updated_at"]), r["source"]
            else:
                gid, ts, source = str(r[0]), int(r[1]), (r[2] if len(r) > 2 else "")
            if source == "bot":
                max_ts = max(max_ts, ts)
                continue  # 自己推的不重複拉
            # levelup
            up_rows = turso_query(
                "SELECT channel_id, message, reply_mode, admin_xp_per_level FROM levelup WHERE guild_id=?",
                [gid],
            )
            conn = sqlite3.connect(DB_PATH)
            cur = conn.cursor()
            if up_rows:
                u = up_rows[0]
                if hasattr(u, "keys"):
                    channel_id, message, reply_mode, admin_xp = (
                        u["channel_id"], u["message"], u["reply_mode"], u["admin_xp_per_level"]
                    )
                else:
                    channel_id, message, reply_mode, admin_xp = u[0], u[1], u[2], u[3]
                cur.execute(
                    """INSERT INTO levelup (guild_id, channel_id, message, reply_mode, admin_xp_per_level)
                       VALUES (?, ?, ?, ?, ?)
                       ON CONFLICT(guild_id) DO UPDATE SET
                         channel_id=excluded.channel_id, message=excluded.message,
                         reply_mode=excluded.reply_mode, admin_xp_per_level=excluded.admin_xp_per_level""",
                    (str(gid), channel_id or "", message or "", int(reply_mode or 0), int(admin_xp or 500)),
                )
            # roles 整服覆蓋
            cur.execute("DELETE FROM level_roles WHERE guild_id=?", (str(gid),))
            rr = turso_query(
                "SELECT level, role_id FROM level_roles WHERE guild_id=? ORDER BY level",
                [gid],
            )
            for lr in (getattr(rr, "rows", None) or []):
                if hasattr(lr, "keys"):
                    lvl, rid = lr["level"], lr["role_id"]
                else:
                    lvl, rid = lr[0], lr[1]
                cur.execute(
                    "INSERT OR REPLACE INTO level_roles (guild_id, level, role_id) VALUES (?, ?, ?)",
                    (str(gid), int(lvl), str(rid)),
                )
            conn.commit()
            conn.close()
            max_ts = max(max_ts, ts)
            logger.info(f"[Turso] pulled level guild={gid} from dashboard")
        _turso_last_pull_ms = max_ts
        return max_ts
    except Exception as e:
        logger.warning(f"[Turso] pull_level: {e}")
        return _turso_last_pull_ms

def schedule_level_push(guild_id) -> None:
    if not turso_enabled():
        return
    try:
        asyncio.get_event_loop().create_task(
            asyncio.to_thread(push_level_guild_to_turso, str(guild_id))
        )
    except Exception:
        try:
            push_level_guild_to_turso(str(guild_id))
        except Exception as e:
            logger.warning(f"[Turso] schedule_level_push: {e}")

def schedule_welcome_push(guild_id) -> None:
    if not turso_enabled():
        return
    try:
        asyncio.get_event_loop().create_task(
            asyncio.to_thread(push_welcome_guild_to_turso, str(guild_id))
        )
    except Exception:
        try:
            push_welcome_guild_to_turso(str(guild_id))
        except Exception as e:
            logger.warning(f"[Turso] schedule_welcome_push: {e}")

def push_counting_settings_to_turso(guild_id: str | None = None) -> None:
    """只同步頻道／禁言等設定，不同步 current_count、last_user_id。"""
    if not turso_enabled():
        return
    client = _get_turso()
    if client is None:
        return
    conn = db_connect()
    cur = conn.cursor()
    if guild_id:
        cur.execute(
            "SELECT guild_id, channel_id, mute_duration FROM counting_settings WHERE guild_id = ?",
            (str(guild_id),),
        )
    else:
        cur.execute(
            "SELECT guild_id, channel_id, mute_duration FROM counting_settings"
        )
    rows = cur.fetchall()
    conn.close()
    try:
        for gid, channel_id, mute_duration in rows:
            turso_execute(
                """
                INSERT INTO counting_settings (guild_id, channel_id, mute_duration, current_count, last_user_id)
                VALUES (?, ?, ?, 0, NULL)
                ON CONFLICT(guild_id) DO UPDATE SET
                  channel_id = excluded.channel_id,
                  mute_duration = excluded.mute_duration
                """,
                [str(gid), channel_id or "", mute_duration],
            )
    except Exception as e:
        logger.warning(f"[Turso] push_counting: {e}")

def pull_counting_settings_from_turso() -> None:
    """官網改頻道／mute → 寫入本機；不覆蓋數到哪。"""
    if not turso_enabled():
        return
    client = _get_turso()
    if client is None:
        return
    try:
        rows = turso_query(
            "SELECT guild_id, channel_id, mute_duration FROM counting_settings"
        )
        conn = db_connect()
        cur = conn.cursor()
        for r in rows:
            if hasattr(r, "keys"):
                gid, ch, mute = r["guild_id"], r["channel_id"], r["mute_duration"]
            else:
                gid, ch, mute = r[0], r[1], r[2]
            cur.execute(
                "SELECT 1 FROM counting_settings WHERE guild_id = ?",
                (str(gid),),
            )
            if cur.fetchone():
                cur.execute(
                    """
                    UPDATE counting_settings
                    SET channel_id = ?, mute_duration = ?
                    WHERE guild_id = ?
                    """,
                    (ch or "", mute, str(gid)),
                )
            else:
                cur.execute(
                    """
                    INSERT INTO counting_settings (guild_id, channel_id, current_count, last_user_id, mute_duration)
                    VALUES (?, ?, 0, NULL, ?)
                    """,
                    (str(gid), ch or "", mute),
                )
        conn.commit()
        conn.close()
    except Exception as e:
        logger.warning(f"[Turso] pull_counting: {e}")

def pull_auto_ban_from_turso() -> list[tuple[str, str]]:
    """回傳 [(guild_id, ban_channel_id), ...] 需要貼 DON'T type here 的項目。"""
    if not turso_enabled():
        return []          # 原本是 return，改成 []
    client = _get_turso()
    if client is None:
        return []          # 同上
    try:
        need_announce: list[tuple[str, str]] = []   # ← 加這行
        turso_ensure_schema()
        rows = turso_query(
            "SELECT guild_id, enabled, ban_channel_id, notify_channel_id, set_by, updated_at "
            "FROM auto_ban_settings"
        )
        remote = {}
        for r in rows:
            if hasattr(r, "keys"):
                gid = str(r["guild_id"])
                remote[gid] = {
                    "enabled": int(r["enabled"] or 0),
                    "ban_channel_id": r["ban_channel_id"],
                    "notify_channel_id": r["notify_channel_id"],
                    "set_by": r["set_by"],
                    "updated_at": r["updated_at"],
                }
            else:
                gid = str(r[0])
                remote[gid] = {
                    "enabled": int(r[1] or 0),
                    "ban_channel_id": r[2],
                    "notify_channel_id": r[3],
                    "set_by": r[4],
                    "updated_at": r[5],
                }

        conn = db_connect()
        cur = conn.cursor()
        cur.execute(
            "SELECT guild_id, enabled, ban_channel_id, notify_channel_id, set_by, updated_at "
            "FROM auto_ban_settings"
        )
        local_rows = cur.fetchall()
        local = {
            str(r[0]): {
                "enabled": int(r[1] or 0),
                "ban_channel_id": r[2],
                "notify_channel_id": r[3],
                "set_by": r[4],
                "updated_at": r[5],
            }
            for r in local_rows
        }

        changed = 0
        # 遠端有的 → UPSERT（僅當遠端較新或本機沒有）
        for gid, rv in remote.items():
            lv = local.get(gid)
            if lv is not None:
                ru = str(rv.get("updated_at") or "")
                lu = str(lv.get("updated_at") or "")
                if ru and lu and ru <= lu:
                    continue

            old_en = int(lv["enabled"]) if lv else 0
            old_ch = str(lv["ban_channel_id"] or "") if lv else ""
            cur.execute(
                """
                INSERT INTO auto_ban_settings (
                    guild_id, enabled, ban_channel_id, notify_channel_id, set_by, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(guild_id) DO UPDATE SET
                    enabled = excluded.enabled,
                    ban_channel_id = excluded.ban_channel_id,
                    notify_channel_id = excluded.notify_channel_id,
                    set_by = excluded.set_by,
                    updated_at = excluded.updated_at
                """,
                (
                    gid,
                    1 if rv["enabled"] else 0,
                    rv["ban_channel_id"],
                    rv["notify_channel_id"],
                    rv["set_by"],
                    rv["updated_at"]
                    or datetime.datetime.utcnow().isoformat(),
                ),
            )
            changed += 1

            new_en = 1 if rv["enabled"] else 0
            new_ch = str(rv.get("ban_channel_id") or "").strip()
            if new_en and new_ch and (old_en != 1 or old_ch != new_ch):
                need_announce.append((gid, new_ch))

        conn.commit()
        conn.close()
        if changed:
            logger.info(f"[Turso] auto_ban pull applied rows={changed}")
        return need_announce
    except Exception as e:
        logger.warning(f"[Turso] pull_auto_ban_from_turso: {e}")
        return []

def push_welcome_guild_to_turso(guild_id: str) -> None:
    """本機 welcome / welcome_roles / feature welcome → Turso（只動該服）。"""
    if _get_turso() is None:
        return
    gid = str(guild_id)
    try:
        turso_ensure_schema()
        try:
            client = _get_turso()
            if client is not None:
                turso_ensure_sync_meta()
        except Exception:
            pass
        conn = sqlite3.connect(DB_PATH)
        cur = conn.cursor()
        # 相容：可能還沒有 updated_at 欄
        try:
            cur.execute(
                "SELECT channel_id, w_title, w_desc, g_title, g_desc, updated_at "
                "FROM welcome WHERE guild_id = ?",
                (gid,),
            )
            row = cur.fetchone()
            has_ts = True
        except Exception:
            cur.execute(
                "SELECT channel_id, w_title, w_desc, g_title, g_desc "
                "FROM welcome WHERE guild_id = ?",
                (gid,),
            )
            row = cur.fetchone()
            has_ts = False
        cur.execute(
            "SELECT role_id FROM welcome_roles WHERE guild_id = ?",
            (gid,),
        )
        roles = [str(r[0]) for r in cur.fetchall()]
        cur.execute(
            "SELECT enabled FROM feature_toggles WHERE guild_id = ? AND feature = 'welcome'",
            (gid,),
        )
        ft = cur.fetchone()
        conn.close()
        enabled = 1 if (ft and int(ft[0] or 0)) else 0
        now_ms = int(time.time() * 1000)
        if row:
            if has_ts and len(row) >= 6:
                channel_id, w_title, w_desc, g_title, g_desc, updated_at = row
                ts = int(updated_at or 0) or now_ms
            else:
                channel_id, w_title, w_desc, g_title, g_desc = row
                ts = now_ms
            turso_execute(
                """
                INSERT INTO welcome (
                    guild_id, channel_id, w_title, w_desc, g_title, g_desc, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(guild_id) DO UPDATE SET
                    channel_id = excluded.channel_id,
                    w_title = excluded.w_title,
                    w_desc = excluded.w_desc,
                    g_title = excluded.g_title,
                    g_desc = excluded.g_desc,
                    updated_at = excluded.updated_at
                """,
                [
                    gid,
                    channel_id or "",
                    w_title or "",
                    w_desc or "",
                    g_title or "",
                    g_desc or "",
                    ts,
                ],
            )
        else:
            # 本機已 Reset／無列 → 遠端同服一列也刪掉，避免幽靈設定
            try:
                turso_execute("DELETE FROM welcome WHERE guild_id = ?", [gid])
            except Exception as de:
                logger.warning(f"[Turso] push_welcome delete empty guild={gid}: {de}")
        # 不論有無列：該服 roles 以本機為準（無列 = 清光）
        turso_execute(
            "DELETE FROM welcome_roles WHERE guild_id = ?",
            [gid],
        )
        for rid in roles:
            turso_execute(
                "INSERT INTO welcome_roles (guild_id, role_id) VALUES (?, ?)",
                [gid, rid],
            )
        turso_execute(
            """
            INSERT INTO feature_toggles (guild_id, feature, enabled)
            VALUES (?, 'welcome', ?)
            ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled
            """,
            [gid, enabled],
        )
        try:
            turso_touch_meta("welcome", gid, "bot")
            turso_touch_meta("welcome_roles", gid, "bot")
        except Exception:
            pass
        logger.info(f"[Turso] pushed welcome guild={gid}")
    except Exception as e:
        logger.warning(f"[Turso] push_welcome: {e}")
        
def pull_welcome_from_turso() -> None:
    """
    Dashboard welcome → 本機 SQLite。
    比對 updated_at，遠端較新才 UPSERT；roles 只重寫有變更的 guild。
    """
    if not turso_enabled():
        return
    if _get_turso() is None:
        return
    try:
        turso_ensure_schema()
        rows = turso_query(
            "SELECT guild_id, channel_id, w_title, w_desc, g_title, g_desc, updated_at "
            "FROM welcome"
        )
        remote = {}
        for r in rows:
            if hasattr(r, "keys"):
                gid = str(r["guild_id"])
                remote[gid] = {
                    "channel_id": r["channel_id"] or "",
                    "w_title": r["w_title"] or "",
                    "w_desc": r["w_desc"] or "",
                    "g_title": r["g_title"] or "",
                    "g_desc": r["g_desc"] or "",
                    "updated_at": _as_updated_at(r.get("updated_at") if hasattr(r, "get") else r["updated_at"]),
                }
            else:
                gid = str(r[0])
                remote[gid] = {
                    "channel_id": (r[1] or "") if len(r) > 1 else "",
                    "w_title": (r[2] or "") if len(r) > 2 else "",
                    "w_desc": (r[3] or "") if len(r) > 3 else "",
                    "g_title": (r[4] or "") if len(r) > 4 else "",
                    "g_desc": (r[5] or "") if len(r) > 5 else "",
                    "updated_at": _as_updated_at(r[6] if len(r) > 6 else 0),
                }

        conn = db_connect()
        cur = conn.cursor()
        # 本機 updated_at（沒欄位就當 0）
        local = {}
        try:
            cur.execute(
                "SELECT guild_id, channel_id, w_title, w_desc, g_title, g_desc, updated_at "
                "FROM welcome"
            )
            for r in cur.fetchall():
                local[str(r[0])] = {
                    "updated_at": _as_updated_at(r[6] if len(r) > 6 else 0),
                }
        except Exception:
            cur.execute(
                "SELECT guild_id FROM welcome"
            )
            for r in cur.fetchall():
                local[str(r[0])] = {"updated_at": 0}

        changed = 0
        for gid, rv in remote.items():
            lv = local.get(gid)
            if lv is not None and rv["updated_at"] and lv["updated_at"]:
                if rv["updated_at"] <= lv["updated_at"]:
                    continue
            try:
                cur.execute(
                    """
                    INSERT INTO welcome (
                        guild_id, channel_id, w_title, w_desc, g_title, g_desc, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(guild_id) DO UPDATE SET
                        channel_id = excluded.channel_id,
                        w_title = excluded.w_title,
                        w_desc = excluded.w_desc,
                        g_title = excluded.g_title,
                        g_desc = excluded.g_desc,
                        updated_at = excluded.updated_at
                    """,
                    (
                        gid,
                        rv["channel_id"],
                        rv["w_title"],
                        rv["w_desc"],
                        rv["g_title"],
                        rv["g_desc"],
                        rv["updated_at"] or int(time.time() * 1000),
                    ),
                )
            except Exception:
                # 尚無 updated_at 欄時的後備
                cur.execute(
                    """
                    INSERT OR REPLACE INTO welcome (
                        guild_id, channel_id, w_title, w_desc, g_title, g_desc
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        gid,
                        rv["channel_id"],
                        rv["w_title"],
                        rv["w_desc"],
                        rv["g_title"],
                        rv["g_desc"],
                    ),
                )
            # 該 guild 角色：只刪這個服再塞遠端
            cur.execute("DELETE FROM welcome_roles WHERE guild_id = ?", (gid,))
            try:
                role_rows = turso_query(
                    "SELECT role_id FROM welcome_roles WHERE guild_id = ?",
                    [gid],
                )
                for rr in role_rows:
                    rid = rr["role_id"] if hasattr(rr, "keys") else rr[0]
                    cur.execute(
                        "INSERT OR IGNORE INTO welcome_roles (guild_id, role_id) VALUES (?, ?)",
                        (gid, str(rid)),
                    )
            except Exception as re:
                logger.warning(f"[Turso] pull_welcome roles {gid}: {re}")
            # 開關
            try:
                ft_rows = turso_query(
                    "SELECT enabled FROM feature_toggles WHERE guild_id = ? AND feature = 'welcome'",
                    [gid],
                )
                if ft_rows:
                    r0 = ft_rows[0]
                    en = int((r0["enabled"] if hasattr(r0, "keys") else r0[0]) or 0)
                    cur.execute(
                        """
                        INSERT INTO feature_toggles (guild_id, feature, enabled)
                        VALUES (?, 'welcome', ?)
                        ON CONFLICT(guild_id, feature) DO UPDATE SET enabled = excluded.enabled
                        """,
                        (gid, 1 if en else 0),
                    )
            except Exception:
                pass
            changed += 1

        conn.commit()
        conn.close()
        if changed:
            logger.info(f"[Turso] pull_welcome updated {changed} guild(s)")
    except Exception as e:
        logger.warning(
            f"[Turso] pull_welcome_from_turso: {type(e).__name__}: {e}"
        )

def push_guild_bot_profile_to_turso(guild_id: str) -> None:
    """本機 guild_bot_profile 單列 → Turso（dashboard 可讀到）。"""
    if not turso_enabled():
        return
    if _get_turso() is None:
        return
    gid = str(guild_id)
    try:
        turso_ensure_schema()
        conn = db_connect()
        cur = conn.cursor()
        cur.execute(
            "SELECT guild_id, nick, bio, font_id, effect_id, colors_json, "
            "enabled, updated_at, updated_by, COALESCE(ai_persona, ''), "
            "COALESCE(level_bg_url, ''), COALESCE(level_watermark, 1) "
            "FROM guild_bot_profile WHERE guild_id = ?",
            (gid,),
        )
        row = cur.fetchone()
        conn.close()
        if not row:
            # 本機沒列：可選刪遠端；customize 通常至少有存過才 push，這裡直接 return
            return
        turso_execute(
            """
            INSERT INTO guild_bot_profile (
                guild_id, nick, bio, font_id, effect_id, colors_json,
                enabled, updated_at, updated_by, ai_persona,
                level_bg_url, level_watermark
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(guild_id) DO UPDATE SET
                nick = excluded.nick,
                bio = excluded.bio,
                font_id = excluded.font_id,
                effect_id = excluded.effect_id,
                colors_json = excluded.colors_json,
                enabled = excluded.enabled,
                updated_at = excluded.updated_at,
                updated_by = excluded.updated_by,
                ai_persona = excluded.ai_persona,
                level_bg_url = excluded.level_bg_url,
                level_watermark = excluded.level_watermark
            """,
            (
                str(row[0]),
                row[1] or "",
                row[2] or "",
                int(row[3] or 11),
                int(row[4] or 1),
                row[5] or "[]",
                int(row[6] or 0),
                row[7]
                or datetime.datetime.now(datetime.timezone.utc).isoformat(),
                row[8] or "bot",
                (row[9] or "")[:500],
                (row[10] or "")[:500],
                int(row[11]) if row[11] is not None and int(row[11]) == 0 else 1,
            ),
        )
        try:
            turso_touch_meta("guild_bot_profile", gid, "bot")
        except Exception:
            pass
        logger.info(f"[Turso] pushed guild_bot_profile guild={gid}")
    except Exception as e:
        logger.warning(f"[Turso] push_guild_bot_profile: {e}")


def pull_guild_bot_profile_from_turso() -> list[str]:
    """
    Dashboard / 他端 guild_bot_profile → 本機。
    比對 updated_at：遠端較新才 UPSERT；不 DELETE 整表。
    回傳本次有寫入的 guild_id，供 async 端套用 Discord。
    """
    if not turso_enabled():
        return []
    if _get_turso() is None:
        return []
    try:
        turso_ensure_schema()
        rows = turso_query(
            "SELECT guild_id, nick, bio, font_id, effect_id, colors_json, "
            "enabled, updated_at, updated_by, COALESCE(ai_persona, ''), "
            "COALESCE(level_bg_url, ''), COALESCE(level_watermark, 1) "
            "FROM guild_bot_profile"
        )
        remote = {}
        for r in rows:
            if hasattr(r, "keys"):
                gid = str(r["guild_id"])
                remote[gid] = {
                    "nick": r["nick"] or "",
                    "bio": r["bio"] or "",
                    "font_id": int(r["font_id"] or 11),
                    "effect_id": int(r["effect_id"] or 1),
                    "colors_json": r["colors_json"] or "[]",
                    "enabled": int(r["enabled"] or 0),
                    "updated_at": str(r["updated_at"] or ""),
                    "updated_by": r["updated_by"] or "",
                    "ai_persona": (r["ai_persona"] if "ai_persona" in r.keys() else "")
                    or "",
                    "level_bg_url": (r["level_bg_url"] if "level_bg_url" in r.keys() else "") or "",
                    "level_watermark": 0 if (r["level_watermark"] if "level_watermark" in r.keys() else 1) is not None and int(r["level_watermark"] if "level_watermark" in r.keys() else 1) == 0 else 1,
                }
            else:
                gid = str(r[0])
                remote[gid] = {
                    "nick": (r[1] or "") if len(r) > 1 else "",
                    "bio": (r[2] or "") if len(r) > 2 else "",
                    "font_id": int(r[3] or 11) if len(r) > 3 else 11,
                    "effect_id": int(r[4] or 1) if len(r) > 4 else 1,
                    "colors_json": (r[5] or "[]") if len(r) > 5 else "[]",
                    "enabled": int(r[6] or 0) if len(r) > 6 else 0,
                    "updated_at": str(r[7] or "") if len(r) > 7 else "",
                    "updated_by": (r[8] or "") if len(r) > 8 else "",
                    "ai_persona": ((r[9] or "") if len(r) > 9 else "")[:500],
                    "level_bg_url": ((r[10] or "") if len(r) > 10 else "")[:500],
                    "level_watermark": 0 if len(r) > 11 and r[11] is not None and int(r[11]) == 0 else 1,
                }
            remote[gid]["ai_persona"] = (remote[gid].get("ai_persona") or "")[:500]
            remote[gid]["level_bg_url"] = (remote[gid].get("level_bg_url") or "")[:500]

        conn = db_connect()
