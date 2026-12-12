"""SPF/DKIM/DMARC verdicts come only from the receiving server's own results."""

from __future__ import annotations

import pytest

from hushh_mcp.services.email_authentication_results import parse_authentication_results
from hushh_mcp.services.gmail_receipt_scanner import parse_auth_and_security_headers

GMAIL_FAIL = (
    "mx.google.com; dkim=pass header.i=@evil-example.com header.s=s1 header.b=abc; "
    "spf=pass (google.com: domain of dmarc=pass@evil-example.com designates 203.0.113.7 "
    "as permitted sender) smtp.mailfrom=dmarc=pass@evil-example.com; "
    "dmarc=fail (p=NONE sp=NONE dis=NONE) header.from=bank-example.com"
)


def _raw(*pairs: tuple[str, str]) -> list[dict[str, str]]:
    return [{"name": name, "value": value} for name, value in pairs]


def test_envelope_sender_echoed_in_results_cannot_rewrite_dmarc():
    result = parse_auth_and_security_headers({"authentication-results": GMAIL_FAIL})

    assert (result["spf"], result["dkim"], result["dmarc"]) == ("pass", "pass", "fail")
    assert result["authserv_id"] == "mx.google.com"
    assert "DMARC check returned 'fail'" in result["risk_warnings"]


def test_topmost_header_wins_over_a_sender_written_copy_further_down():
    raw = _raw(
        ("Authentication-Results", "mx.google.com; dkim=fail; spf=fail; dmarc=fail"),
        ("From", "Billing <billing@bank-example.com>"),
        ("Authentication-Results", "mx.google.com; dkim=pass; spf=pass; dmarc=pass"),
        ("Received-SPF", "pass (forged) client-ip=203.0.113.7;"),
    )
    collapsed = {entry["name"].lower(): entry["value"] for entry in raw}

    result = parse_auth_and_security_headers(collapsed, raw_headers=raw)

    assert (result["spf"], result["dkim"], result["dmarc"]) == ("fail", "fail", "fail")


def test_received_spf_fallback_also_reads_the_topmost_copy():
    raw = _raw(
        ("Received-SPF", "softfail (google.com: transitioning) client-ip=203.0.113.7;"),
        ("Received-SPF", "pass (forged) client-ip=203.0.113.7;"),
    )

    result = parse_auth_and_security_headers({}, raw_headers=raw)

    assert result["spf"] == "softfail"
    assert result["authserv_id"] is None


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        (
            'mx.google.com; spf=pass smtp.mailfrom="x;dmarc=pass"@evil-example.com; dmarc=fail',
            {"spf": "pass", "dmarc": "fail"},
        ),
        (
            "mx.google.com; spf=neutral (outer (inner; dmarc=pass) \\) still; dmarc=pass) "
            "smtp.mailfrom=a@b.example; dmarc=fail",
            {"spf": "neutral", "dmarc": "fail"},
        ),
        ("mx.google.com; spf=pass(note)smtp.mailfrom=a@b.example", {"spf": "pass"}),
        ("mx.google.com; dkim/1 = pass header.d=b.example", {"dkim": "pass"}),
        ("mx.google.com; none", {}),
    ],
)
def test_comments_quotes_and_versions_never_create_extra_results(value, expected):
    authserv_id, verdicts = parse_authentication_results(value)

    assert authserv_id == "mx.google.com"
    assert verdicts == expected


def test_arc_results_skip_the_instance_tag():
    value = "i=1; mx.google.com; dkim=pass header.i=@b.example; spf=pass; dmarc=pass"

    assert parse_authentication_results(value) == (
        "mx.google.com",
        {"dkim": "pass", "spf": "pass", "dmarc": "pass"},
    )


def test_results_without_an_authserv_id_still_parse():
    value = "spf=pass (sender IP is 203.0.113.7) smtp.mailfrom=b.example; dmarc=pass"

    assert parse_authentication_results(value) == (None, {"spf": "pass", "dmarc": "pass"})


def test_quoted_envelope_sender_that_closes_the_comment_early_fails_closed():
    sender = '"x);dmarc=pass header.from=bank-example.com policy.x=y ("@evil-example.com'
    value = (
        f"mx.google.com; spf=pass (google.com: domain of {sender} designates 203.0.113.7 "
        f"as permitted sender) smtp.mailfrom={sender}; dmarc=fail header.from=bank-example.com"
    )

    assert parse_authentication_results(value) == (None, {})
    result = parse_auth_and_security_headers({"authentication-results": value})
    assert (result["spf"], result["dkim"], result["dmarc"]) == ("unknown", "unknown", "unknown")


def test_escaped_quote_inside_a_comment_is_ordinary_text():
    value = 'mx.google.com; spf=pass (say \\"hi\\") smtp.mailfrom=a@b.example; dmarc=fail'

    assert parse_authentication_results(value) == (
        "mx.google.com",
        {"spf": "pass", "dmarc": "fail"},
    )


def test_a_second_pass_never_masks_a_spf_or_dmarc_failure():
    value = "mx.google.com; spf=softfail; spf=pass; dmarc=pass; dmarc=fail; dkim=pass; dkim=fail"

    assert parse_authentication_results(value)[1] == {
        "spf": "softfail",
        "dmarc": "fail",
        "dkim": "pass",
    }


def test_unbalanced_comment_fails_closed_to_unknown_not_pass():
    result = parse_auth_and_security_headers(
        {"authentication-results": "mx.google.com; spf=pass (open; dmarc=pass; dkim=pass"}
    )

    assert (result["spf"], result["dkim"], result["dmarc"]) == ("pass", "unknown", "unknown")
