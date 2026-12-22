"""Canonical Kai stream contract tests."""

from __future__ import annotations

import importlib.util
import json
import sys
from decimal import Decimal
from pathlib import Path

_ROOT = Path(__file__).resolve().parents[1]
_STREAMING_SPEC = importlib.util.spec_from_file_location(
    "kai_streaming_contract_module",
    _ROOT / "api/routes/finance/_streaming.py",
)
if _STREAMING_SPEC is None or _STREAMING_SPEC.loader is None:
    raise RuntimeError("Unable to load _streaming module for tests")
_STREAMING_MODULE = importlib.util.module_from_spec(_STREAMING_SPEC)
sys.modules[_STREAMING_SPEC.name] = _STREAMING_MODULE
_STREAMING_SPEC.loader.exec_module(_STREAMING_MODULE)

CanonicalSSEStream = _STREAMING_MODULE.CanonicalSSEStream
parse_json_with_single_repair = _STREAMING_MODULE.parse_json_with_single_repair


def _parse_frame_data(frame: dict[str, str]) -> dict:
    assert "event" in frame
    assert "id" in frame
    assert "data" in frame
    return json.loads(frame["data"])


def test_canonical_stream_event_envelope_shape():
    stream = CanonicalSSEStream("portfolio_import")
    frame = stream.event("stage", {"stage": "uploading"})
    envelope = _parse_frame_data(frame)

    assert frame["event"] == "stage"
    assert frame["id"] == "1"
    assert envelope["schema_version"] == "1.0"
    assert envelope["stream_kind"] == "portfolio_import"
    assert envelope["seq"] == 1
    assert envelope["event"] == "stage"
    assert envelope["terminal"] is False
    assert envelope["payload"]["stage"] == "uploading"
    assert envelope["payload"]["stream_id"] == envelope["stream_id"]
    assert envelope["payload"]["request_id"].startswith("req_")
    assert envelope["payload"]["phase"] == "uploading"
    assert envelope["payload"]["progress_pct"] >= 0


def test_canonical_stream_sequence_and_terminal_flags():
    stream = CanonicalSSEStream("stock_analyze")

    first = _parse_frame_data(stream.event("agent_start", {"agent": "fundamental"}))
    second = _parse_frame_data(stream.event("agent_token", {"agent": "fundamental", "text": "a"}))
    terminal = _parse_frame_data(stream.event("decision", {"decision": "buy"}, terminal=True))

    assert first["stream_id"] == second["stream_id"] == terminal["stream_id"]
    assert [first["seq"], second["seq"], terminal["seq"]] == [1, 2, 3]
    assert first["terminal"] is False
    assert second["terminal"] is False
    assert terminal["terminal"] is True
    assert terminal["event"] == "decision"


def test_all_stream_kinds_emit_valid_envelopes():
    for stream_kind in ("portfolio_import", "portfolio_optimize", "stock_analyze"):
        stream = CanonicalSSEStream(stream_kind)  # type: ignore[arg-type]
        envelope = _parse_frame_data(stream.event("stage", {"status": "ok"}))
        assert envelope["stream_kind"] == stream_kind
        assert isinstance(envelope["payload"], dict)


def test_canonical_stream_progress_is_monotonic_and_terminal_complete_is_100():
    stream = CanonicalSSEStream("portfolio_import")
    first = _parse_frame_data(stream.event("stage", {"stage": "uploading"}))
    second = _parse_frame_data(stream.event("stage", {"stage": "indexing"}))
    third = _parse_frame_data(stream.event("stage", {"stage": "scanning"}))
    fourth = _parse_frame_data(stream.event("stage", {"stage": "thinking"}))
    fifth = _parse_frame_data(stream.event("stage", {"stage": "extracting"}))
    sixth = _parse_frame_data(stream.event("stage", {"stage": "parsing"}))
    terminal = _parse_frame_data(stream.event("complete", {"message": "done"}, terminal=True))

    assert first["payload"]["progress_pct"] == 0.0
    assert second["payload"]["progress_pct"] == 0.0
    assert third["payload"]["progress_pct"] == 0.0
    assert fourth["payload"]["progress_pct"] == 0.0
    assert fifth["payload"]["progress_pct"] == 0.0
    assert sixth["payload"]["progress_pct"] == 0.0
    assert terminal["payload"]["progress_pct"] == 100.0
    assert terminal["payload"]["phase"] == "complete"


def test_canonical_stream_serializes_decimal_payload_values():
    stream = CanonicalSSEStream("stock_analyze")
    frame = stream.event(
        "decision",
        {
            "raw_card": {
                "price_targets": {"base_case": Decimal("123.45"), "ceiling": Decimal("150")},
                "conviction": Decimal("0.82"),
            }
        },
        terminal=True,
    )
    envelope = _parse_frame_data(frame)
    targets = envelope["payload"]["raw_card"]["price_targets"]

    assert isinstance(targets["base_case"], float)
    assert targets["base_case"] == 123.45
    assert isinstance(targets["ceiling"], int)
    assert targets["ceiling"] == 150
    assert envelope["payload"]["raw_card"]["conviction"] == 0.82


def test_portfolio_import_thinking_event_is_optional_telemetry():
    stream = CanonicalSSEStream("portfolio_import")
    thinking = _parse_frame_data(
        stream.event(
            "thinking",
            {
                "phase": "extract_full",
                "message": "Gemini is reasoning through statement structure...",
                "thought": "I found a holdings table with quantity and value columns.",
                "count": 1,
                "token_source": "thought",
            },
        )
    )
    complete = _parse_frame_data(stream.event("complete", {"message": "done"}, terminal=True))

    assert thinking["event"] == "thinking"
    assert thinking["terminal"] is False
    assert thinking["payload"]["token_source"] == "thought"  # noqa: S105
    assert thinking["payload"]["progress_pct"] == 0.0
    assert complete["payload"]["progress_pct"] == 100.0


def test_stream_routes_use_canonical_stream_builder():
    portfolio_source = (_ROOT / "api/routes/finance/portfolio.py").read_text(encoding="utf-8")
    losers_source = (_ROOT / "api/routes/finance/losers.py").read_text(encoding="utf-8")
    analyze_source = (_ROOT / "api/routes/finance/stream.py").read_text(encoding="utf-8")

    assert 'CanonicalSSEStream("portfolio_import")' in portfolio_source
    assert 'CanonicalSSEStream("portfolio_optimize")' in losers_source
    assert 'CanonicalSSEStream("stock_analyze")' in analyze_source


def test_portfolio_statement_import_stream_route_stays_available():
    portfolio_source = (_ROOT / "api/routes/finance/portfolio.py").read_text(encoding="utf-8")

    assert '@router.post("/portfolio/import/stream")' in portfolio_source
    assert "start_or_get_active(" in portfolio_source
    assert "_IMPORT_RUN_MANAGER.stream_run_events(" in portfolio_source


def test_portfolio_statement_import_compat_stream_does_not_use_multipart_request_disconnect():
    portfolio_source = (_ROOT / "api/routes/finance/portfolio.py").read_text(encoding="utf-8")

    assert "class _AlwaysConnectedImportStreamRequest" in portfolio_source
    assert "request=_AlwaysConnectedImportStreamRequest()" in portfolio_source


def test_portfolio_import_runs_the_fleet_model_with_no_private_knob():
    """Portfolio import has no model of its own.

    It used to consult KAI_PORTFOLIO_IMPORT_MODEL and KAI_PORTFOLIO_IMPORT_PRIMARY_MODEL,
    neither of which any lane set, in front of a constant already equal to the fleet
    model. One answer, one name.
    """
    portfolio_source = (_ROOT / "api/routes/finance/portfolio.py").read_text(encoding="utf-8")

    assert "KAI_PORTFOLIO_IMPORT_MODEL" not in portfolio_source
    assert "return GEMINI_MODEL" in portfolio_source
    assert "extraction_model = _resolve_portfolio_import_model()" in portfolio_source


def test_portfolio_import_extraction_uses_manifest_owned_single_turn_runtime():
    portfolio_source = (_ROOT / "api/routes/finance/portfolio.py").read_text(encoding="utf-8")

    assert "_portfolio_import_extract_gene" in portfolio_source
    assert "run_portfolio_gene(" in portfolio_source
    assert "generate_content_stream(" not in portfolio_source


def test_stream_routes_emit_terminal_events():
    portfolio_source = (_ROOT / "api/routes/finance/portfolio.py").read_text(encoding="utf-8")
    losers_source = (_ROOT / "api/routes/finance/losers.py").read_text(encoding="utf-8")
    analyze_source = (_ROOT / "api/routes/finance/stream.py").read_text(encoding="utf-8")

    assert "stream.event(\n" in portfolio_source
    assert '"complete",' in portfolio_source
    assert "terminal=True" in portfolio_source
    assert 'stream.event("complete", payload, terminal=True)' in losers_source
    assert 'create_event(\n            "decision",' in analyze_source
    assert '"ANALYZE_STREAM_FAILED"' in analyze_source


def test_analyze_stream_requires_explicit_round_phase_metadata():
    analyze_source = (_ROOT / "api/routes/finance/stream.py").read_text(encoding="utf-8")

    assert "def _normalize_analyze_event_payload" in analyze_source
    assert '"round": 1' in analyze_source
    assert '"phase": "analysis"' in analyze_source


def test_analyze_stream_handles_round_start_and_starts_round_one():
    analyze_source = (_ROOT / "api/routes/finance/stream.py").read_text(encoding="utf-8")

    assert '"round_start"' in analyze_source
    assert '"debate_round"' in analyze_source
    assert '"round": 1' in analyze_source
    assert "run_adk_committee_debate(" in analyze_source


def test_analyze_timeout_is_based_on_stream_inactivity_not_wall_clock():
    analyze_source = (_ROOT / "api/routes/finance/stream.py").read_text(encoding="utf-8")

    assert "_stream_activity_ctx" in analyze_source
    assert "last_activity_at = loop.time()" in analyze_source
    assert "activity_callback()" in analyze_source
    assert "stream_started_at" not in analyze_source
    assert "Analyze stream inactive for" in analyze_source
    assert "Inactivity timeout" in analyze_source


def test_analyze_stream_emits_agent_start_before_parallel_analysis_calls():
    analyze_source = (_ROOT / "api/routes/finance/stream.py").read_text(encoding="utf-8")
    gen_source = analyze_source[analyze_source.index("async def analyze_stream_generator") :]

    committee_index = gen_source.index("debate_engine.run_adk_committee_debate(")
    dossier_index = gen_source.index("_load_stream_committee_dossier(")
    fundamental_start_index = gen_source.index('"agent": "fundamental"')
    sentiment_start_index = gen_source.index('"agent": "sentiment"')
    valuation_start_index = gen_source.index('"agent": "valuation"')

    assert fundamental_start_index < dossier_index < committee_index
    assert sentiment_start_index < dossier_index < committee_index
    assert valuation_start_index < dossier_index < committee_index


def test_single_repair_pass_inserts_missing_commas_and_balances_braces():
    raw = '{"account_metadata":{"account_holder":"Ada"} "detailed_holdings":[{"symbol":"AAPL"}]'
    parsed, diagnostics = parse_json_with_single_repair(raw, required_keys={"detailed_holdings"})

    assert parsed["account_metadata"]["account_holder"] == "Ada"
    assert parsed["detailed_holdings"][0]["symbol"] == "AAPL"
    assert "inserted_missing_commas" in diagnostics["repair_actions"]
    assert "balanced_delimiters" in diagnostics["repair_actions"]
