"""Read SPF, DKIM and DMARC verdicts from Authentication-Results per RFC 8601.

A pure gene: no network calls, no database access and no secrets.

The receiving server writes Authentication-Results, but parts of the value echo
text the sender chose: the SMTP envelope sender, DKIM identities and free-text
comments. A verdict is therefore read only from the ``method=result`` token that
opens each result, never from anywhere else in the value. That keeps an envelope
sender such as ``dmarc=pass@attacker.example`` from turning a real
``dmarc=fail`` into a pass.

Which header to read and who wrote it matter as much:
- The receiving server prepends its Authentication-Results, so the topmost copy
  is the trustworthy one; callers should hand over the provider's ordered
  header list rather than a map that keeps one copy.
- On Gmail reads, verdicts are trusted only when the topmost verifier
  (``authserv-id`` or RFC 7208 ``Received-SPF`` verifier comment) matches the
  trusted Gmail verifier set; absent or foreign verifiers fail closed to
  ``unknown``.
- DKIM signing domains (``header.d`` / ``header.i``) are parsed quote-safely
  across all DKIM segments so third-party ``dkim=pass`` signatures are
  distinguished from ``From``-aligned signatures.
- TLS credit stops at the first provider ingress. Lower Received fields are
  outside that boundary even if they name the same receiver.
"""

from __future__ import annotations

import ipaddress
import re
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from functools import cache
from typing import Any

from publicsuffixlist import PublicSuffixList

AUTH_METHODS = ("spf", "dkim", "dmarc")

GMAIL_TRUSTED_AUTHSERV_IDS: frozenset[str] = frozenset({"mx.google.com"})
GMAIL_TRUSTED_RECEIVER_SUFFIXES: tuple[str, ...] = (
    "google.com",
    "gmail.com",
    "googlemail.com",
)

_RESULT_RE = re.compile(
    r"([a-z0-9_-]+)(?:/[0-9]+)?\s*=\s*([a-z0-9_-]+)(?=\s|$)", re.IGNORECASE | re.ASCII
)
_ARC_INSTANCE_RE = re.compile(r"i\s*=\s*(?:[1-9]|[1-4][0-9]|50)", re.IGNORECASE)
_VERIFIER_RE = re.compile(r'(?:"([a-zA-Z0-9.-]+)"|([a-zA-Z0-9.-]+))(?:\s+1)?')
_PROP_KEY_RE = re.compile(r"([a-z0-9_-]+\.[a-z0-9_-]+)\s*=\s*", re.IGNORECASE)
_DOMAIN_RE = re.compile(
    r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
)
_RECEIVED_SPF_RE = re.compile(
    r"^\s*(pass|fail|softfail|neutral|none|temperror|permerror)(?=\s|\(|;|$)(?:\s*\(\s*([^:()\s]+)\s*:)?",
    re.IGNORECASE,
)
_RECEIVED_ROUTE_RE = re.compile(
    r'^(?:from\s+([^\s"();]+)\s+)?by\s+([^\s"();]+)(?=\s|$)(?:\s+with\s+(\S+))?',
    re.IGNORECASE | re.ASCII,
)
_TLS_PROTOCOLS = frozenset(
    {"smtps", "esmtps", "esmtpsa", "lmtps", "lmtpsa", "utf8smtps", "utf8smtpsa"}
)


@dataclass(frozen=True)
class DkimSignatureResult:
    """One parsed ``dkim=<result>`` segment with its signing domain metadata."""

    result: str
    signing_domain: str | None = None
    header_d: str | None = None
    header_i: str | None = None


@dataclass(frozen=True)
class ParsedAuthResults:
    """Structured authentication results plus verifier trust status."""

    authserv_id: str | None
    verdicts: dict[str, str]
    dkim_results: tuple[DkimSignatureResult, ...] = ()
    authserv_trusted: bool | None = None
    untrusted_verifier_reason: str | None = None


def _normalize_domain(value: str | None) -> str:
    candidate = str(value or "").strip().removesuffix(".")
    if not candidate.isascii() or len(candidate) > 253:
        return ""
    candidate = candidate.lower()
    return candidate if _DOMAIN_RE.fullmatch(candidate) else ""


@cache
def _suffixes() -> PublicSuffixList:
    # Lazy, package-local data only. Include private suffixes to isolate tenants.
    return PublicSuffixList(accept_unknown=False)


def organizational_domain(domain: str | None) -> str:
    """Return the registrable domain, excluding public suffixes and unknown registries."""
    norm = _normalize_domain(domain)
    return (_suffixes().privatesuffix(norm) or "") if norm else ""


def dkim_alignment(signers: Iterable[str | None], from_domain: str | None) -> bool | None:
    """Any aligned pass suffices. Only report a mismatch when every signer is known."""
    author = organizational_domain(from_domain)
    if not author:
        return None
    signing_orgs = {organizational_domain(signer) for signer in signers}
    if author in signing_orgs:
        return True
    return False if signing_orgs and "" not in signing_orgs else None


def domains_align(signing_domain: str | None, from_domain: str | None) -> bool:
    """Return True only when both domains are known and aligned."""
    return dkim_alignment((signing_domain,), from_domain) is True


def _domain_from_dkim_identity(header_i: str | None) -> str:
    raw = str(header_i or "").strip().lower()
    if raw.count("@") != 1:
        return ""
    return _normalize_domain(raw.partition("@")[2])


def topmost_header(raw_headers: Iterable[Any], name: str) -> str | None:
    """Distinguish an absent field from a blank first copy that blocks fallback."""
    wanted = name.lower()
    for entry in raw_headers:
        if isinstance(entry, Mapping) and str(entry.get("name") or "").strip().lower() == wanted:
            return str(entry.get("value") or "").strip()
    return None


def _resinfo_segments(value: str) -> list[str] | None:
    """Split a header value on ``;`` after removing RFC 5322 comments.

    Comments can nest and quoted strings can hold ``;`` or ``(``. Both are
    tracked here so echoed sender text can never pose as a separate result.

    Two shapes fail safe. An unbalanced comment swallows the rest of the value,
    so the affected verdicts read as unknown. A bare double quote inside a
    comment returns ``None``: receivers echo a quoted envelope sender into their
    comments verbatim, and its ``)`` would otherwise close the comment early.
    """
    segments: list[str] = []
    current: list[str] = []
    depth = 0
    quoted = False
    escaped = False
    for char in value:
        if escaped:
            escaped = False
            if not depth:
                current.append(char)
            continue
        if char == "\\" and (quoted or depth):
            escaped = True
            if not depth:
                current.append(char)
            continue
        if quoted:
            current.append(char)
            quoted = char != '"'
            continue
        if depth:
            if char == '"':
                return None
            if char == "(":
                depth += 1
            elif char == ")":
                depth -= 1
                if not depth:
                    current.append(" ")
            continue
        if char == "(":
            depth = 1
            current.append(" ")
        elif char == ";":
            segments.append("".join(current).strip())
            current = []
        else:
            quoted = char == '"'
            current.append(char)
    segments.append("".join(current).strip())
    return segments


def _parse_resinfo_properties(remainder: str) -> dict[str, str]:
    """Parse ``ptype.property = pvalue`` pairs from a comment-stripped segment.

    Respects RFC 5322 quoted strings so quoted values on unrelated properties
    cannot forge ``header.d`` or ``header.i``.
    """
    props: dict[str, str] = {}
    idx = 0
    length = len(remainder)
    while idx < length:
        while idx < length and remainder[idx].isspace():
            idx += 1
        if idx >= length:
            break
        key_match = _PROP_KEY_RE.match(remainder, idx)
        if key_match is None:
            # Skip one non-property token (respecting quoted strings).
            quoted = False
            escaped = False
            while idx < length:
                ch = remainder[idx]
                idx += 1
                if escaped:
                    escaped = False
                    continue
                if ch == "\\" and quoted:
                    escaped = True
                    continue
                if ch == '"':
                    quoted = not quoted
                    continue
                if not quoted and ch.isspace():
                    break
            continue

        key = key_match.group(1).lower()
        idx = key_match.end()
        if idx >= length:
            props[key] = ""
            break

        value_chars: list[str] = []
        if remainder[idx] == '"':
            idx += 1
            escaped = False
            closed = False
            while idx < length:
                ch = remainder[idx]
                idx += 1
                if escaped:
                    value_chars.append(ch)
                    escaped = False
                    continue
                if ch == "\\":
                    escaped = True
                    continue
                if ch == '"':
                    closed = True
                    break
                value_chars.append(ch)
            if not closed or (idx < length and not remainder[idx].isspace()):
                return {}
        else:
            while idx < length and not remainder[idx].isspace():
                value_chars.append(remainder[idx])
                idx += 1

        # An empty or repeated signing property is ambiguous, never absent.
        props[key] = "" if key in props else "".join(value_chars).strip()
    return props


def parse_authentication_results_details(
    value: str,
    *,
    arc: bool | None = None,
) -> tuple[str | None, dict[str, str], tuple[DkimSignatureResult, ...]]:
    """Return ``(authserv_id, verdicts, dkim_results)`` from an RFC 8601 value."""
    segments = _resinfo_segments(value)
    if segments is None:
        return None, {}, ()
    has_instance = bool(segments and _ARC_INSTANCE_RE.fullmatch(segments[0]))
    # The generic parser accepts either form. Provider reads know the field name.
    if arc is not None and arc != has_instance:
        return None, {}, ()
    if has_instance:
        segments = segments[1:]
    authserv_id: str | None = None
    if segments and "=" not in segments[0]:
        verifier = _VERIFIER_RE.fullmatch(segments.pop(0))
        if verifier:
            authserv_id = _normalize_domain(verifier[1] or verifier[2]) or None
    verdicts: dict[str, str] = {}
    dkim_results: list[DkimSignatureResult] = []
    for segment in segments:
        match = _RESULT_RE.match(segment)
        if match is None:
            continue
        method, result = match.group(1).lower(), match.group(2).lower()
        if method not in AUTH_METHODS:
            continue
        if method == "dkim":
            props = _parse_resinfo_properties(segment[match.end() :])
            header_d = _normalize_domain(props.get("header.d")) or None
            raw_header_i = props.get("header.i")
            header_i = raw_header_i.strip().lower() if raw_header_i else None
            # Only infer a signer from Gmail's identity when no d= was supplied.
            signing_domain = header_d
            if "header.d" not in props:
                signing_domain = _domain_from_dkim_identity(header_i) or None
            dkim_results.append(
                DkimSignatureResult(
                    result=result,
                    signing_domain=signing_domain,
                    header_d=header_d,
                    header_i=header_i,
                )
            )
        previous = verdicts.get(method)
        masks_failure = method != "dkim" and previous == "pass" and result != "pass"
        if previous is None or masks_failure or (method == "dkim" and result == "pass"):
            verdicts[method] = result
    return authserv_id, verdicts, tuple(dkim_results)


def parse_authentication_results(value: str) -> tuple[str | None, dict[str, str]]:
    """Return the authserv-id and the SPF, DKIM and DMARC verdicts.

    Accepts both ``Authentication-Results`` and ``ARC-Authentication-Results``
    values. The authserv-id is ``None`` when the value does not open with one.
    A value that cannot be split safely yields no verdicts at all. When SPF or
    DMARC is reported more than once and the results disagree, a non-pass
    result wins, so an extra ``pass`` can never mask a real failure. DKIM is
    per signature: one pass suffices, with From alignment reported separately.
    """
    authserv_id, verdicts, _dkim_results = parse_authentication_results_details(value)
    return authserv_id, verdicts


def is_trusted_authserv_id(
    authserv_id: str | None,
    trusted_authserv_ids: Collection[str],
) -> bool:
    """Return True when ``authserv_id`` exactly matches an entry in ``trusted_authserv_ids``."""
    norm = _normalize_domain(authserv_id)
    return bool(norm and any(norm == _normalize_domain(item) for item in trusted_authserv_ids))


def _trusted_received_spf_domains(trusted_authserv_ids: Collection[str]) -> frozenset[str]:
    trusted = {_normalize_domain(item) for item in trusted_authserv_ids} - {""}
    if "mx.google.com" in trusted:
        trusted.add("google.com")
    return frozenset(trusted)


def read_auth_details(
    headers: Mapping[str, str],
    raw_headers: Sequence[Mapping[str, Any]] = (),
    *,
    trusted_authserv_ids: Collection[str] | None = None,
) -> ParsedAuthResults:
    """Return authserv-id, SPF/DKIM/DMARC verdicts, DKIM signers, and verifier trust.

    Reads the provider's ordered ``raw_headers`` when present. When
    ``trusted_authserv_ids`` is supplied, an absent or non-matching topmost
    verifier fails closed to empty verdicts (``unknown``) so an unstripped
    upstream ``Authentication-Results`` or ``Received-SPF`` header cannot forge
    ``pass`` results.
    """
    lower = {str(key).lower(): str(value or "") for key, value in headers.items()}

    def _header(name: str) -> str | None:
        if raw_headers:
            return topmost_header(raw_headers, name)
        return lower[name].strip() if name in lower else None

    auth_header = _header("authentication-results")
    arc = auth_header is None
    if arc:
        auth_header = _header("arc-authentication-results")
    received_spf = _header("received-spf")

    authserv_id: str | None = None
    verdicts: dict[str, str] = {}
    dkim_results: tuple[DkimSignatureResult, ...] = ()
    authserv_trusted: bool | None = None
    untrusted_reason: str | None = None

    if auth_header is not None:
        authserv_id, verdicts, dkim_results = parse_authentication_results_details(
            auth_header, arc=arc
        )
        if trusted_authserv_ids is not None:
            if is_trusted_authserv_id(authserv_id, trusted_authserv_ids):
                authserv_trusted = True
            else:
                authserv_trusted = False
                verdicts = {}
                dkim_results = ()
                if authserv_id:
                    untrusted_reason = (
                        f"Authentication-Results verifier '{authserv_id}' is not in the "
                        "trusted verifier set"
                    )
                else:
                    untrusted_reason = (
                        "Authentication-Results header is missing a trusted verifier id"
                    )

    if "spf" not in verdicts and received_spf:
        spf_match = _RECEIVED_SPF_RE.match(received_spf)
        if trusted_authserv_ids is None:
            verdicts["spf"] = (
                spf_match.group(1).lower() if spf_match else received_spf.split()[0].lower()
            )
        elif authserv_trusted is not False:
            spf_verifier = _normalize_domain(spf_match.group(2)) if spf_match else ""
            if spf_match and spf_verifier in _trusted_received_spf_domains(trusted_authserv_ids):
                verdicts["spf"] = spf_match.group(1).lower()
                if authserv_trusted is None:
                    authserv_trusted = True
            else:
                if authserv_trusted is None:
                    authserv_trusted = False
                if untrusted_reason is None:
                    if spf_verifier:
                        untrusted_reason = (
                            f"Received-SPF verifier '{spf_verifier}' is not in the "
                            "trusted verifier set"
                        )
                    else:
                        untrusted_reason = "Received-SPF header is missing a trusted verifier id"

    if trusted_authserv_ids is not None and authserv_trusted is None:
        authserv_trusted = False
        untrusted_reason = "No trusted receiving verifier was reported"

    return ParsedAuthResults(
        authserv_id=authserv_id,
        verdicts=verdicts,
        dkim_results=dkim_results,
        authserv_trusted=authserv_trusted,
        untrusted_verifier_reason=untrusted_reason,
    )


def read_auth_verdicts(
    headers: Mapping[str, str],
    raw_headers: Sequence[Mapping[str, Any]] = (),
    *,
    trusted_authserv_ids: Collection[str] | None = None,
) -> tuple[str | None, dict[str, str]]:
    """Return the receiving server's authserv-id and SPF, DKIM and DMARC verdicts.

    Reads the provider's ordered ``raw_headers`` when present. The collapsed
    ``headers`` map keeps one copy of a repeated header, and that copy can be
    one the sender wrote, so it is only a fallback for callers without the list.
    """
    details = read_auth_details(
        headers,
        raw_headers,
        trusted_authserv_ids=trusted_authserv_ids,
    )
    return details.authserv_id, details.verdicts


def _is_trusted_receiver_domain(
    host: str,
    trusted_suffixes: Sequence[str],
) -> bool:
    norm = _normalize_domain(host)
    if not norm:
        return False
    for suffix in trusted_suffixes:
        s = _normalize_domain(suffix)
        if not s:
            continue
        if norm == s or norm.endswith(f".{s}"):
            return True
    return False


def _is_ipv6_literal(host: str) -> bool:
    candidate = host.strip().strip("[]")
    if ":" not in candidate:
        return False
    try:
        ipaddress.IPv6Address(candidate)
        return True
    except ValueError:
        return False


def count_trusted_tls_hops(
    received_headers: Sequence[str],
    *,
    trusted_receiver_suffixes: Sequence[str] | None = GMAIL_TRUSTED_RECEIVER_SUFFIXES,
) -> tuple[int, int]:
    """Count TLS-encrypted hops within the authoritative topmost receiving boundary.

    Returns ``(tls_encrypted_hops, trusted_received_hops)``.

    A leading Gmail IPv6 delivery trace is provisional and earns no TLS
    credit. Once the provider records a handoff, no earlier trace can
    establish another trusted receiver simply by repeating its name.
    """
    pending_delivery = 0
    tls_hops = 0
    for hop in received_headers:
        # Inspect only the routing clause, never comments, addresses or the date.
        segments = _resinfo_segments(str(hop or ""))
        route = _RECEIVED_ROUTE_RE.match(segments[0]) if segments else None
        if not route:
            if trusted_receiver_suffixes is None:
                continue
            break
        sender, receiver, protocol = route.groups()
        encrypted = int((protocol or "").lower() in _TLS_PROTOCOLS)
        if trusted_receiver_suffixes is None:
            tls_hops += encrypted
            continue
        if _is_trusted_receiver_domain(receiver, trusted_receiver_suffixes):
            return encrypted, pending_delivery + 1
        if not sender and not pending_delivery and _is_ipv6_literal(receiver):
            pending_delivery = 1
            continue
        break

    if trusted_receiver_suffixes is None:
        return tls_hops, len(received_headers)
    return 0, 0
