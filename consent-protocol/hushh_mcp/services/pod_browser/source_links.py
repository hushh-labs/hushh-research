"""Source page links a Browser task actually displayed, safe to show the owner.

Links come from rendered frames, never from model text, so One cites only pages
that were on screen. Credentials, fragments and query strings are removed; a
few short content-identifying parameters (a search term, a product id) are
kept because the page is meaningless without them. Anything that looks like a
token, session or signature is dropped.
"""

from __future__ import annotations

import re
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from .network import public_origin

MAX_LINK_CHARS = 512
_KEPT_PARAMS = frozenset(
    {"q", "query", "k", "search", "id", "pid", "sku", "item", "product", "p", "v", "page"}
)
# A long unbroken opaque value looks like a token even under an allowed name.
_TOKEN_LIKE = re.compile(r"[A-Za-z0-9_.=+/-]{24,}")
_MAX_PARAM_VALUE = 80
# Magic-link and reset paths carry opaque segments; product slugs use hyphens.
_OPAQUE_SEGMENT = re.compile(r"[A-Za-z0-9_=+.~]{32,}")


def source_link(url: str) -> str | None:
    """A public http(s) page link without credentials, fragment or secret-like query."""
    try:
        parts = urlsplit(url)
        if parts.scheme not in {"http", "https"} or not parts.hostname:
            return None
        netloc = parts.hostname + (f":{parts.port}" if parts.port else "")
        public_origin(f"{parts.scheme}://{netloc}")
    except Exception:
        return None
    kept = [
        (name, value)
        for name, value in parse_qsl(parts.query, keep_blank_values=False)
        if name.lower() in _KEPT_PARAMS
        and len(value) <= _MAX_PARAM_VALUE
        and "@" not in value
        and not _TOKEN_LIKE.fullmatch(value)
    ]
    segments = []
    for segment in (parts.path or "/").split("/"):
        if _OPAQUE_SEGMENT.fullmatch(segment):
            break  # keep the page's parent, never the opaque value
        segments.append(segment)
    path = "/".join(segments) or "/"
    link = urlunsplit((parts.scheme, netloc, path, urlencode(kept), ""))
    return link if len(link) <= MAX_LINK_CHARS else None
