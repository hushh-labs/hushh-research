"""One reads mail results without the app's receipt, so it cannot quote the receipt to the owner."""

from __future__ import annotations

import copy
import json

import pytest
from google.adk.models.llm_request import LlmRequest
from google.genai import types

from hushh_mcp.agents.email.chat_tools import _build_structured
from hushh_mcp.agents.email.plain_results import plain_mail_results_before_model
from hushh_mcp.one_adk.agent_tree import build_one_text_agent

ROW = {"source_ref": "mail:1", "subject": "Truncated wheel offer", "body_truncated": True}
MACHINERY = ("metadata_only", "one_page_only", "content_depth", "structured", "beyond_page")


def _result(**changes):
    return {
        "status": "ok",
        "untrusted_external_content": [ROW],
        "items": [ROW],
        "truncated": True,
        "coverage": {
            "operation": "search_inbox",
            "returned": 1,
            "matches_beyond_page": True,
            "items_omitted": False,
            "content_shortened": False,
            "content_depth": "metadata",
            "one_page_only": True,
        },
        "structured": _build_structured(
            status="ok", items=[ROW], truncated=True, metadata_only=True
        ),
        **changes,
    }


def _read(response, name="gmail_search"):
    part = types.Part(
        function_response=types.FunctionResponse(id="1", name=name, response=response)
    )
    request = LlmRequest(contents=[types.Content(role="user", parts=[part])])
    plain_mail_results_before_model(None, request)
    return request.contents[0].parts[0].function_response


def test_one_reads_the_mail_without_the_app_receipt():
    kept = _result(mail_rows=[{"number": 1, "source": "ms1.sealed"}])
    before = copy.deepcopy(kept)
    read = _read(kept)
    assert not [word for word in MACHINERY if word in json.dumps(read.response)]
    assert "truncated" not in json.dumps(read.response)
    assert "ms1." not in json.dumps(read.response)
    row = {"source_ref": "mail:1", "subject": "Truncated wheel offer", "body_continues": True}
    assert read.response["untrusted_external_content"] == read.response["items"] == [row]
    assert read.response["coverage"] == {
        "operation": "search_inbox",
        "returned": 1,
        "there_may_be_more_mail": True,
        "full_text_was_not_read": True,
    }
    # The event the app and the saved chat read is untouched, and the pair still matches its call.
    assert kept == before and (read.id, read.name) == ("1", "gmail_search")


@pytest.mark.parametrize(
    ("coverage", "says"),
    [
        ({"matches_beyond_page": False, "items_omitted": False}, None),
        ({"items_omitted": True, "operation": "read_thread"}, "older_messages_not_shown"),
        ({"items_omitted": True, "operation": "search_inbox"}, "there_may_be_more_mail"),
        ({"content_shortened": True}, "long_text_was_shortened"),
        ({"content_depth": "metadata"}, "full_text_was_not_read"),
        ({"content_depth": "message"}, None),
    ],
)
def test_what_was_left_out_is_still_told_in_plain_words(coverage, says):
    plain = _read(_result(coverage=coverage)).response["coverage"]
    assert [key for key, value in plain.items() if value is True] == ([says] if says else [])


def test_one_lists_emails_the_app_can_open_without_leaving_for_gmail():
    sources = [{"source_ref": "mail:1", "gmail_web_link": "https://mail.google.com/x"}]
    opens = _read(_result(live_sources=sources, mail_rows=[{"number": 1}])).response
    assert opens["live_sources"] == [{"source_ref": "mail:1"}]
    assert "#one-mail-read-N" in opens["how_to_list"]
    # An app that cannot open them still gets the way to each email.
    older = _read(_result(live_sources=sources)).response
    assert older["live_sources"] == sources and "how_to_list" not in older


@pytest.mark.parametrize("connector", ["drive", None])
def test_results_that_are_not_mail_are_left_alone(connector):
    response = {"status": "ok", "truncated": True, "structured": {"connector": connector}}
    assert _read(response, name="search_drive").response == response


def test_one_reads_every_mail_result_this_way():
    callbacks = build_one_text_agent(model="gemini-test").canonical_before_model_callbacks
    assert plain_mail_results_before_model in callbacks
