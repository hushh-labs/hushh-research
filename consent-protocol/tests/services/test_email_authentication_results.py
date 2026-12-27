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


@pytest.mark.parametrize(
    "verifier",
    ["", "mx.google.com other", "mx.google.com 1 junk", "mx.google.com..", "mx.google.com.example"],
)
def test_invalid_first_verifier_never_falls_through_to_a_lower_pass(verifier):
    raw = _raw(
        (
            "Authentication-Results",
            f"{verifier}; dkim=pass header.d=example.com" if verifier else "",
        ),
        ("Authentication-Results", "mx.google.com; spf=pass; dmarc=pass"),
        ("ARC-Authentication-Results", "i=1; mx.google.com; dmarc=pass"),
        ("Received-SPF", "pass (google.com: allowed)"),
    )
    result = parse_auth_and_security_headers({}, raw_headers=raw)
    assert result["authserv_trusted"] is False
    assert all(result[method] == "unknown" for method in ("spf", "dkim", "dmarc"))
    assert result["risk_warnings"]


def test_absent_verifier_reports_unverified_and_result_tokens_must_be_complete():
    missing = parse_auth_and_security_headers({"from": "author@example.com"})
    assert missing["authserv_trusted"] is False
    assert any("verifier" in note for note in missing["risk_warnings"])
    assert parse_authentication_results("mx.google.com; spf=pass.extra; dmarc=pass=fail")[1] == {}


def test_workspace_dkim_uses_mailbox_not_display_name_and_any_passing_signature():
    result = parse_auth_and_security_headers(
        {
            "from": '"contact@lists.example.net" <news@accounts.example.com>',
            "authentication-results": (
                "MX.GOOGLE.COM. (receiver) 1;\r\n dkim=fail header.d=lists.example.net; "
                'dkim=pass header.d="news.example.com"; dkim=pass header.i=@lists.example.org'
            ),
        }
    )
    assert result["authserv_trusted"] is True
    assert result["from_domain"] == "accounts.example.com"
    assert result["dkim"] == "pass"
    assert result["dkim_aligned"] is True
    assert result["dkim_signing_domains"] == ["lists.example.org", "news.example.com"]


@pytest.mark.parametrize(
    "senders",
    [
        ["first@example.com", "other@example.net"],
        ["first@example.com, other@example.net"],
        ["", "first@example.com"],
    ],
)
def test_ambiguous_from_cannot_establish_alignment(senders):
    raw = _raw(
        ("Authentication-Results", "mx.google.com; dkim=pass header.d=example.com"),
        *(("From", sender) for sender in senders),
    )
    result = parse_auth_and_security_headers({"from": "first@example.com"}, raw_headers=raw)
    assert result["from_domain"] is None
    assert result["dkim_aligned"] is None


@pytest.mark.parametrize(
    "properties",
    [
        "header.d=invalid header.i=@example.com",
        "header.d=example.com header.d=other.net",
        "header.i=example.com",
        'header.x="unrelated"header.d=example.com',
    ],
)
def test_ambiguous_or_malformed_signing_identity_stays_unverified(properties):
    result = parse_auth_and_security_headers(
        {
            "from": "author@example.com",
            "authentication-results": f"mx.google.com; dkim=pass {properties}",
        }
    )
    assert result["dkim_signing_domains"] == []
    assert result["dkim_aligned"] is None


def test_private_and_wildcard_suffixes_separate_independent_senders():
    assert not domains_align("a.github.io", "b.github.io")
    assert domains_align("mail.a.github.io", "a.github.io")
    assert not domains_align("a.example.ck", "b.example.ck")
    assert domains_align("news.www.ck", "www.ck")


@pytest.mark.parametrize(
    "received",
    [
        "from list.example.org by mx.google.com with SMTP id a (TLS1.3)",
        "from list.example.org by mx.google.com with SMTP id a for <TLS1.3@example.org>",
        "from list.example.org by mx.google.com with XESMTPSX id a",
        'from list.example.org by mx.google.com with SMTP id "with ESMTPS"',
    ],
)
def test_tls_credit_requires_the_receiver_protocol_at_first_ingress(received):
    lower = "from another.example by mx.google.com with ESMTPS id b"
    assert count_trusted_tls_hops([received, lower]) == (0, 1)
    assert count_trusted_tls_hops([received]) == (0, 1)


def test_only_the_provider_handoff_can_claim_transport_security():
    inbound = "from mail.example.org (comment) by mx.google.com with ESMTPSA id a"
    assert count_trusted_tls_hops([inbound, inbound]) == (1, 1)
    assert count_trusted_tls_hops([inbound, inbound], trusted_receiver_suffixes=None) == (2, 2)
    assert count_trusted_tls_hops(['from "by mx.google.com with ESMTPS" by relay.example']) == (
        0,
        0,
    )


def test_arc_instance_is_required_only_on_the_arc_field():
    verdict = "mx.google.com; dkim=pass header.i=@example.com"
    arc = f"i=1; {verdict}"
    assert parse_auth_and_security_headers({"arc-authentication-results": arc})["dkim"] == "pass"
    for key, value in (("arc-authentication-results", verdict), ("authentication-results", arc)):
        auth = parse_auth_and_security_headers({key: value})
        assert auth["dkim"] == "unknown"
        assert auth["authserv_trusted"] is False


def test_unknown_registry_does_not_claim_a_third_party_or_an_aligned_sender():
    auth = parse_auth_and_security_headers(
        {
            "from": "author@example.invalid",
            "authentication-results": "mx.google.com; dkim=pass header.d=example.invalid",
        }
    )
    assert auth["dkim_aligned"] is None
    assert any("could not be verified" in warning for warning in auth["risk_warnings"])
    assert not any("third-party" in warning for warning in auth["risk_warnings"])
