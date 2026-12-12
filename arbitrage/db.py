"""Supabase の読み書き: 設定 (arbitrage_settings) の読み込みと、結果 (arbitrage_runs / arbitrage_results) の保存。

service_role キーを使う (RLS を通らない)。
"""

from __future__ import annotations

import logging
import os
from datetime import datetime, timezone

from supabase import Client, create_client

from .config import ConfigError

logger = logging.getLogger(__name__)

BATCH_SIZE = 500
ON_CONFLICT = "run_id,store_id,item_code"


class DbConfigError(RuntimeError):
    pass


def get_client() -> Client:
    url, key = os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_KEY")
    if not url or not key:
        raise DbConfigError("SUPABASE_URL / SUPABASE_KEY が未設定 (.env に service_role キーを置く)")
    return create_client(url, key)


def fetch_settings(client: Client) -> dict:
    """arbitrage_settings の 1 行から設定 JSON を読む (検証は config.parse_settings)"""
    try:
        data = client.table("arbitrage_settings").select("config").limit(1).execute().data
    except Exception as e:   # 通信・権限・テーブル未作成など。原因を付けて設定エラーとして報告する
        raise ConfigError(f"Supabase から設定 (arbitrage_settings) を読めない: {e}。"
                          "テーブルが無ければ db/arbitrage_settings.sql を実行する") from e
    if not data:
        raise ConfigError("Supabase に設定がまだ無い。結果ページの設定画面で保存してください "
                          "(ファイルで指定するなら --config-file)")
    config = data[0].get("config")
    if not isinstance(config, dict):
        raise ConfigError("Supabase の設定 (arbitrage_settings.config) が壊れている。"
                          "結果ページの設定画面で保存し直してください")
    return config


def create_run(client: Client, config: dict, coupon_margin: float, jan_count: int) -> int:
    row = {"config": config, "coupon_margin": coupon_margin, "jan_count": jan_count, "status": "running"}
    data = client.table("arbitrage_runs").insert(row).execute().data
    return data[0]["id"]


def upsert_results(client: Client, run_id: int, rows: list[dict]) -> int:
    """同じ run に何度書いても二重にならない (再開用)。バッチ内の同一キーは先勝ちで除く"""
    unique: dict[tuple, dict] = {}
    for row in rows:
        unique.setdefault((row["store_id"], row["item_code"]), {**row, "run_id": run_id})
    payload = list(unique.values())
    for i in range(0, len(payload), BATCH_SIZE):
        batch = payload[i:i + BATCH_SIZE]
        # 列が未追加 (db/arbitrage.sql の alter を実行していない) なら、その列を外して保存し、結果を失わない。
        # 未追加の列が複数あっても 1 つずつ外してやり直す
        for _ in range(len(OPTIONAL_RESULT_COLUMNS) + 1):
            try:
                client.table("arbitrage_results").upsert(payload[i:i + BATCH_SIZE], on_conflict=ON_CONFLICT).execute()
                break
            except Exception as e:
                missing = _missing_column(e, OPTIONAL_RESULT_COLUMNS)
                if missing is None or not any(missing in row for row in payload):
                    raise
                logger.warning("arbitrage_results に列 %s が無いので外して保存する (db/arbitrage.sql を実行する)", missing)
                payload = [{k: v for k, v in row.items() if k != missing} for row in payload]
    return len(payload)


OPTIONAL_RESULT_COLUMNS = ("premium_price", "delivery_text")   # 後から足した列。無い DB でも保存は続ける


def _missing_column(error: Exception, candidates: tuple[str, ...]) -> str | None:
    """PostgREST の「列が無い」エラー (PGRST204) なら、その列名を返す"""
    text = str(error)
    if "PGRST204" not in text and "column" not in text.lower():
        return None
    return next((c for c in candidates if c in text), None)


def update_run_counts(client: Client, run_id: int, candidate_count: int, result_count: int) -> None:
    """途中保存: status は running のまま件数だけ更新する (結果ページの一覧に「実行中 (N 件)」と出る)"""
    client.table("arbitrage_runs").update({
        "candidate_count": candidate_count,
        "result_count": result_count,
    }).eq("id", run_id).execute()


def mark_run_interrupted(client: Client, run_id: int) -> None:
    """中断 (Blocked / 読み取り失敗 / Ctrl+C) で途中結果だけが入っている run を failed にする。
    status が running の行だけ。再開して完走すれば finish_run が completed に戻す"""
    client.table("arbitrage_runs").update({"status": "failed"}).eq("id", run_id).eq("status", "running").execute()


def delete_results_below(client: Client, run_id: int, min_profit: int) -> None:
    """途中保存で入った行のうち、今回の --min-profit 未満の行を消す (再開時に下限を上げた場合の残り)"""
    client.table("arbitrage_results").delete().eq("run_id", run_id).lt("profit", min_profit).execute()


def finish_run(client: Client, run_id: int, candidate_count: int, result_count: int) -> None:
    client.table("arbitrage_runs").update({
        "status": "completed",
        "finished_at": datetime.now(timezone.utc).isoformat(),
        "candidate_count": candidate_count,
        "result_count": result_count,
    }).eq("id", run_id).execute()


# ---- リサーチ依頼 (arbitrage_research_requests) と待ち受けの状態 (arbitrage_worker_state) ----
# スキーマは db/arbitrage_research.sql

REQUESTS = "arbitrage_research_requests"
WORKER_STATE = "arbitrage_worker_state"


def fetch_request(client: Client, request_id: int) -> dict | None:
    data = client.table(REQUESTS).select("*").eq("id", request_id).limit(1).execute().data
    return data[0] if data else None


def fetch_requests_by_status(client: Client, status: str) -> list[dict]:
    """その状態の依頼を古い順に返す"""
    return client.table(REQUESTS).select("*").eq("status", status).order("id").execute().data or []


def update_request(client: Client, request_id: int, fields: dict, only_status: str | None = None) -> dict | None:
    """依頼行を更新し、更新後の行を返す (cancel_requested の確認に使う)。

    only_status を付けると、その状態の行だけを更新する (他で先に進められていたら None)。
    """
    query = client.table(REQUESTS).update(fields).eq("id", request_id)
    if only_status is not None:
        query = query.eq("status", only_status)
    data = query.execute().data
    return data[0] if data else None


def fetch_worker_state(client: Client) -> dict | None:
    data = client.table(WORKER_STATE).select("*").limit(1).execute().data
    return data[0] if data else None


def upsert_worker_state(client: Client, fields: dict) -> None:
    """待ち受けの状態 (常に 1 行) を作る / 渡した列だけ更新する"""
    client.table(WORKER_STATE).upsert({**fields, "singleton": True}, on_conflict="singleton").execute()


# ---- 店舗リストのスナップショット (arbitrage_store_lists) ----
# スキーマは db/arbitrage_store_lists.sql。python -m tools.yahoo_pp.refresh が書く

STORE_LISTS = "arbitrage_store_lists"


def insert_store_list(client: Client, row: dict) -> int:
    """スナップショット 1 行を insert し、その id を返す"""
    data = client.table(STORE_LISTS).insert(row).execute().data
    return data[0]["id"]
