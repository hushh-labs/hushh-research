# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Closed native-chat result for the rule-based Inbox receipt read."""

import json
import re
from datetime import date
from decimal import Decimal

from hushh_mcp.operons.mail.currency import currency_exponent, is_valid_receipt_currency

MAX_ROWS = 20 * 2500  # Mailboxes, and emails the agent lists in one.
SCHEMA = "inbox_receipt_analysis.v1"
_FORBIDDEN = re.compile(
    r"https?:|www\.|@|[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]", re.I
)


_ADDRESS = re.compile(r"[^\s@<>\",;:()\[\]\\]+@[A-Za-z0-9.-]+")


def _require(condition):
    if not condition:
        raise ValueError("Invalid Inbox receipt result.")


def _shape(value, keys):
    _require(isinstance(value, dict) and set(value) == set(keys.split()))


def _count(value):
    _require(type(value) is int and 0 <= value <= MAX_ROWS)
    return value


def _day(value):
    _require(isinstance(value, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", value))
    date.fromisoformat(value)
    return value


def _merchant(value):
    _require(isinstance(value, str) and 0 < len(value) <= 100 and not _FORBIDDEN.search(value))


def _amount(value, currency, signed=False):
    _require(is_valid_receipt_currency(currency))
    _require(isinstance(value, str) and re.fullmatch(r"-?\d{1,18}(?:\.\d{1,3})?", value))
    exponent = currency_exponent(currency)
    _require(exponent is not None and len(value.partition(".")[2]) <= exponent)
    amount = Decimal(value)
    _require(signed or amount >= 0)
    return amount


_TOTAL_KEYS = "currency paid_amount refund_amount net_amount transaction_count"


def _total(value, extra=""):
    _shape(value, _TOTAL_KEYS + extra)
    currency = value["currency"]
    paid = _amount(value["paid_amount"], currency)
    refund = _amount(value["refund_amount"], currency)
    _require(_amount(value["net_amount"], currency, signed=True) == paid - refund)
    _require(_count(value["transaction_count"]) > 0)
    return currency, paid, refund, value["transaction_count"]


def _mailboxes(value, by_currency):
    """Which mailboxes were read, and what each adds to the total. Sent when there are several."""
    _require(isinstance(value, list) and 2 <= len(value) <= 20)
    names = set()
    added: dict[str, tuple] = {}
    for item in value:
        _shape(item, "mailbox read currency_totals")
        name = item["mailbox"]
        _require(isinstance(name, str) and len(name) <= 320 and _ADDRESS.fullmatch(name))
        _require(name not in names and type(item["read"]) is bool)
        names.add(name)
        totals = item["currency_totals"]
        _require(isinstance(totals, list) and len(totals) <= 200 and (item["read"] or not totals))
        for total in totals:
            currency, *amounts = _total(total)
            held = added.get(currency, (0, 0, 0))
            added[currency] = tuple(a + b for a, b in zip(held, amounts, strict=True))
    _require(added == by_currency)
    return names


def _recurring(request: dict, value: dict, keys: str) -> dict:
    """What repeats, as Receipts lists it: normalized amounts, dates and merchant labels only."""
    _shape(value, keys + " group_by partial still_reading through truncated results")
    _require(value["status"] == "ok" and value["group_by"] == "recurring")
    _require(all(type(value[key]) is bool for key in ("partial", "still_reading", "truncated")))
    _require(value["partial"] >= value["still_reading"])
    through = _day(value["through"])
    results = value["results"]
    limit = request.get("limit", 10)
    _require(isinstance(results, list) and len(results) <= limit)
    _require(not value["truncated"] or len(results) == limit)
    for row in results:
        _shape(
            row,
            "merchant every currency amount last_date next_date previous_amount went_up "
            "percent_above_usual",
        )
        _merchant(row["merchant"])
        _require(row["every"] in ("weekly", "monthly", "quarterly", "yearly"))
        amount = _amount(row["amount"], row["currency"])
        _require(amount > 0)
        _day(row["next_date"])
        # A cost the owner added has no payments yet, only what they said it costs.
        if row["last_date"] is None:
            _require(row["previous_amount"] is None and row["percent_above_usual"] is None)
            _require(row["went_up"] is False)
            continue
        previous = _amount(row["previous_amount"], row["currency"])
        _require(previous > 0)
        _require(type(row["went_up"]) is bool and row["went_up"] == (amount > previous))
        percent = row["percent_above_usual"]
        _require(
            percent is None
            or (isinstance(percent, str) and re.fullmatch(r"\d{2,9}\.\d", percent) is not None)
        )
        _require(_day(row["last_date"]) <= through and row["last_date"] < _day(row["next_date"]))
    return value


def validate_inbox_receipt_result(name: str, request: dict, value: dict) -> dict:
    """Only bounded, normalized amounts and merchant labels may reach the model."""
    _require(len(json.dumps(value, allow_nan=False).encode()) <= 65536)
    base = "schema operation requested_range status"
    _require(
        isinstance(value, dict) and value.get("schema") == SCHEMA and value.get("operation") == name
    )
    _require(
        value.get("requested_range")
        == {
            "from": request["from_date"],
            "to": request["to_date"],
            "timezone": request["timezone"],
            "end_exclusive": True,
        }
    )
    if value.get("status") in ("unsupported", "unavailable"):
        _shape(value, base + " reason")
        _require(
            value["reason"] in ("detail_unavailable", "range_unavailable")
            if value["status"] == "unsupported"
            else value["reason"] == "mail_unavailable"
        )
        return value
    if name == "receipt_spending" and request.get("group_by") == "recurring":
        return _recurring(request, value, base)
    _shape(
        value,
        base
        + " partial still_reading through counted unclear excluded currency_totals truncated results"
        + (" mailboxes" if "mailboxes" in value else ""),
    )
    _require(
        value["status"] == "ok"
        and type(value["partial"]) is bool
        and type(value["still_reading"]) is bool
        and value["partial"] >= value["still_reading"]
        and type(value["truncated"]) is bool
    )
    _require(name in ("list_recent_receipts", "receipt_spending", "highest_receipt_spend"))
    _require(
        not request.get("attention") and request.get("group_by") not in ("category", "product")
    )
    through = _day(value["through"])
    matched = sum(_count(value[key]) for key in ("counted", "unclear", "excluded"))
    _require(matched <= MAX_ROWS)
    totals = value["currency_totals"]
    _require(isinstance(totals, list) and len(totals) <= 200)
    by_currency = {}
    for item in totals:
        currency, paid, refund, count = _total(item)
        _require(currency not in by_currency)
        by_currency[currency] = (paid, refund, count)
    _require(sum(total[2] for total in by_currency.values()) == value["counted"])
    names = _mailboxes(value["mailboxes"], by_currency) if "mailboxes" in value else None
    results = value["results"]
    limit = request.get("limit", 10)
    _require(isinstance(results, list) and len(results) <= min(matched, 200 * limit))
    if name == "list_recent_receipts":
        _require(len(results) == min(matched, limit) and value["truncated"] == (matched > limit))
        last = None
        for row in results:
            _shape(row, "merchant date status currency amount" + (" mailbox" if names else ""))
            _require(not names or row["mailbox"] in names)
            _merchant(row["merchant"])
            day = _day(row["date"])
            _require(request["from_date"] <= day < request["to_date"] and day <= through)
            _require(last is None or day <= last)
            last = day
            if row["status"] in ("unclear", "excluded"):
                _require(row["currency"] is None and row["amount"] is None)
            else:
                _require(row["status"] in ("paid", "refunded") and row["currency"] in by_currency)
                amount = _amount(row["amount"], row["currency"], signed=True)
                _require((amount < 0) == (row["status"] == "refunded"))
    else:
        remaining = dict(by_currency)
        seen = set()
        last_paid: dict[str, Decimal] = {}
        lengths: dict[str, int] = {}
        for entry in results:
            currency, paid, refund, count = _total(entry, " merchant")
            _merchant(entry["merchant"])
            key = (currency, entry["merchant"])
            _require(key not in seen and currency in remaining)
            seen.add(key)
            _require(paid <= last_paid.get(currency, paid))
            last_paid[currency] = paid
            lengths[currency] = lengths.get(currency, 0) + 1
            _require(lengths[currency] <= limit)
            p, r, c = remaining[currency]
            _require(paid <= p and refund <= r and count <= c)
            remaining[currency] = (p - paid, r - refund, c - count)
        omitted = any(p or r or c for p, r, c in remaining.values())
        _require(value["truncated"] == omitted)
    return value


def left_out(results: list[dict]) -> str:
    """What a shortened result leaves out, so the rows One lists always add up to the total."""
    lines = []
    for item in results:
        value = item.get("result")
        if not isinstance(value, dict) or value.get("truncated") is not True:
            continue
        lines.append(f"The {item['operation']} result is shortened: say so, and never say none.")
        if value.get("schema") != SCHEMA or item["operation"] == "list_recent_receipts":
            continue
        for total in value.get("currency_totals") or ():
            currency, paid, refund, count = _total(total)
            for row in value["results"]:
                if row["currency"] == currency:
                    _, p, r, c = _total(row, " merchant")
                    paid, refund, count = paid - p, refund - r, count - c
            if count:
                lines.append(
                    f"After its {currency} rows add this one: Everything else, {currency} {paid} "
                    f"paid, {refund} refunded, {count} receipts."
                )
    return "".join(f"{line}\n" for line in lines)
