"""Bounded plain-text projection of one Gmail ``format=full`` message payload.

A gene: pure, import-safe and provider-shape defensive. It prefers the
``text/plain`` alternative, falls back to readable text from ``text/html``,
skips attachments, and never follows links or interprets markup as anything
but text. The caller owns size limits for the model envelope.
"""

from __future__ import annotations

import base64
import binascii
import codecs
import re
from collections.abc import Container, Iterator
from email.message import Message
from html import escape
from html.parser import HTMLParser
from typing import Any
from urllib.parse import urlsplit

_MAX_PARTS = 200
# Gmail itself clips a message near 102 KB. A larger one than this is shown as text.
_MAX_HTML_CHARS = 500_000
_MAX_DEPTH = 12
_BLOCK_TAGS = frozenset(
    {"br", "p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "table"}
)
_SKIPPED_TAGS = frozenset({"script", "style", "head", "title", "template", "noscript"})
_VOID_TAGS = frozenset(
    {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "wbr"}
)
_HIDDEN_STYLE = re.compile(
    r"(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?(?:\s*;|\s*$)|font-size\s*:\s*0(?:px|pt|em|rem|%)?(?:\s*;|\s*$))",
    re.IGNORECASE,
)
_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
_LINK_WHITESPACE = re.compile(r"[\x00-\x20\x7f]")


def _safe_mail_link(value: str | None) -> str | None:
    if not isinstance(value, str) or not 1 <= len(value) <= 1024 or _LINK_WHITESPACE.search(value):
        return None
    try:
        parsed = urlsplit(value)
        if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
            return None
        if parsed.username or parsed.password:
            return None
    except ValueError:
        return None
    # Parentheses would close a Markdown destination; encode them without
    # rewriting the remainder of the provider's original URL.
    return value.replace("(", "%28").replace(")", "%29")


def _markdown_link_label(value: str) -> str:
    return re.sub(r"([\\\[\]])", r"\\\1", value)


class MessageTextError(ValueError):
    """The provider payload is not a well-formed message tree."""


def _is_hidden_attrs(attrs: list[tuple[str, str | None]]) -> bool:
    for name, value in attrs:
        attr = name.lower()
        if attr == "hidden":
            return True
        if attr == "style" and isinstance(value, str) and _HIDDEN_STYLE.search(value):
            return True
    return False


class _HtmlText(HTMLParser):
    def __init__(self, *, preserve_links: bool = False, preserve_tables: bool = False) -> None:
        super().__init__(convert_charrefs=True)
        self._chunks: list[str] = []
        self._skipping = 0
        self._hidden_stack: list[str] = []
        self._preserve_links = preserve_links
        self._preserve_tables = preserve_tables
        self._row_has_cell: list[bool] = []
        self._cell_stack: list[tuple[int, bool]] = []
        self._anchors: list[tuple[str | None, int]] = []
        self.links: list[dict[str, str]] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in _SKIPPED_TAGS:
            self._skipping += 1
        elif self._skipping:
            return
        elif tag not in _VOID_TAGS and (self._hidden_stack or _is_hidden_attrs(attrs)):
            # Skip CSS/HTML-hidden subtrees (display:none, visibility:hidden,
            # opacity:0, font-size:0, [hidden]) to block invisible prompt injection.
            self._hidden_stack.append(tag)
        elif tag == "a" and self._preserve_links:
            href = next((value for name, value in attrs if name.lower() == "href"), None)
            self._anchors.append((_safe_mail_link(href), len(self._chunks)))
        elif self._preserve_tables and tag == "table":
            if self._cell_stack:
                start, _nested = self._cell_stack[-1]
                self._cell_stack[-1] = (start, True)
            self._chunks.append("\n")
        elif self._preserve_tables and tag == "tr":
            self._row_has_cell.append(False)
            self._chunks.append("\n")
        elif self._preserve_tables and tag in {"td", "th"}:
            self._cell_stack.append((len(self._chunks), False))
        elif tag in _BLOCK_TAGS:
            self._chunks.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in _SKIPPED_TAGS and self._skipping:
            self._skipping -= 1
        elif self._skipping:
            return
        elif self._hidden_stack:
            if tag in self._hidden_stack:
                while self._hidden_stack:
                    popped = self._hidden_stack.pop()
                    if popped == tag:
                        break
        elif tag == "a" and self._preserve_links and self._anchors:
            href, start = self._anchors.pop()
            full_text = " ".join("".join(self._chunks[start:]).split())
            if href and full_text and len(self.links) < 8:
                self._chunks[start:] = [f"[{_markdown_link_label(full_text)}]({href})"]
                self.links.append({"text": full_text[:120], "url": href})
        elif self._preserve_tables and tag in {"td", "th"} and self._cell_stack:
            start, has_nested_table = self._cell_stack.pop()
            if not has_nested_table:
                cell_text = " ".join("".join(self._chunks[start:]).split())
                if cell_text:
                    prefix = " | " if (self._row_has_cell and self._row_has_cell[-1]) else ""
                    self._chunks[start:] = [f"{prefix}{cell_text}"]
                    if self._row_has_cell:
                        self._row_has_cell[-1] = True
                else:
                    self._chunks[start:] = []
        elif self._preserve_tables and tag == "tr":
            if self._row_has_cell:
                self._row_has_cell.pop()
            self._chunks.append("\n")
        elif tag in _BLOCK_TAGS:
            self._chunks.append("\n")

    def handle_data(self, data: str) -> None:
        if not self._skipping and not self._hidden_stack:
            self._chunks.append(data)

    def text(self) -> str:
        return "".join(self._chunks)


def _html_to_text(markup: str, *, preserve_tables: bool = False) -> str:
    parser = _HtmlText(preserve_tables=preserve_tables)
    try:
        parser.feed(markup)
        parser.close()
    except Exception:  # noqa: BLE001 - malformed provider HTML is just unreadable text
        return ""
    return parser.text()


def _html_to_text_and_links(
    markup: str, *, preserve_tables: bool = False
) -> tuple[str, list[dict[str, str]]]:
    """Keep bounded HTTP(S) anchors from a requested HTML body; never fetch them."""
    parser = _HtmlText(preserve_links=True, preserve_tables=preserve_tables)
    try:
        parser.feed(markup)
        parser.close()
    except Exception:  # noqa: BLE001 - malformed provider HTML is unreadable text
        return "", []
    return parser.text(), parser.links


def _charset(part: dict[str, Any]) -> str:
    headers = part.get("headers")
    if not isinstance(headers, list):
        return "utf-8"
    for header in headers:
        if (
            isinstance(header, dict)
            and str(header.get("name") or "").lower() == "content-type"
            and isinstance(header.get("value"), str)
        ):
            message = Message()
            message["content-type"] = header["value"][:512]
            charset = message.get_content_charset() or "utf-8"
            try:
                codecs.lookup(charset)
            except LookupError:
                return "utf-8"
            return charset
    return "utf-8"


def _decode(part: dict[str, Any]) -> str:
    body = part.get("body")
    if not isinstance(body, dict):
        return ""
    data = body.get("data")
    if not isinstance(data, str) or not data:
        return ""
    try:
        raw = base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))
    except (binascii.Error, ValueError):
        raise MessageTextError("invalid_body") from None
    return raw.decode(_charset(part), errors="replace")


def _normalize(text: str) -> str:
    text = _CONTROL.sub(" ", text.replace("\r\n", "\n").replace("\r", "\n"))
    lines = [" ".join(line.split()) for line in text.split("\n")]
    # Keep paragraph breaks readable without letting blank runs spend budget.
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines)).strip()


def _written_parts(payload: Any) -> Iterator[tuple[str, dict[str, Any], bool]]:
    """Each part that is not an attachment, in document order: its type, the part, and whether it is
    one of several versions of the same words."""
    if not isinstance(payload, dict):
        raise MessageTextError("invalid_payload")
    stack: list[tuple[Any, int, bool]] = [(payload, 0, False)]
    visited = 0
    while stack:
        part, depth, version = stack.pop()
        visited += 1
        if not isinstance(part, dict) or visited > _MAX_PARTS or depth > _MAX_DEPTH:
            raise MessageTextError("invalid_payload")
        mime_type = str(part.get("mimeType") or "").lower()
        children = part.get("parts")
        if children is not None:
            if not isinstance(children, list):
                raise MessageTextError("invalid_payload")
            # Reversed onto a stack so parts are read in document order.
            version = version or mime_type == "multipart/alternative"
            stack.extend((child, depth + 1, version) for child in reversed(children))
            continue
        if part.get("filename"):
            continue  # An attachment, even a text one, is not the message body.
        yield mime_type, part, version


def _message_text_projection(
    payload: Any, *, preserve_links: bool, preserve_tables: bool = False
) -> tuple[str, list[dict[str, str]]]:
    """Read an authorized body once, optionally retaining bounded HTML links."""
    plain: list[str] = []
    html: list[str] = []
    links: list[dict[str, str]] = []
    for mime_type, part, _ in _written_parts(payload):
        if mime_type == "text/plain":
            plain.append(_decode(part))
        elif mime_type == "text/html":
            decoded = _decode(part)
            if preserve_links:
                cleaned, extracted = _html_to_text_and_links(
                    decoded, preserve_tables=preserve_tables
                )
                html.append(cleaned)
                for link in extracted:
                    if link not in links and len(links) < 8:
                        links.append(link)
            else:
                html.append(_html_to_text(decoded, preserve_tables=preserve_tables))
    plain_text = _normalize("\n\n".join(plain)) if any(p.strip() for p in plain) else ""
    html_text = _normalize("\n\n".join(html)) if any(h.strip() for h in html) else ""
    chosen = (
        html_text
        if html_text
        and (not plain_text or (len(plain_text) < 200 and len(html_text) > len(plain_text) * 3))
        else plain_text or html_text
    )
    return chosen, links


def message_text(payload: Any, *, preserve_tables: bool = False) -> str:
    """Return the readable body of one message payload, or "" when it has none."""
    return _message_text_projection(payload, preserve_links=False, preserve_tables=preserve_tables)[
        0
    ]


def message_text_with_links(payload: Any) -> tuple[str, list[dict[str, str]]]:
    """Return text and link evidence from one already-requested Gmail body."""
    return _message_text_projection(payload, preserve_links=True)


def message_html(payload: Any) -> str:
    """The body as the sender formatted it, or "" when it has none or is too large.

    Untrusted markup, returned as written. Only the owner's screen may have it, in a frame that runs
    no scripts; a model is given `message_text`, which leaves out what the sender hid.
    """
    written: list[str] = []
    formatted = False
    try:
        for mime_type, part, version in _written_parts(payload):
            if mime_type == "text/html":
                written.append(_decode(part))
                formatted = formatted or bool(written[-1].strip())
            elif mime_type == "text/plain" and not version:
                # Words of their own, such as a mailing list's footer, not a copy of the page.
                words = escape(_decode(part))
                written.append(f'<div style="white-space:pre-wrap">{words}</div>')
    except MessageTextError:
        return ""
    html = "".join(written)
    return html if formatted and len(html) <= _MAX_HTML_CHARS else ""


def attachment_filenames(payload: Any, *, max_files: int = 8) -> list[str]:
    """Return bounded, sanitized attachment filenames without reading attachment bytes."""
    if not isinstance(payload, dict) or max_files <= 0:
        return []
    names: list[str] = []
    seen: set[str] = set()
    stack: list[tuple[Any, int]] = [(payload, 0)]
    visited = 0
    while stack and len(names) < max_files:
        part, depth = stack.pop()
        visited += 1
        if not isinstance(part, dict) or visited > _MAX_PARTS or depth > _MAX_DEPTH:
            break
        raw_name = part.get("filename")
        if isinstance(raw_name, str) and raw_name.strip():
            cleaned = " ".join(_CONTROL.sub(" ", raw_name).split())[:120]
            if cleaned and cleaned not in seen:
                seen.add(cleaned)
                names.append(cleaned)
        children = part.get("parts")
        if isinstance(children, list):
            stack.extend((child, depth + 1) for child in reversed(children))
    return names


def cap_utf8(text: str, maximum: int) -> tuple[str, bool]:
    """Cut on a UTF-8 boundary; report whether anything was dropped."""
    encoded = text.encode("utf-8")
    if len(encoded) <= maximum:
        return text, False
    return encoded[:maximum].decode("utf-8", errors="ignore").rstrip(), True


# Shorter lines repeat by chance ("Thanks", a name), so they never decide a cut on their own.
_REPEATED_LINE_CHARS = 20
REPEATED_TEXT_MARK = "[repeats earlier messages]"


def bare_text(text: str) -> str:
    """Without quote marks and spacing, which every mail app adds differently."""
    return re.sub(r"[\s>]+", "", text)


def without_repeated_tail(body: str, earlier: str, earlier_lines: Container[str]) -> str:
    """Drop the end of a reply that only repeats earlier messages of the same thread.

    Compares words, not reply markers, so it works in any language. ``earlier`` is the `bare_text`
    of those messages and ``earlier_lines`` that of each line. A quoted line may have been wrapped
    again, so it matches anywhere. A line without a quote mark must be a whole earlier line, and
    one alone is kept: "I approve the request" is an answer, even when it was asked for in those words.
    """
    lines = body.split("\n")
    cut = len(lines)
    own_place = False
    unquoted = 0
    for index in range(len(lines) - 1, -1, -1):
        line = bare_text(lines[index])
        quoted = lines[index].lstrip().startswith(">")
        if quoted and own_place:
            return body  # Words under a quote are the answer, even when they repeat.
        if line and line not in (earlier if quoted else earlier_lines):
            break
        own_place = own_place or bool(line and not quoted)
        if len(line) >= _REPEATED_LINE_CHARS:
            unquoted += not quoted
            if quoted or unquoted > 1:
                cut = index
    if cut == len(lines) or not "".join(lines[:cut]).strip():
        return body  # A reply that only repeats is still what the person wrote.
    return "\n".join(lines[:cut]).rstrip() + f"\n{REPEATED_TEXT_MARK}"
