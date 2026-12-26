"""A per-owner write budget shared by workers, pods and retries."""

from fastapi import HTTPException
from sqlalchemy import text
from starlette.concurrency import run_in_threadpool

from db.db_client import get_db


def _spend(owner: str) -> bool:
    # The row lock serializes concurrent writers. Database time keeps the
    # window identical across hosts. Never fall back to a process counter.
    with get_db().engine.begin() as connection:
        minute = (
            "CAST(strftime('%s','now') AS INTEGER) / 60"
            if connection.dialect.name == "sqlite"
            else "floor(extract(epoch from statement_timestamp()) / 60)"
        )
        row = connection.execute(
            text(f"""
                UPDATE vault_keys
                SET one_write_minute = {minute},
                    one_write_count = CASE WHEN one_write_minute = {minute}
                        THEN one_write_count + 1 ELSE 1 END
                WHERE user_id = :owner AND (
                    one_write_minute IS NULL OR one_write_minute <> {minute}
                    OR one_write_count < 30
                )
                RETURNING 1
            """),
            {"owner": owner},
        ).first()
        if row is not None:
            return True
        if (
            connection.execute(
                text("SELECT 1 FROM vault_keys WHERE user_id = :owner"), {"owner": owner}
            ).first()
            is None
        ):
            raise HTTPException(
                status_code=409,
                detail="Finish account setup before updating preferences.",
                headers={"Cache-Control": "private, no-store"},
            )
        return False


async def require_one_write_budget(owner: str) -> None:
    if not await run_in_threadpool(_spend, owner):
        raise HTTPException(
            status_code=429,
            detail="Too many preference updates. Try again in a minute.",
            headers={"Retry-After": "60", "Cache-Control": "private, no-store"},
        )
