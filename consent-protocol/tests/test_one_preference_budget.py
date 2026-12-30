from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, event, text

from api.middlewares import one_preference_budget as budget


async def test_concurrent_owner_budget(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path}/budget.db")
    # Hold the database clock still. A real minute boundary correctly opens a new window.
    event.listen(
        engine,
        "connect",
        lambda connection, _: connection.create_function("strftime", 2, lambda *_: "6000"),
    )
    monkeypatch.setattr(budget, "get_db", lambda: SimpleNamespace(engine=engine))
    with engine.begin() as connection:
        connection.execute(
            text(
                "CREATE TABLE vault_keys(user_id TEXT PRIMARY KEY, "
                "one_write_minute INTEGER, one_write_count INTEGER)"
            )
        )
        connection.execute(text("INSERT INTO vault_keys(user_id) VALUES ('a'), ('b')"))
    with ThreadPoolExecutor(6) as pool:
        assert sum(pool.map(budget._spend, ["a"] * 40)) == 30
    with pytest.raises(HTTPException) as exc:
        await budget.require_one_write_budget("a")
    assert exc.value.status_code == 429
    await budget.require_one_write_budget("b")
    with engine.begin() as connection:
        connection.execute(text("UPDATE vault_keys SET one_write_minute = 0"))
    await budget.require_one_write_budget("a")
    with pytest.raises(HTTPException) as missing:
        await budget.require_one_write_budget("missing")
    assert missing.value.status_code == 409
    assert "Retry-After" not in missing.value.headers
    engine.dispose()


@pytest.mark.parametrize(
    "payload",
    [{"setupCompleted": True}, {"oneChatOnboarding": {"version": 1, "status": "completed"}}],
)
async def test_preference_route_throttles_only_the_verified_owner(monkeypatch, payload):
    from api.routes.db_proxy import VaultPreStateUpdateRequest, vault_pre_vault_state

    attempts = []
    monkeypatch.setattr(budget, "_spend", lambda owner: attempts.append(owner))
    request = VaultPreStateUpdateRequest(userId="owner", **payload)
    with pytest.raises(HTTPException) as exc:
        await vault_pre_vault_state(request, firebase_uid="other")
    assert exc.value.status_code == 403
    assert not attempts
    with pytest.raises(HTTPException) as exc:
        await vault_pre_vault_state(request, firebase_uid="owner")
    assert exc.value.status_code == 429
    assert attempts == ["owner"]
