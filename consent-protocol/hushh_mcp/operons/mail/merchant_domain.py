"""Offline PSL-derived eTLD+1 resolver and sender-domain role classifier.

Replaces hardcoded 4-merchant backend rules with dynamic registrable-domain
resolution while blocking ESPs, mail relays, payment processors, carriers,
webmail providers, fulfillment subdomains, and RFC-2606 test domains from ever
being attributed as a seller's ``merchant_domain``.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Literal

from hushh_mcp.operons.mail.text_hygiene import normalize_clean_text

SenderDomainRole = Literal[
    "direct_candidate",
    "non_merchant_role_subdomain",
    "esp_relay",
    "payment_processor",
    "carrier",
    "webmail",
    "invalid",
]

_DOMAIN_RE = re.compile(
    r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
)
_ALNUM_RE = re.compile(r"[^a-z0-9]+")

# Multi-label public suffixes whose registrable domain keeps three labels.
_TWO_LEVEL_PUBLIC_SUFFIXES: frozenset[str] = frozenset(
    {
        "ac.in",
        "ac.jp",
        "ac.nz",
        "ac.uk",
        "co.ae",
        "co.cr",
        "co.id",
        "co.il",
        "co.in",
        "co.jp",
        "co.ke",
        "co.kr",
        "co.nz",
        "co.th",
        "co.uk",
        "co.za",
        "com.ar",
        "com.au",
        "com.bd",
        "com.br",
        "com.cn",
        "com.co",
        "com.cy",
        "com.ec",
        "com.eg",
        "com.gh",
        "com.hk",
        "com.jm",
        "com.kw",
        "com.lb",
        "com.mt",
        "com.mx",
        "com.my",
        "com.ng",
        "com.np",
        "com.om",
        "com.pa",
        "com.pe",
        "com.ph",
        "com.pk",
        "com.pl",
        "com.pr",
        "com.py",
        "com.qa",
        "com.sa",
        "com.sg",
        "com.sv",
        "com.tr",
        "com.tw",
        "com.ua",
        "com.uy",
        "com.ve",
        "com.vn",
        "edu.au",
        "edu.in",
        "go.jp",
        "gov.au",
        "gov.in",
        "gov.uk",
        "ne.jp",
        "net.au",
        "net.in",
        "or.jp",
        "org.au",
        "org.in",
        "org.uk",
    }
)

_RESERVED_TLDS: frozenset[str] = frozenset(
    {"example", "internal", "invalid", "local", "localhost", "test"}
)

_RESERVED_DOMAINS: frozenset[str] = frozenset({"example.com", "example.net", "example.org"})

_NON_MERCHANT_SUBDOMAIN_LABELS: frozenset[str] = frozenset(
    {"delivery", "shipping", "ship-confirm", "tracking"}
)

_ESP_RELAY_DOMAINS: frozenset[str] = frozenset(
    {
        "amazonses.com",
        "beehiiv.com",
        "braze.com",
        "brevo.com",
        "campaignmonitor.com",
        "cmail19.com",
        "cmail20.com",
        "constantcontact.com",
        "convertkit.com",
        "customer.io",
        "emarsys.net",
        "exacttarget.com",
        "freshdesk.com",
        "ghost.io",
        "helpscout.net",
        "hs-send.com",
        "hubspotemail.net",
        "intercom-mail.com",
        "iterable.com",
        "klaviyo.com",
        "klaviyomail.com",
        "list-manage.com",
        "mailchimp.com",
        "mailerlite.com",
        "mailgun.com",
        "mailgun.net",
        "mailgun.org",
        "mailjet.com",
        "mandrillapp.com",
        "mcdlv.net",
        "mcsv.net",
        "mktomail.com",
        "onesignal.com",
        "pardot.com",
        "postmarkapp.com",
        "resend.com",
        "resend.dev",
        "rsgsv.net",
        "sailthru.com",
        "salesforce.com",
        "sendgrid.com",
        "sendgrid.net",
        "sendinblue.com",
        "sparkpostmail.com",
        "substack.com",
        "zendesk.com",
    }
)

_PAYMENT_PROCESSOR_DOMAINS: frozenset[str] = frozenset(
    {
        "2checkout.com",
        "adyen.com",
        "affirm.com",
        "afterpay.com",
        "billdesk.com",
        "braintreegateway.com",
        "cash.app",
        "cashfree.com",
        "ccavenue.com",
        "chargebee.com",
        "checkout.com",
        "clover.com",
        "fastspring.com",
        "freshbooks.com",
        "gocardless.com",
        "gumroad.com",
        "instamojo.com",
        "intuit.com",
        "klarna.com",
        "lemonsqueezy.com",
        "mercadopago.com",
        "mollie.com",
        "myshopify.com",
        "paddle.com",
        "paypal.com",
        "paystack.com",
        "paytm.com",
        "payu.com",
        "payu.in",
        "phonepe.com",
        "quickbooks.com",
        "razorpay.com",
        "recurly.com",
        "shopifyemail.com",
        "square.com",
        "squareup.com",
        "stripe.com",
        "toasttab.com",
        "venmo.com",
        "waveapps.com",
        "wise.com",
        "worldpay.com",
        "xero.com",
        "zohobooks.com",
    }
)

_CARRIER_DOMAINS: frozenset[str] = frozenset(
    {
        "aftership.com",
        "aramex.com",
        "auspost.com.au",
        "bluedart.com",
        "canadapost.ca",
        "delhivery.com",
        "dhl.com",
        "dpd.co.uk",
        "dpd.com",
        "dtdc.com",
        "ecomexpress.in",
        "ekartlogistics.com",
        "evri.com",
        "fedex.com",
        "narvar.com",
        "parcelpanel.com",
        "route.com",
        "royalmail.com",
        "shadowfax.in",
        "shiprocket.co",
        "shiprocket.in",
        "ups.com",
        "usps.com",
    }
)

_WEBMAIL_DOMAINS: frozenset[str] = frozenset(
    {
        "aol.com",
        "fastmail.com",
        "gmail.com",
        "gmx.com",
        "gmx.net",
        "googlemail.com",
        "hey.com",
        "hotmail.com",
        "icloud.com",
        "live.com",
        "mac.com",
        "me.com",
        "msn.com",
        "outlook.com",
        "proton.me",
        "protonmail.com",
        "rediffmail.com",
        "yahoo.co.in",
        "yahoo.co.uk",
        "yahoo.com",
        "yandex.com",
        "yandex.ru",
        "zoho.com",
        "zohomail.com",
    }
)


@dataclass(frozen=True)
class SenderDomainHint:
    """Resolved registrable domain, sender role, and optional display hint."""

    sender_domain: str
    registrable_domain: str | None
    role: SenderDomainRole
    display_hint: str | None


def registrable_domain(domain: str) -> str:
    """Return the PSL-derived eTLD+1 registrable domain (lowercased)."""
    cleaned = domain.lower().strip().strip(".")
    labels = [label for label in cleaned.split(".") if label]
    if len(labels) <= 2:
        return ".".join(labels)
    if ".".join(labels[-2:]) in _TWO_LEVEL_PUBLIC_SUFFIXES:
        return ".".join(labels[-3:])
    return ".".join(labels[-2:])


def _domain_stem(root: str) -> str:
    labels = root.split(".")
    if len(labels) >= 3 and ".".join(labels[-2:]) in _TWO_LEVEL_PUBLIC_SUFFIXES:
        return labels[-3]
    return labels[0] if labels else ""


def _display_hint_for(root: str, from_name: str | None) -> str | None:
    stem = _domain_stem(root)
    if not stem or len(stem) < 2:
        return None
    stem_norm = _ALNUM_RE.sub("", stem.lower())
    if isinstance(from_name, str) and from_name.strip():
        candidate = normalize_clean_text(from_name)
        cand_norm = _ALNUM_RE.sub("", candidate.lower())
        if cand_norm and (cand_norm == stem_norm or stem_norm in cand_norm):
            if (
                2 <= len(candidate) <= 80
                and "@" not in candidate
                and "http" not in candidate.lower()
            ):
                return candidate
    if "-" in stem:
        return " ".join(part.capitalize() for part in stem.split("-") if part)
    return stem.capitalize()


def resolve_sender_domain_hint(
    sender_domain: str | None, *, from_name: str | None = None
) -> SenderDomainHint:
    """Classify a sender domain into direct merchant candidate vs relay/role/invalid."""
    raw = normalize_clean_text(sender_domain or "").lower().rstrip(".")
    if not raw or len(raw) > 253 or not _DOMAIN_RE.fullmatch(raw):
        return SenderDomainHint(raw, None, "invalid", None)
    labels = raw.split(".")
    if raw in _TWO_LEVEL_PUBLIC_SUFFIXES or any(label.startswith("xn--") for label in labels):
        return SenderDomainHint(raw, None, "invalid", None)
    tld = labels[-1]
    root = registrable_domain(raw)
    if tld in _RESERVED_TLDS or root in _RESERVED_DOMAINS or root in _TWO_LEVEL_PUBLIC_SUFFIXES:
        return SenderDomainHint(raw, root, "invalid", None)
    if root in _ESP_RELAY_DOMAINS:
        return SenderDomainHint(raw, root, "esp_relay", None)
    if root in _PAYMENT_PROCESSOR_DOMAINS:
        return SenderDomainHint(raw, root, "payment_processor", None)
    if root in _CARRIER_DOMAINS:
        return SenderDomainHint(raw, root, "carrier", None)
    if root in _WEBMAIL_DOMAINS:
        return SenderDomainHint(raw, root, "webmail", None)
    if raw != root:
        subdomain_labels = raw[: -(len(root) + 1)].split(".")
        if any(label in _NON_MERCHANT_SUBDOMAIN_LABELS for label in subdomain_labels):
            return SenderDomainHint(raw, root, "non_merchant_role_subdomain", None)
    return SenderDomainHint(raw, root, "direct_candidate", _display_hint_for(root, from_name))


def merchant_matches_domain(merchant_name: str | None, root_domain: str | None) -> bool:
    """Return True when ``merchant_name`` plausibly belongs to ``root_domain``."""
    if not isinstance(merchant_name, str) or not isinstance(root_domain, str):
        return False
    clean_name = normalize_clean_text(merchant_name)
    clean_root = normalize_clean_text(root_domain).lower()
    stem = _ALNUM_RE.sub("", _domain_stem(clean_root))
    name = _ALNUM_RE.sub("", clean_name.lower())
    if len(stem) < 3 or len(name) < 2:
        return False
    return stem == name or stem in name or (len(name) >= 4 and name in stem)


__all__ = [
    "SenderDomainHint",
    "SenderDomainRole",
    "merchant_matches_domain",
    "registrable_domain",
    "resolve_sender_domain_hint",
]
