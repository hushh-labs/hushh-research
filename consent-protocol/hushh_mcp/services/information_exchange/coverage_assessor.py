# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Bounded inside-document statement period and coverage assessor.

Runs a single structured Gemini assessment call over bounded PDF text excerpts or bytes.
Zero local PyTorch, zero sentence-transformers, zero Tesseract OCR, zero ClamAV calls.
"""

from __future__ import annotations

import io
import json
import logging
import re
from collections.abc import Awaitable, Callable
from typing import Any, Literal

from .contracts import (
    MAX_EXCERPT_BYTES,
    MAX_PDF_BYTES,
    CandidateDocument,
    CoverageAssessment,
    ExchangeError,
    MatchedPeriodFile,
)

logger = logging.getLogger(__name__)

ModelAssessorPort = Callable[[str, list[str], list[dict[str, Any]]], Awaitable[dict[str, Any]]]

_YEAR_MONTH_RE = re.compile(r"\b(20\d{2})[-/](0[1-9]|1[0-2])\b")
_MONTH_YEAR_RE = re.compile(
    r"\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|"
    r"Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)"
    r"\s+(20\d{2})\b",
    re.IGNORECASE,
)
_YEAR_RE = re.compile(r"\b(20\d{2})\b")
_MONTH_MAP = {
    "jan": "01",
    "feb": "02",
    "mar": "03",
    "apr": "04",
    "may": "05",
    "jun": "06",
    "jul": "07",
    "aug": "08",
    "sep": "09",
    "oct": "10",
    "nov": "11",
    "dec": "12",
}


def extract_pdf_text_bounded(pdf_bytes: bytes, *, max_bytes: int = MAX_EXCERPT_BYTES) -> str:
    """Pure-Python bounded PDF text extraction (no Tesseract OCR, no ClamAV)."""
    if len(pdf_bytes) > MAX_PDF_BYTES:
        raise ExchangeError("pdf_exceeds_4mib_bound", status=413)
    if not pdf_bytes.startswith(b"%PDF"):
        return pdf_bytes[:max_bytes].decode("utf-8", errors="replace")

    extracted = ""
    try:
        import pdfplumber

        with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
            chunks: list[str] = []
            total = 0
            for page in pdf.pages[:40]:
                text = (page.extract_text() or "").strip()
                if not text:
                    continue
                chunks.append(text)
                total += len(text.encode("utf-8", errors="ignore"))
                if total >= max_bytes:
                    break
            extracted = "\n".join(chunks)
    except Exception as exc:  # noqa: BLE001 - fall back to empty excerpt safely
        logger.debug("information_exchange.pdf_extract_fallback err=%s", type(exc).__name__)
        extracted = ""

    encoded = extracted.encode("utf-8", errors="replace")[:max_bytes]
    return encoded.decode("utf-8", errors="ignore")


def _extract_periods_from_text(text: str) -> list[str]:
    found: set[str] = set()
    for year, month in _YEAR_MONTH_RE.findall(text):
        found.add(f"{year}-{month}")
    for month_name, year in _MONTH_YEAR_RE.findall(text):
        mm = _MONTH_MAP.get(month_name[:3].lower())
        if mm:
            found.add(f"{year}-{mm}")
    if not found:
        for year in _YEAR_RE.findall(text):
            found.add(year)
    return sorted(found)[:36]


def _deterministic_assess(
    query: str,
    requested_periods: list[str],
    candidates: list[CandidateDocument],
) -> CoverageAssessment:
    """Zero-token deterministic fallback when no LLM assessor is supplied or needed."""
    req_periods = sorted({p.strip() for p in requested_periods if p.strip()})
    if not req_periods:
        req_periods = _extract_periods_from_text(query)

    query_tokens = {
        tok
        for tok in re.findall(r"[a-z0-9]{3,}", query.lower())
        if tok not in {"all", "the", "and", "for", "from", "with", "statements", "documents"}
    }
    matched_files: list[MatchedPeriodFile] = []
    covered: set[str] = set()

    for doc in candidates:
        haystack = f"{doc.name}\n{doc.excerpt_text or ''}"
        doc_periods = _extract_periods_from_text(haystack)
        lower_hay = haystack.lower()
        keyword_hits = sum(1 for tok in query_tokens if tok in lower_hay)
        period_overlap = (
            [
                p
                for p in doc_periods
                if any(p.startswith(rp) or rp.startswith(p) for rp in req_periods)
            ]
            if req_periods
            else doc_periods
        )
        if keyword_hits > 0 or period_overlap:
            covered.update(period_overlap or doc_periods)
            matched_files.append(
                MatchedPeriodFile(
                    file_id=doc.file_id,
                    name=doc.name,
                    covered_periods=doc_periods[:24],
                    relevance_reason=(
                        f"Matched periods {', '.join(period_overlap[:6])}"
                        if period_overlap
                        else "Matched document title or content terms"
                    )[:240],
                    source_sha256=doc.source_sha256,
                )
            )

    if not matched_files:
        return CoverageAssessment(
            coverage_status="no_match",
            requested_periods=req_periods,
            covered_periods=[],
            missing_periods=req_periods,
            matched_files=[],
            summary="No connected documents matched the requested scope and period.",
        )

    missing = [
        rp for rp in req_periods if not any(c.startswith(rp) or rp.startswith(c) for c in covered)
    ]
    status: Literal["matched", "partial", "no_match"] = "matched" if not missing else "partial"
    summary = (
        f"Verified {len(matched_files)} matching document(s) covering all requested periods."
        if status == "matched"
        else (
            f"Found {len(matched_files)} document(s); missing requested period(s): "
            + ", ".join(missing[:6])
        )
    )
    return CoverageAssessment(
        coverage_status=status,
        requested_periods=req_periods,
        covered_periods=sorted(covered)[:36],
        missing_periods=missing[:36],
        matched_files=matched_files[:25],
        summary=summary[:400],
    )


async def _default_gemini_assessor(
    query: str,
    requested_periods: list[str],
    candidate_payloads: list[dict[str, Any]],
) -> dict[str, Any]:
    """Single structured Gemini call for inside-document period & coverage verification."""
    import os

    from google import genai

    from hushh_mcp.runtime_providers.gemini_config import resolve_fleet_model_name

    api_key = os.environ.get("GEMINI_API_KEY") or ""
    if not api_key.strip():
        raise ExchangeError("gemini_api_key_unavailable", status=503)
    client = genai.Client(api_key=api_key.strip())
    model = resolve_fleet_model_name(None)
    prompt = json.dumps(
        {
            "task": "Verify which candidate documents actually cover the requested statement periods.",
            "rules": [
                "Inspect inside-document excerpts, not filenames alone.",
                "Return strict JSON with keys: coverage_status (matched|partial|no_match), "
                "requested_periods, covered_periods, missing_periods, matched_files "
                "([{file_id, name, covered_periods, relevance_reason}]), summary.",
                "Never fabricate coverage for missing periods.",
            ],
            "query": query,
            "requested_periods": requested_periods,
            "candidates": candidate_payloads,
        },
        ensure_ascii=False,
    )
    response = await client.aio.models.generate_content(
        model=model,
        contents=prompt,
        config={"response_mime_type": "application/json", "temperature": 0.0},
    )
    raw = getattr(response, "text", None) or "{}"
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("structured assessment must be a JSON object")
    return parsed


class CoverageAssessor:
    """Verifies actual inside-document statement periods via one structured Gemini call."""

    def __init__(
        self,
        *,
        model_port: ModelAssessorPort | None = None,
        use_model: bool = True,
    ) -> None:
        self._model_port = model_port
        self._use_model = use_model

    async def assess(
        self,
        *,
        query: str,
        requested_periods: list[str],
        candidates: list[CandidateDocument],
    ) -> CoverageAssessment:
        if not candidates:
            return _deterministic_assess(query, requested_periods, [])

        if not self._use_model:
            return _deterministic_assess(query, requested_periods, candidates)

        port = self._model_port or _default_gemini_assessor
        payloads = [
            {
                "file_id": doc.file_id,
                "name": doc.name,
                "mime_type": doc.mime_type,
                "modified_time": doc.modified_time,
                "excerpt_text": (doc.excerpt_text or "")[:MAX_EXCERPT_BYTES],
            }
            for doc in candidates[:25]
        ]
        sha_by_id = {doc.file_id: doc.source_sha256 for doc in candidates}

        try:
            raw = await port(query, requested_periods, payloads)
            matched_raw = raw.get("matched_files") or []
            matched_files = [
                MatchedPeriodFile(
                    file_id=str(item["file_id"]),
                    name=str(item["name"]),
                    covered_periods=[str(p) for p in (item.get("covered_periods") or [])][:36],
                    relevance_reason=str(item.get("relevance_reason") or "")[:240],
                    source_sha256=sha_by_id.get(str(item["file_id"])),
                )
                for item in matched_raw
                if isinstance(item, dict) and str(item.get("file_id") or "") in sha_by_id
            ]
            return CoverageAssessment(
                coverage_status=raw["coverage_status"],
                requested_periods=[
                    str(p) for p in (raw.get("requested_periods") or requested_periods)
                ][:36],
                covered_periods=[str(p) for p in (raw.get("covered_periods") or [])][:36],
                missing_periods=[str(p) for p in (raw.get("missing_periods") or [])][:36],
                matched_files=matched_files[:25],
                summary=str(raw.get("summary") or "Coverage verified.")[:400],
            )
        except Exception as exc:  # noqa: BLE001 - degrade safely to deterministic check
            logger.warning(
                "information_exchange.coverage_model_fallback err=%s", type(exc).__name__
            )
            return _deterministic_assess(query, requested_periods, candidates)
