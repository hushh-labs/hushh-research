"""A per-owner write budget shared by workers, pods and retries."""

from fastapi import HTTPException
from sqlalchemy import (
    ColumnElement,
    case,
    column,
    literal,
    literal_column,
    or_,
    select,
    table,
    update,
)
from starlette.concurrency import run_in_threadpool

from db.db_client import get_db

_vault_keys = table(
    "vault_keys", column("user_id"), column("one_write_minute"), column("one_write_count")
)


def _spend(owner: str) -> bool:
    # The row lock serializes concurrent writers. Database time keeps the
    # window identical across hosts. Never fall back to a process counter.
    with get_db().engine.begin() as connection:
        minute: ColumnElement[int] = literal_column(
            "CAST(strftime('%s','now') AS INTEGER) / 60"
            if connection.dialect.name == "sqlite"
            else "floor(extract(epoch from statement_timestamp()) / 60)"
        )
        keys = _vault_keys.c
        owned = keys.user_id == owner
        spend = (
            update(_vault_keys)
            .where(
                owned,
                or_(
                    keys.one_write_minute.is_(None),
                    keys.one_write_minute != minute,
                    keys.one_write_count < 30,
                ),
            )
            .values(
                one_write_minute=minute,
                one_write_count=case(
                    (keys.one_write_minute == minute, keys.one_write_count + 1), else_=1
                ),
            )
            .returning(literal(1))
        )
        if connection.execute(spend).first() is not None:
            return True
        if connection.execute(select(keys.user_id).where(owned)).first() is None:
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
