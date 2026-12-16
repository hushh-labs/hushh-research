"""SPF/DKIM/DMARC verdicts come only from the receiving server's own results."""

from __future__ import annotations

import pytest

from hushh_mcp.services.email_authentication_results import (
    count_trusted_tls_hops,
    domains_align,
    parse_authentication_results,
)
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


def test_untrusted_or_missing_authserv_id_fails_closed_on_gmail_reads():
    forged = parse_auth_and_security_headers(
        {},
        raw_headers=_raw(
            (
                "Authentication-Results",
                "mail.attacker.example; spf=pass; dkim=pass header.d=bank-example.com; dmarc=pass",
            ),
            ("From", "Billing <billing@bank-example.com>"),
        ),
    )

    assert (forged["spf"], forged["dkim"], forged["dmarc"]) == ("unknown", "unknown", "unknown")
    assert forged["authserv_id"] == "mail.attacker.example"
    assert forged["authserv_trusted"] is False
    assert forged["dkim_signing_domains"] == []
    assert forged["dkim_aligned"] is None
    assert any("mail.attacker.example" in w for w in forged["risk_warnings"])

    missing_id = parse_auth_and_security_headers(
        {"authentication-results": "spf=pass; dkim=pass; dmarc=pass"}
    )
    assert (missing_id["spf"], missing_id["dkim"], missing_id["dmarc"]) == (
        "unknown",
        "unknown",
        "unknown",
    )
    assert missing_id["authserv_trusted"] is False
    assert any("missing a trusted verifier id" in w for w in missing_id["risk_warnings"])


def test_untrusted_received_spf_fails_closed_while_gmail_verifier_succeeds():
    forged_spf = parse_auth_and_security_headers(
        {},
        raw_headers=_raw(
            ("Received-SPF", "pass (attacker.example: permitted) client-ip=203.0.113.7;"),
        ),
    )
    assert forged_spf["spf"] == "unknown"
    assert forged_spf["authserv_trusted"] is False

    trusted_spf = parse_auth_and_security_headers(
        {},
        raw_headers=_raw(
            ("Received-SPF", "pass (google.com: domain of a@bank-example.com) client-ip=1.2.3.4;"),
        ),
    )
    assert trusted_spf["spf"] == "pass"
    assert trusted_spf["authserv_trusted"] is True


def test_untrusted_arc_authentication_results_fails_closed():
    untrusted_arc = parse_auth_and_security_headers(
        {},
        raw_headers=_raw(
            (
                "ARC-Authentication-Results",
                "i=1; lists.untrusted.example; spf=pass; dkim=pass; dmarc=pass",
            ),
        ),
    )
    assert (untrusted_arc["spf"], untrusted_arc["dkim"], untrusted_arc["dmarc"]) == (
        "unknown",
        "unknown",
        "unknown",
    )
    assert untrusted_arc["authserv_trusted"] is False


def test_dkim_alignment_distinguishes_aligned_from_third_party_signers():
    misaligned = parse_auth_and_security_headers(
        {"authentication-results": GMAIL_FAIL, "from": "Billing <billing@bank-example.com>"}
    )
    assert misaligned["dkim"] == "pass"
    assert misaligned["dkim_signing_domains"] == ["evil-example.com"]
    assert misaligned["dkim_aligned"] is False
    assert any("third-party domain" in w for w in misaligned["risk_warnings"])

    dual_aligned = parse_auth_and_security_headers(
        {
            "from": "Billing <billing@bank-example.com>",
            "authentication-results": (
                "mx.google.com; "
                "dkim=pass header.i=@sendgrid.net header.s=s1; "
                "dkim=pass header.d=mail.bank-example.com header.s=s2; "
                "spf=pass; dmarc=pass"
            ),
        }
    )
    assert dual_aligned["dkim_aligned"] is True
    assert dual_aligned["dkim_signing_domains"] == ["mail.bank-example.com", "sendgrid.net"]
    assert not any("third-party domain" in w for w in dual_aligned["risk_warnings"])

    fail_aligned_pass_attacker = parse_auth_and_security_headers(
        {
            "from": "Billing <billing@bank-example.com>",
            "authentication-results": (
                "mx.google.com; "
                "dkim=fail header.d=bank-example.com; "
                "dkim=pass header.i=@evil-example.com"
            ),
        }
    )
    assert fail_aligned_pass_attacker["dkim_signing_domains"] == ["evil-example.com"]
    assert fail_aligned_pass_attacker["dkim_aligned"] is False


def test_quoted_dkim_property_cannot_smuggle_aligned_header_d():
    smuggled = parse_auth_and_security_headers(
        {
            "from": "Billing <billing@bank-example.com>",
            "authentication-results": (
                'mx.google.com; dkim=pass header.x="header.d=bank-example.com" '
                "header.d=evil-example.com"
            ),
        }
    )
    assert smuggled["dkim_signing_domains"] == ["evil-example.com"]
    assert smuggled["dkim_aligned"] is False


def test_organizational_domain_alignment_respects_public_suffix_and_label_boundaries():
    assert domains_align("mail.bank-example.com", "billing.bank-example.com") is True
    assert domains_align("alerts.bank.co.uk", "billing.bank.co.uk") is True
    assert domains_align("attacker.co.uk", "bank.co.uk") is False
    assert domains_align("notbank-example.com", "bank-example.com") is False
    assert domains_align("bank-example.com.evil.com", "bank-example.com") is False
    assert domains_align("co.uk", "co.uk") is False


def test_tls_hops_ignore_sender_injected_lower_received_headers_and_from_hostnames():
    received = [
        "by 2002:a05:6000:1234:b0:123:4567:89ab with SMTP id x12csp123; Sun, 13 Dec 2026 00:00:00 +0000",
        "from tls-esmtps.evil.example (tls.evil.example [203.0.113.7]) by mx.google.com with SMTP id abc; Sun, 13 Dec 2026 00:00:00 +0000",
        "from fake1.bank.example by fake2.bank.example with ESMTPS (TLS1.3); Sun, 13 Dec 2026 00:00:00 +0000",
        "from fake0.bank.example by mx.google.com with ESMTPS (TLS1.3); Sun, 13 Dec 2026 00:00:00 +0000",
    ]
    tls_hops, trusted_hops = count_trusted_tls_hops(received)
    assert tls_hops == 0
    assert trusted_hops == 2

    comment_spoof = [
        "from foo (by mx.google.com) by evil.example with ESMTPS (TLS1.3); Sun, 13 Dec 2026 00:00:00 +0000",
    ]
    assert count_trusted_tls_hops(comment_spoof) == (0, 0)

    standalone_ipv6 = [
        "by 2001:db8::1 with ESMTPS (TLS1.3); Sun, 13 Dec 2026 00:00:00 +0000",
        "from fake.example by evil.example with ESMTPS (TLS1.3); Sun, 13 Dec 2026 00:00:00 +0000",
    ]
    assert count_trusted_tls_hops(standalone_ipv6) == (0, 0)

    legit_gmail = [
        "by 2002:a05:6000:1234:b0:123:4567:89ab with SMTP id x12csp123; Sun, 13 Dec 2026 00:00:00 +0000",
        "from o1.bank-example.com by mx.google.com with ESMTPS id xyz (version=TLS1_3 cipher=TLS_AES_256_GCM_SHA384); Sun, 13 Dec 2026 00:00:00 +0000",
        "from app.bank-example.com by o1.bank-example.com with ESMTPS (TLS1.3); Sun, 13 Dec 2026 00:00:00 +0000",
    ]
    assert count_trusted_tls_hops(legit_gmail) == (1, 2)
