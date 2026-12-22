"""Reading receipt mail must not stop the private agent's event loop.

UAT, 2026-12-22: ``pod.loop_stalled`` named the receipt HTML reader three times
and the first Email manifest load once. While the loop is held, chat and health
checks wait too. These tests pin where the work runs, not how fast it is.
"""

from __future__ import annotations

import threading
from typing import Any

import pytest

from hushh_mcp.services import gmail_live_receipts_service as live_module
from hushh_mcp.services import gmail_receipt_notice_service as notice_module
from tests.services.test_gmail_receipt_live_service import (  # noqa: F401 - autouse lock fixture
    _message,
    _model_for,
    _scan,
    _service,
    receipt_owner_locks,
)
from tests.test_gmail_receipt_notice import netflix_history
from tests.test_gmail_receipt_notice_service import (
    NOTICE,
    OWNER_TOKEN,
    FakeSession,
    Runner,
    run,
    service_for,
)


def _record_threads(monkeypatch: pytest.MonkeyPatch, module: Any, name: str) -> list[int]:
    real, seen = getattr(module, name), []

    def recorded(*args: Any, **kwargs: Any) -> Any:
        seen.append(threading.get_ident())
        return real(*args, **kwargs)

    monkeypatch.setattr(module, name, recorded)
    return seen


async def test_notice_check_reads_and_packs_mail_off_the_event_loop(monkeypatch):
    read = _record_threads(monkeypatch, notice_module, "message_evidence")
    packed = _record_threads(monkeypatch, notice_module, "build_packet")
    session = FakeSession("a@x.test", [*netflix_history(), NOTICE])

    result = await run(service_for(session, Runner()), session, ["n1", "n2", "n3"])

    assert [item["kind"] for item in result["findings"]] == ["inactive_plan"]
    # Three receipts the device named, plus the related mail the search found.
    assert len(read) >= 4 and len(packed) == 1
    assert threading.get_ident() not in {*read, *packed}


async def test_receipt_scan_reads_mail_off_the_event_loop(monkeypatch):
    read = _record_threads(monkeypatch, live_module, "_evidence")
    service = _service(
        [
            _message(
                f"r{index}",
                subject="Your Apple order receipt",
                sender="Apple <orders@apple.com>",
                body=f"Your Apple order receipt. Amount Paid USD {index}0.00",
            )
            for index in (1, 2)
        ]
    )

    async def extract(payload, _user, _token):
        return _model_for(payload)

    service._extractor = extract
    result = await _scan(service)

    assert sorted(item["amount"] for item in result["items"]) == [10, 20]
    assert len(read) >= 2 and threading.get_ident() not in read


async def test_first_batch_loads_the_email_manifest_off_the_event_loop(monkeypatch):
    loaded = _record_threads(monkeypatch, live_module, "load_email_gene")

    async def no_branches(**_kwargs):
        return []

    monkeypatch.setattr(live_module, "run_receipt_batches", no_branches)
    authority = type("Authority", (), {"user_id": "owner"})()
    await _service([])._project_candidates_batched(
        candidates=[], results=[], authority=authority, consent_token=OWNER_TOKEN
    )

    assert loaded and threading.get_ident() not in loaded
