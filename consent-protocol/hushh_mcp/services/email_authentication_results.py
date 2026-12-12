"""Read SPF, DKIM and DMARC verdicts from Authentication-Results per RFC 8601.

A pure gene: no network calls, no database access and no secrets.

The receiving server writes Authentication-Results, but parts of the value echo
text the sender chose: the SMTP envelope sender, DKIM identities and free-text
comments. A verdict is therefore read only from the ``method=result`` token that
opens each result, never from anywhere else in the value. That keeps an envelope
sender such as ``dmarc=pass@attacker.example`` from turning a real
``dmarc=fail`` into a pass.

Which header to read matters as much. The receiving server prepends its
Authentication-Results, so the topmost copy is the trustworthy one. Any copy
further down may have been written by the sender, so callers should hand over
the provider's ordered header list rather than a map that keeps one copy.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping, Sequence
from typing import Any

AUTH_METHODS = ("spf", "dkim", "dmarc")

_RESULT_RE = re.compile(r"([a-z0-9_-]+)(?:/[0-9]+)?\s*=\s*([a-z0-9_-]+)", re.IGNORECASE)
_ARC_INSTANCE_RE = re.compile(r"i\s*=\s*[0-9]+", re.IGNORECASE)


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


def parse_authentication_results(value: str) -> tuple[str | None, dict[str, str]]:
    """Return the authserv-id and the SPF, DKIM and DMARC verdicts.

    Accepts both ``Authentication-Results`` and ``ARC-Authentication-Results``
    values. The authserv-id is ``None`` when the value does not open with one.
    A value that cannot be split safely yields no verdicts at all. When SPF or
    DMARC is reported more than once and the results disagree, a non-pass
    result wins, so an extra ``pass`` can never mask a real failure.
    """
    segments = _resinfo_segments(value)
    if segments is None:
        return None, {}
    if segments and _ARC_INSTANCE_RE.fullmatch(segments[0]):
        segments = segments[1:]
    authserv_id: str | None = None
    if segments and "=" not in segments[0]:
        authserv_id = segments.pop(0).split()[0].lower()
    verdicts: dict[str, str] = {}
    for segment in segments:
        match = _RESULT_RE.match(segment)
        if match is None:
            continue
        method, result = match.group(1).lower(), match.group(2).lower()
        if method not in AUTH_METHODS:
            continue
        previous = verdicts.get(method)
        masks_failure = method != "dkim" and previous == "pass" and result != "pass"
        if previous is None or masks_failure:
            verdicts[method] = result
    return authserv_id, verdicts


def read_auth_verdicts(
    headers: Mapping[str, str],
    raw_headers: Sequence[Mapping[str, Any]] = (),
) -> tuple[str | None, dict[str, str]]:
    """Return the receiving server's authserv-id and SPF, DKIM and DMARC verdicts.

    Reads the provider's ordered ``raw_headers`` when present. The collapsed
    ``headers`` map keeps one copy of a repeated header, and that copy can be
    one the sender wrote, so it is only a fallback for callers without the list.
    """
    lower = {str(key).lower(): str(value or "") for key, value in headers.items()}

    def _header(name: str) -> str:
        if raw_headers:
            return topmost_header(raw_headers, name)
        return lower.get(name, "").strip()

    authserv_id, verdicts = parse_authentication_results(
        _header("authentication-results") or _header("arc-authentication-results")
    )
    received_spf = _header("received-spf")
    if "spf" not in verdicts and received_spf:
        verdicts["spf"] = received_spf.split()[0].lower()
    return authserv_id, verdicts
