# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh

"""What One reads of a mail result, in words it can repeat to the owner.

A mail result also carries a receipt that the app checks field by field. One used to read those
fields too and told people about a "single truncated page" and "metadata only". The event keeps
the receipt and where each email is kept, which only the app opens. Only the copy each model call
reads changes, the same way on every call.
"""

from __future__ import annotations

from typing import Any

_APP_ONLY = frozenset(
    {"content_depth", "content_shortened", "items_omitted", "matches_beyond_page", "one_page_only"}
)


# Said only with emails the app can open, so it costs nothing on any other turn.
_HOW_TO_LIST = (
    "To list these emails, write one bullet for each: - **Sender** · "
    "[Subject](#one-mail-read-N), date, where N is the number in its source_ref. Never use a "
    "table. The app turns each bullet into a row with Open, Reply and its files, so do not add "
    "those or a Gmail link."
)


def _plain_coverage(coverage: dict[str, Any]) -> dict[str, Any]:
    plain = {key: value for key, value in coverage.items() if key not in _APP_ONLY}
    if coverage.get("items_omitted") and coverage.get("operation") == "read_thread":
        plain["older_messages_not_shown"] = True
    elif coverage.get("matches_beyond_page") or coverage.get("items_omitted"):
        plain["there_may_be_more_mail"] = True
    if coverage.get("content_depth") == "metadata":
        plain["full_text_was_not_read"] = True
    if coverage.get("content_shortened"):
        plain["long_text_was_shortened"] = True
    return plain


def _plain_row(row: Any) -> Any:
    if not isinstance(row, dict) or "body_truncated" not in row:
        return row
    plain = {key: value for key, value in row.items() if key != "body_truncated"}
    return {**plain, "body_continues": True} if row["body_truncated"] else plain


def _plain(response: Any) -> dict[str, Any] | None:
    """The readable copy of one mail result, or None for anything else."""
    receipt = response.get("structured") if isinstance(response, dict) else None
    if not isinstance(receipt, dict) or receipt.get("connector") != "mail":
        return None
    plain = {
        key: value
        for key, value in response.items()
        if key not in {"mail_rows", "metadata_only", "one_page_only", "structured", "truncated"}
    }
    for name in ("untrusted_external_content", "items"):
        if isinstance(rows := response.get(name), list):
            plain[name] = [_plain_row(row) for row in rows]
    if response.get("mail_rows"):
        plain["how_to_list"] = _HOW_TO_LIST
        if isinstance(sources := response.get("live_sources"), list):
            plain["live_sources"] = [
                {key: value for key, value in source.items() if key != "gmail_web_link"}
                for source in sources
                if isinstance(source, dict)
            ]
    if response.get("truncated") is True:
        plain["there_is_more_to_read"] = True
    if isinstance(response.get("coverage"), dict):
        plain["coverage"] = _plain_coverage(response["coverage"])
    return plain


def plain_mail_results_before_model(callback_context: Any, llm_request: Any) -> None:
    """Give One the readable copy of every mail result in this request."""
    for content in getattr(llm_request, "contents", None) or []:
        parts = getattr(content, "parts", None) or []
        for index, part in enumerate(parts):
            result = getattr(part, "function_response", None)
            plain = _plain(getattr(result, "response", None))
            if result is not None and plain is not None:
                parts[index] = part.model_copy(
                    update={"function_response": result.model_copy(update={"response": plain})}
                )
