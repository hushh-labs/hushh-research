# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Hermetic tests for Information Exchange ConnectorReader, CoverageAssessor & Dispatcher."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from hushh_mcp.services.external_connector_google_oauth import DriveOAuthError
from hushh_mcp.services.external_mcp_client import ExternalMcpToolResult
from hushh_mcp.services.information_exchange.connector_reader import ConnectorReader
from hushh_mcp.services.information_exchange.contracts import (
    MAX_EXCERPT_BYTES,
    MAX_PDF_BYTES,
    CandidateDocument,
    PreparationRequest,
)
from hushh_mcp.services.information_exchange.coverage_assessor import (
    CoverageAssessor,
    extract_pdf_text_bounded,
)
from hushh_mcp.services.information_exchange.preparation_dispatcher import PreparationDispatcher


class _FakeDriveTransport:
    def __init__(self, files: list[dict[str, Any]], *, fail_first_rate_limit: bool = False) -> None:
        self._files = files
        self._fail_once = fail_first_rate_limit
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.in_flight = 0
        self.peak_concurrency = 0

    async def call_tool(
        self, *, user_id: str, tool_name: str, arguments: dict[str, Any]
    ) -> ExternalMcpToolResult:
        self.calls.append((tool_name, arguments))
        if tool_name == "search_files":
            if self._fail_once:
                self._fail_once = False
                raise DriveOAuthError("rate_limited", status_code=429)
            return ExternalMcpToolResult(
                is_error=False,
                payload={"files": self._files, "nextPageToken": "tok_page_2"},
                truncated=False,
            )
        if tool_name == "get_file_metadata":
            self.in_flight += 1
            self.peak_concurrency = max(self.peak_concurrency, self.in_flight)
            await asyncio.sleep(0.01)
            self.in_flight -= 1
            f = next(item for item in self._files if item["id"] == arguments["fileId"])
            return ExternalMcpToolResult(
                is_error=False,
                payload={"id": f["id"], "size": f.get("size", 1024), "headRevisionId": "rev-1"},
                truncated=False,
            )
        if tool_name == "read_file_content":
            f = next(item for item in self._files if item["id"] == arguments["fileId"])
            return ExternalMcpToolResult(
                is_error=False,
                payload={"text": f.get("text", "Statement Jan 2025")},
                truncated=False,
            )
        raise AssertionError(f"unexpected tool {tool_name}")


@pytest.mark.asyncio
async def test_connector_reader_bounds_concurrency_size_and_retries_429():
    oversized = MAX_PDF_BYTES + 10
    long_text = "A" * (MAX_EXCERPT_BYTES + 500)
    files = [
        {
            "id": f"f{i}",
            "name": f"schwab-2025-0{i}.pdf",
            "mimeType": "application/pdf",
            "size": 2048,
            "text": f"Brokerage statement 2025-0{i}",
        }
        for i in range(1, 7)
    ] + [
        {
            "id": "f_big",
            "name": "huge.pdf",
            "mimeType": "application/pdf",
            "size": oversized,
            "text": "skip",
        },
        {
            "id": "f_long",
            "name": "long.txt",
            "mimeType": "text/plain",
            "size": 4096,
            "text": long_text,
        },
    ]
    transport = _FakeDriveTransport(files, fail_first_rate_limit=True)
    sleeps: list[float] = []

    async def _fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    reader = ConnectorReader(
        transport_resolver=lambda _uid: transport,
        max_concurrency=3,
        sleep=_fake_sleep,
        jitter=lambda lo, hi: hi,
    )
    page = await reader.search_and_inspect(
        owner_user_id="owner-1",
        query="2025 brokerage statements",
        max_candidates=10,
    )

    assert len(sleeps) == 1  # retried the 429 once
    assert transport.peak_concurrency <= 3
    assert page.next_page_token == "tok_page_2"
    assert page.capped_count == 1  # f_big dropped
    ids = {doc.file_id for doc in page.candidates}
    assert "f_big" not in ids
    long_doc = next(doc for doc in page.candidates if doc.file_id == "f_long")
    assert long_doc.truncated is True
    assert len((long_doc.excerpt_text or "").encode("utf-8")) <= MAX_EXCERPT_BYTES


@pytest.mark.asyncio
async def test_coverage_assessor_uses_single_model_call_and_reports_partial_gaps():
    candidates = [
        CandidateDocument(
            file_id="f1",
            name="schwab_jan.pdf",
            mime_type="application/pdf",
            size_bytes=1200,
            excerpt_text="Charles Schwab Brokerage Statement January 2025",
        ),
        CandidateDocument(
            file_id="f2",
            name="schwab_feb.pdf",
            mime_type="application/pdf",
            size_bytes=1200,
            excerpt_text="Charles Schwab Brokerage Statement February 2025",
        ),
    ]
    calls = 0

    async def _fake_gemini(
        query: str, periods: list[str], payloads: list[dict[str, Any]]
    ) -> dict[str, Any]:
        nonlocal calls
        calls += 1
        assert len(payloads) == 2
        return {
            "coverage_status": "partial",
            "requested_periods": periods,
            "covered_periods": ["2025-01", "2025-02"],
            "missing_periods": ["2025-03"],
            "matched_files": [
                {
                    "file_id": "f1",
                    "name": "schwab_jan.pdf",
                    "covered_periods": ["2025-01"],
                    "relevance_reason": "Jan statement",
                },
                {
                    "file_id": "f2",
                    "name": "schwab_feb.pdf",
                    "covered_periods": ["2025-02"],
                    "relevance_reason": "Feb statement",
                },
            ],
            "summary": "Found Jan and Feb 2025; missing March 2025.",
        }

    assessor = CoverageAssessor(model_port=_fake_gemini)
    result = await assessor.assess(
        query="Q1 2025 Schwab brokerage statements",
        requested_periods=["2025-01", "2025-02", "2025-03"],
        candidates=candidates,
    )
    assert calls == 1
    assert result.coverage_status == "partial"
    assert result.missing_periods == ["2025-03"]
    assert len(result.matched_files) == 2


@pytest.mark.asyncio
async def test_coverage_assessor_degrades_deterministically_on_model_error():
    candidates = [
        CandidateDocument(
            file_id="f1",
            name="tax_2025.pdf",
            mime_type="application/pdf",
            size_bytes=800,
            excerpt_text="Form 1099-B Tax Statement for 2025-01",
        )
    ]

    async def _failing_model(*_args: Any) -> dict[str, Any]:
        raise RuntimeError("vertex_timeout")

    result = await CoverageAssessor(model_port=_failing_model).assess(
        query="2025 tax statements",
        requested_periods=["2025-01", "2025-02"],
        candidates=candidates,
    )
    assert result.coverage_status == "partial"
    assert "2025-01" in result.covered_periods
    assert "2025-02" in result.missing_periods


def test_extract_pdf_text_bounded_rejects_oversized_pdf():
    from hushh_mcp.services.information_exchange.contracts import ExchangeError

    with pytest.raises(ExchangeError) as exc:
        extract_pdf_text_bounded(b"%PDF-" + b"x" * MAX_PDF_BYTES)
    assert exc.value.code == "pdf_exceeds_4mib_bound"


@pytest.mark.asyncio
async def test_dispatcher_routes_private_pods_without_409_and_honors_session_lockdown():
    dispatched: list[tuple[str, str, dict[str, Any]]] = []

    async def _pod_relay(uid: str, mode: str, body: dict[str, Any]) -> dict[str, Any]:
        dispatched.append((uid, mode, body))
        return {
            "request_id": body["request_id"],
            "status": "ready",
            "execution_mode": "pod_direct",
            "hosting_mode": mode,
            "scanned_count": 2,
            "assessment": {
                "coverage_status": "matched",
                "requested_periods": ["2025-01"],
                "covered_periods": ["2025-01"],
                "missing_periods": [],
                "matched_files": [],
                "summary": "Verified in owner pod.",
            },
        }

    req = PreparationRequest(
        request_id="req_pod_001",
        query="2025 brokerage statements",
        requested_periods=["2025-01"],
    )
    for mode in ("byoc", "hussh_pods", "puppy"):
        dispatcher = PreparationDispatcher(
            placement_resolver=lambda _u, m=mode: asyncio.sleep(0, result=m),
            pod_relay=_pod_relay,
            in_pod_override=False,
        )
        res = await dispatcher.prepare(owner_user_id="owner-private", request=req)
        assert res.status == "ready"
        assert res.execution_mode == "pod_direct"
        assert res.hosting_mode == mode

    assert len(dispatched) == 3

    # Session-only lockdown must pause calmly without touching Drive or pod relay.
    locked_dispatcher = PreparationDispatcher(
        placement_resolver=lambda _u: asyncio.sleep(0, result="hussh_pods"),
        session_lock_check=lambda _u: asyncio.sleep(0, result=True),
        pod_relay=_pod_relay,
        in_pod_override=False,
    )
    locked = await locked_dispatcher.prepare(owner_user_id="owner-private", request=req)
    assert locked.status == "session_locked"
    assert locked.assessment is None
    assert len(dispatched) == 3


def test_information_exchange_modules_enforce_400_line_bacterial_limit():
    pkg_dir = Path(__file__).resolve().parents[2] / "hushh_mcp/services/information_exchange"
    files = sorted(pkg_dir.glob("*.py"))
    assert len(files) >= 6
    for path in files:
        lines = path.read_text(encoding="utf-8").splitlines()
        assert len(lines) <= 400, (
            f"{path.name} exceeded 400-line bacterial limit ({len(lines)} lines)"
        )
