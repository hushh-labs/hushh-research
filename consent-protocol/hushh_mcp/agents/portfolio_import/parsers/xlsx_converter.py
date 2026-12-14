"""Safe bounded XLSX brokerage workbook converter for portfolio statement imports.

Converts `.xlsx` spreadsheets into normalized UTF-8 CSV bytes so the canonical
CSV/statement extraction and reconciliation pipeline handles Excel exports from
brokerages (Schwab, Fidelity, Vanguard, IBKR, Zerodha, Groww, Upstox, generic)
with identical quality-gate guarantees.
"""

from __future__ import annotations

import csv
import datetime
import io
import zipfile
from typing import Any

MAX_XLSX_SHEETS = 12
MAX_XLSX_ROWS = 5000
MAX_XLSX_COLS = 64
MAX_XLSX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024

_HOLDING_HEADER_TOKENS = frozenset(
    {
        "symbol",
        "ticker",
        "stock",
        "security",
        "instrument",
        "tradingsymbol",
        "trading symbol",
        "isin",
        "quantity",
        "qty",
        "qty.",
        "shares",
        "units",
        "market value",
        "current value",
        "cur. val",
        "value",
        "cost basis",
        "total cost",
        "avg. cost",
        "average cost",
        "price",
        "last price",
        "ltp",
        "close",
        "currency",
    }
)


class InvalidXlsxStatementError(ValueError):
    """Raised when an uploaded `.xlsx` workbook is malformed, unsafe, or empty."""


def _stringify_cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, datetime.datetime):
        return value.date().isoformat()
    if isinstance(value, datetime.date):
        return value.isoformat()
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        return f"{value:.6f}".rstrip("0").rstrip(".")
    return str(value).strip()


def _header_match_score(cells: list[str]) -> int:
    score = 0
    for cell in cells:
        normalized = cell.strip().lower()
        if not normalized:
            continue
        if normalized in _HOLDING_HEADER_TOKENS:
            score += 2
        elif any(
            token in normalized
            for token in ("symbol", "ticker", "quantity", "shares", "value", "cost", "price")
        ):
            score += 1
    return score


def _validate_zip_bounds(file_content: bytes) -> None:
    try:
        with zipfile.ZipFile(io.BytesIO(file_content)) as archive:
            total_uncompressed = sum(info.file_size for info in archive.infolist())
            if total_uncompressed > MAX_XLSX_UNCOMPRESSED_BYTES:
                raise InvalidXlsxStatementError(
                    "Spreadsheet expands beyond the supported 50MB limit."
                )
    except InvalidXlsxStatementError:
        raise
    except zipfile.BadZipFile as exc:
        raise InvalidXlsxStatementError(
            "Invalid XLSX spreadsheet. Please re-export the file as .xlsx or .csv."
        ) from exc


def convert_xlsx_to_csv_bytes(file_content: bytes) -> bytes:
    """Convert the strongest holdings sheet in an `.xlsx` workbook to UTF-8 CSV bytes."""
    if not file_content:
        raise InvalidXlsxStatementError("Uploaded XLSX file is empty.")

    _validate_zip_bounds(file_content)

    try:
        from openpyxl import load_workbook
    except ImportError as exc:  # pragma: no cover - openpyxl is declared in pyproject.toml
        raise InvalidXlsxStatementError("XLSX support is unavailable on this runtime.") from exc

    try:
        workbook = load_workbook(
            io.BytesIO(file_content),
            read_only=True,
            data_only=True,
        )
    except Exception as exc:
        raise InvalidXlsxStatementError(
            "Could not read this XLSX spreadsheet. Please re-export as .xlsx or .csv."
        ) from exc

    best_score = -1
    best_rows: list[list[str]] = []

    try:
        for sheet_name in workbook.sheetnames[:MAX_XLSX_SHEETS]:
            sheet = workbook[sheet_name]
            sheet_rows: list[list[str]] = []
            for row_idx, raw_row in enumerate(
                sheet.iter_rows(max_row=MAX_XLSX_ROWS, max_col=MAX_XLSX_COLS, values_only=True)
            ):
                cells = [_stringify_cell(cell) for cell in raw_row]
                while cells and not cells[-1]:
                    cells.pop()
                if any(cells):
                    sheet_rows.append(cells)
                if row_idx + 1 >= MAX_XLSX_ROWS:
                    break

            if not sheet_rows:
                continue

            header_idx = 0
            sheet_best_header_score = 0
            for idx, cells in enumerate(sheet_rows[:30]):
                score = _header_match_score(cells)
                if score > sheet_best_header_score:
                    sheet_best_header_score = score
                    header_idx = idx

            trimmed = sheet_rows[header_idx:]
            sheet_rank = (sheet_best_header_score * 1000) + min(len(trimmed), 500)
            if sheet_rank > best_score:
                best_score = sheet_rank
                best_rows = trimmed
    finally:
        workbook.close()

    if not best_rows:
        raise InvalidXlsxStatementError(
            "No tabular holdings rows were found in this XLSX spreadsheet."
        )

    out = io.StringIO()
    writer = csv.writer(out, lineterminator="\n")
    for row in best_rows:
        writer.writerow(row)
    return out.getvalue().encode("utf-8")
