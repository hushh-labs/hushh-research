"""Inbox chat accepts only its normalized, bounded deterministic results."""

from copy import deepcopy

import pytest

from hushh_mcp.one_adk.inbox_receipt_result import validate_inbox_receipt_result

REQUEST = {
    "from_date": "2026-12-01",
    "to_date": "2027-01-01",
    "timezone": "UTC",
    "group_by": "merchant",
    "limit": 1,
}
TOTAL = {
    "currency": "USD",
    "paid_amount": "115.00",
    "refund_amount": "10.00",
    "net_amount": "105.00",
    "transaction_count": 3,
}
RESULT = {
    "schema": "inbox_receipt_analysis.v1",
    "operation": "receipt_spending",
    "requested_range": {
        "from": REQUEST["from_date"],
        "to": REQUEST["to_date"],
        "timezone": "UTC",
        "end_exclusive": True,
    },
    "status": "ok",
    "partial": False,
    "still_reading": False,
    "through": "2026-12-23",
    "counted": 3,
    "unclear": 1,
    "excluded": 1,
    "currency_totals": [TOTAL],
    "truncated": False,
    "results": [{"merchant": "Shop", **TOTAL}],
}


def test_refund_totals_and_ambiguous_dollars_are_admitted():
    assert validate_inbox_receipt_result("receipt_spending", REQUEST, RESULT) == RESULT
    result = deepcopy(RESULT)
    for row in [*result["currency_totals"], *result["results"]]:
        row["currency"] = "$"
    assert validate_inbox_receipt_result("receipt_spending", REQUEST, result) == result


@pytest.mark.parametrize(
    "patch",
    [
        {"subject": "raw email"},
        {"counted": 9},
        {"currency_totals": [{**TOTAL, "net_amount": "115.00"}]},
        {"results": [{"merchant": "private@example.com", **TOTAL}]},
        {"results": [{"merchant": "Shop", "subject": "raw email", **TOTAL}]},
        {
            "results": [
                {"merchant": "Shop", **TOTAL, "paid_amount": "900.00", "net_amount": "890.00"}
            ]
        },
        {"truncated": True},
        {"still_reading": True},
        {"requested_range": {**RESULT["requested_range"], "from": "2026-11-01"}},
    ],
)
def test_bad_result_is_refused(patch):
    with pytest.raises(ValueError):
        validate_inbox_receipt_result("receipt_spending", REQUEST, {**RESULT, **patch})


def test_declines_unsupported_scope_without_fabricating_totals():
    result = {key: RESULT[key] for key in ("schema", "operation", "requested_range")}
    result.update(status="unsupported", reason="range_unavailable")
    assert validate_inbox_receipt_result("receipt_spending", REQUEST, result) == result
    with pytest.raises(ValueError):
        validate_inbox_receipt_result(
            "receipt_spending", REQUEST, {**result, "currency_totals": []}
        )
