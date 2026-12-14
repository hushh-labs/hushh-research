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
- TLS hop counts inspect only the contiguous provider-trusted ``Received``
  boundary at the top of the header chain, never sender-injected lower hops or
  sender-chosen ``from`` hostnames.
"""

from __future__ import annotations

import ipaddress
import re
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

AUTH_METHODS = ("spf", "dkim", "dmarc")

GMAIL_TRUSTED_AUTHSERV_IDS: frozenset[str] = frozenset({"mx.google.com"})
GMAIL_TRUSTED_RECEIVER_SUFFIXES: tuple[str, ...] = (
    "google.com",
    "gmail.com",
    "googlemail.com",
)

_RESULT_RE = re.compile(r"([a-z0-9_-]+)(?:/[0-9]+)?\s*=\s*([a-z0-9_-]+)", re.IGNORECASE)
_ARC_INSTANCE_RE = re.compile(r"i\s*=\s*[0-9]+", re.IGNORECASE)
_PROP_KEY_RE = re.compile(r"([a-z0-9_-]+\.[a-z0-9_-]+)\s*=\s*", re.IGNORECASE)
_DOMAIN_RE = re.compile(
    r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
)
_RECEIVED_SPF_RE = re.compile(
    r"^\s*(pass|fail|softfail|neutral|none|temperror|permerror)\b(?:\s*\(\s*([^:()\s]+)\s*:)?",
    re.IGNORECASE,
)
_RECEIVED_BY_RE = re.compile(r"(?:^|\s)by\s+([^\s;()]+)", re.IGNORECASE)
_RECEIVED_FROM_RE = re.compile(r"(?:^|\s)from\s+\S", re.IGNORECASE)
_TLS_PROTO_RE = re.compile(
    r"\bwith\s+(?:[a-z0-9]*smtps[a-z0-9]*|lmtps[a-z0-9]*)\b",
    re.IGNORECASE,
)
_TLS_VERSION_RE = re.compile(
    r"\b(?:version\s*=\s*)?tls(?:v?1(?:\.[0-3]|_[0-3])?)\b",
    re.IGNORECASE,
)

# Common two-label public suffixes so sibling subdomains align on the true
# organizational domain without ever aligning two distinct domains sharing a
# registry suffix such as ``bank.co.uk`` vs ``attacker.co.uk``.
_TWO_LABEL_PUBLIC_SUFFIXES: frozenset[str] = frozenset(
    {
        "ac.in",
        "ac.jp",
        "ac.nz",
        "ac.uk",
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
        "com.ae",
        "com.ar",
        "com.au",
        "com.br",
        "com.cn",
        "com.co",
        "com.es",
        "com.hk",
        "com.mx",
        "com.my",
        "com.ng",
        "com.pe",
        "com.ph",
        "com.pk",
        "com.sa",
        "com.sg",
        "com.tr",
        "com.tw",
        "com.ua",
        "com.vn",
        "edu.au",
        "gov.au",
        "gov.in",
        "gov.uk",
        "ne.jp",
        "net.au",
        "net.in",
        "or.jp",
        "org.au",
        "org.br",
        "org.in",
        "org.nz",
        "org.uk",
    }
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
    candidate = str(value or "").strip().lower().rstrip(".")
    if not candidate or not _DOMAIN_RE.fullmatch(candidate):
        return ""
    return candidate


def organizational_domain(domain: str | None) -> str:
    """Return the relaxed organizational domain, or ``""`` for invalid/suffix inputs."""
    norm = _normalize_domain(domain)
    if not norm:
        return ""
    labels = norm.split(".")
    if len(labels) < 2:
        return ""
    tail_two = ".".join(labels[-2:])
    if tail_two in _TWO_LABEL_PUBLIC_SUFFIXES:
        if len(labels) < 3:
            return ""
        return ".".join(labels[-3:])
    return tail_two


def domains_align(signing_domain: str | None, from_domain: str | None) -> bool:
    """Return True when ``signing_domain`` and ``from_domain`` share an org domain."""
    sig_org = organizational_domain(signing_domain)
    from_org = organizational_domain(from_domain)
    return bool(sig_org and from_org and sig_org == from_org)


def _domain_from_dkim_identity(header_i: str | None) -> str:
    raw = str(header_i or "").strip().lower()
    if not raw:
        return ""
    domain_part = raw.rsplit("@", 1)[-1] if "@" in raw else raw
    return _normalize_domain(domain_part)


def topmost_header(raw_headers: Iterable[Any], name: str) -> str:
    """Return the first non-empty value for ``name`` in provider order."""
    wanted = name.lower()
    for entry in raw_headers:
        if not isinstance(entry, Mapping):
            continue
        if str(entry.get("name") or "").strip().lower() != wanted:
            continue
        value = str(entry.get("value") or "").strip()
        if value:
            return value
    return ""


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
    return [segment for segment in segments if segment]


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
            if not closed:
                break
        else:
            while idx < length and not remainder[idx].isspace():
                value_chars.append(remainder[idx])
                idx += 1

        val = "".join(value_chars).strip()
        if val and key not in props:
            props[key] = val
    return props


def parse_authentication_results_details(
    value: str,
) -> tuple[str | None, dict[str, str], tuple[DkimSignatureResult, ...]]:
    """Return ``(authserv_id, verdicts, dkim_results)`` from an RFC 8601 value."""
    segments = _resinfo_segments(value)
    if segments is None:
        return None, {}, ()
    if segments and _ARC_INSTANCE_RE.fullmatch(segments[0]):
        segments = segments[1:]
    authserv_id: str | None = None
    if segments and "=" not in segments[0]:
        authserv_id = segments.pop(0).split()[0].lower().rstrip(".")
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
            signing_domain = header_d or (_domain_from_dkim_identity(header_i) or None)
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
        if previous is None or masks_failure:
            verdicts[method] = result
    return authserv_id, verdicts, tuple(dkim_results)


def parse_authentication_results(value: str) -> tuple[str | None, dict[str, str]]:
    """Return the authserv-id and the SPF, DKIM and DMARC verdicts.

    Accepts both ``Authentication-Results`` and ``ARC-Authentication-Results``
    values. The authserv-id is ``None`` when the value does not open with one.
    A value that cannot be split safely yields no verdicts at all. When SPF or
    DMARC is reported more than once and the results disagree, a non-pass
    result wins, so an extra ``pass`` can never mask a real failure.
    """
    authserv_id, verdicts, _dkim_results = parse_authentication_results_details(value)
    return authserv_id, verdicts


def is_trusted_authserv_id(
    authserv_id: str | None,
    trusted_authserv_ids: Collection[str],
) -> bool:
    """Return True when ``authserv_id`` exactly matches an entry in ``trusted_authserv_ids``."""
    norm = str(authserv_id or "").strip().lower().rstrip(".")
    if not norm:
        return False
    trusted = {str(item).strip().lower().rstrip(".") for item in trusted_authserv_ids if item}
    return norm in trusted


def _trusted_received_spf_domains(trusted_authserv_ids: Collection[str]) -> frozenset[str]:
    trusted = {str(item).strip().lower().rstrip(".") for item in trusted_authserv_ids if item}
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

    def _header(name: str) -> str:
        if raw_headers:
            return topmost_header(raw_headers, name)
        return lower.get(name, "").strip()

    auth_header = _header("authentication-results") or _header("arc-authentication-results")
    received_spf = _header("received-spf")

    authserv_id: str | None = None
    verdicts: dict[str, str] = {}
    dkim_results: tuple[DkimSignatureResult, ...] = ()
    authserv_trusted: bool | None = None
    untrusted_reason: str | None = None

    if auth_header:
        authserv_id, verdicts, dkim_results = parse_authentication_results_details(auth_header)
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
            spf_verifier = (
                str(spf_match.group(2) or "").strip().lower().rstrip(".") if spf_match else ""
            )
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


def _strip_comments_for_routing(value: str) -> str | None:
    """Remove RFC 5322 comments before parsing ``from`` / ``by`` routing tokens."""
    out: list[str] = []
    depth = 0
    quoted = False
    escaped = False
    for char in value:
        if escaped:
            escaped = False
            if not depth:
                out.append(char)
            continue
        if char == "\\" and (quoted or depth):
            escaped = True
            if not depth:
                out.append(char)
            continue
        if quoted:
            out.append(char)
            quoted = char != '"'
            continue
        if depth:
            if char == "(":
                depth += 1
            elif char == ")":
                depth -= 1
                if not depth:
                    out.append(" ")
            continue
        if char == "(":
            depth = 1
            out.append(" ")
        else:
            quoted = char == '"'
            out.append(char)
    if depth != 0 or quoted:
        return None
    return "".join(out)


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


def _received_by_tail(hop: str) -> tuple[bool, str | None, str]:
    """Return ``(has_from_before_by, by_host, raw_tail_from_by)`` for one Received header."""
    stripped = _strip_comments_for_routing(hop)
    if stripped is None:
        return False, None, ""
    head = stripped.split(";", 1)[0]
    by_match = _RECEIVED_BY_RE.search(head)
    if by_match is None:
        return False, None, ""
    before_by = head[: by_match.start()]
    has_from = bool(_RECEIVED_FROM_RE.search(before_by))
    by_host = by_match.group(1).strip().lower().rstrip(".")

    # Locate the matching top-level ``by`` token in the raw header (skipping comments)
    # so TLS protocol/version inspection ignores sender-chosen ``from`` hostnames.
    depth = 0
    quoted = False
    escaped = False
    raw_by_pos = -1
    length = len(hop)
    for idx in range(length):
        ch = hop[idx]
        if escaped:
            escaped = False
            continue
        if ch == "\\" and (quoted or depth):
            escaped = True
            continue
        if quoted:
            quoted = ch != '"'
            continue
        if depth:
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
            continue
        if ch == "(":
            depth = 1
            continue
        if ch == '"':
            quoted = True
            continue
        if ch == ";":
            break
        if (idx == 0 or hop[idx - 1].isspace()) and hop[idx : idx + 2].lower() == "by":
            after = idx + 2
            if after < length and hop[after].isspace():
                raw_by_pos = idx
                break

    raw_tail = hop[raw_by_pos:].split(";", 1)[0] if raw_by_pos >= 0 else ""
    return has_from, by_host, raw_tail


def _hop_used_tls(raw_by_tail: str) -> bool:
    if not raw_by_tail:
        return False
    stripped_tail = _strip_comments_for_routing(raw_by_tail)
    if stripped_tail and _TLS_PROTO_RE.search(stripped_tail):
        return True
    return bool(_TLS_VERSION_RE.search(raw_by_tail))


def count_trusted_tls_hops(
    received_headers: Sequence[str],
    *,
    trusted_receiver_suffixes: Sequence[str] | None = GMAIL_TRUSTED_RECEIVER_SUFFIXES,
) -> tuple[int, int]:
    """Count TLS-encrypted hops within the authoritative topmost receiving boundary.

    Returns ``(tls_encrypted_hops, trusted_received_hops)``.

    Walks ``received_headers`` from topmost (mailbox side) downward and stops as
    soon as a hop leaves ``trusted_receiver_suffixes``. Gmail's top-level
    internal final-delivery hop (``Received: by <ipv6> with SMTP id ...`` with
    no ``from`` clause) is allowed to bridge only into a contiguous trusted
    domain hop below it and never earns TLS credit on its own.
    """
    if not received_headers:
        return 0, 0

    if trusted_receiver_suffixes is None:
        tls_count = 0
        for hop in received_headers:
            _has_from, by_host, raw_tail = _received_by_tail(str(hop or ""))
            if by_host and _hop_used_tls(raw_tail):
                tls_count += 1
        return tls_count, len(received_headers)

    pending_internal_ipv6 = 0
    saw_trusted_domain = False
    trusted_hops = 0
    tls_hops = 0

    for hop in received_headers:
        has_from, by_host, raw_tail = _received_by_tail(str(hop or ""))
        if not by_host:
            break
        if _is_trusted_receiver_domain(by_host, trusted_receiver_suffixes):
            if not saw_trusted_domain and pending_internal_ipv6:
                trusted_hops += pending_internal_ipv6
                pending_internal_ipv6 = 0
            saw_trusted_domain = True
            trusted_hops += 1
            if _hop_used_tls(raw_tail):
                tls_hops += 1
            continue
        if not saw_trusted_domain and not has_from and _is_ipv6_literal(by_host):
            # Internal Gmail delivery hop above mx.google.com; hold until a
            # real Google-domain hop confirms we are inside Gmail's boundary.
            pending_internal_ipv6 += 1
            continue
        break

    return tls_hops, trusted_hops
