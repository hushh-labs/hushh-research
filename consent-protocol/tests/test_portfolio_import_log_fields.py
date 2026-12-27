"""Portfolio import logs carry counts and error types, never values or names."""

from __future__ import annotations

import ast
import logging
from pathlib import Path

import pytest

from hushh_mcp.agents.portfolio_import.parsers.csv_parser import CSVParser
from hushh_mcp.services.portfolio_import_service import RichPDFParser

ROOT = Path(__file__).resolve().parents[1]
MODULES = (
    "api/routes/finance/portfolio.py",
    "hushh_mcp/services/portfolio_import_service.py",
    *sorted(
        str(path.relative_to(ROOT))
        for path in (ROOT / "hushh_mcp/agents/portfolio_import").rglob("*.py")
    ),
)
PRIVATE_FIELDS = {
    "account_number",
    "account_value",
    "beginning_value",
    "cash_balance",
    "cash_value",
    "cost_basis",
    "ending_value",
    "holder_name",
    "market_value",
    "net_worth",
    "total_cost",
    "total_cost_basis",
    "total_unrealized_gain_loss",
    "total_value",
    "unrealized_gain_loss",
}


def _logged_private_fields(source: str) -> list[str]:
    found = []
    for call in ast.walk(ast.parse(source)):
        if not (
            isinstance(call, ast.Call)
            and isinstance(call.func, ast.Attribute)
            and isinstance(call.func.value, ast.Name)
            and call.func.value.id in {"logger", "logging"}
        ):
            continue
        for argument in (*call.args, *(item.value for item in call.keywords)):
            for node in ast.walk(argument):
                name = getattr(node, "attr", None) or getattr(node, "id", None)
                if name in PRIVATE_FIELDS:
                    found.append(f"{call.lineno}:{name}")
    return found


@pytest.mark.parametrize("module", MODULES)
def test_import_modules_never_log_private_fields(module):
    assert _logged_private_fields((ROOT / module).read_text(encoding="utf-8")) == []


@pytest.mark.parametrize(
    "call",
    [
        'logger.info(f"Total: {portfolio.total_value:,.2f}")',
        'logger.info("ready %s", total_value)',
        'logger.warning("saved", extra={"cash": item.cash_balance})',
    ],
)
def test_the_field_check_recognizes_each_logging_style(call):
    assert _logged_private_fields(call)


def test_csv_import_logs_the_count_only(caplog):
    content = (
        "Symbol,Description,Quantity,Price,Market Value\nAAPL,Apple Inc,3,411523.67,1234571.01\n"
    )
    with caplog.at_level(logging.DEBUG):
        portfolio = CSVParser().parse(content.encode())
    assert portfolio.ending_value == pytest.approx(1234571.01)
    assert "1 holdings" in caplog.text
    assert "1234571" not in caplog.text.replace(",", "")
    assert "411523" not in caplog.text.replace(",", "")


def test_statement_import_logs_the_count_only(caplog):
    payload = {
        "account_info": {"holder_name": "Fixture Holder"},
        "account_summary": {"ending_value": "1234571.01"},
        "detailed_holdings": [
            {"symbol_cusip": "AAPL", "quantity": "3", "market_value": "1234571.01"}
        ],
        "cash_balance": "765432.19",
    }
    with caplog.at_level(logging.DEBUG):
        portfolio = RichPDFParser()._parse_gemini_comprehensive_response(payload)
    assert portfolio.total_value == pytest.approx(1234571.01)
    assert "Parsed 1 holdings" in caplog.text
    text = caplog.text.replace(",", "")
    assert "Fixture Holder" not in text
    assert "1234571" not in text
    assert "765432" not in text
