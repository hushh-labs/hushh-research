"""A mail typed as paragraphs is delivered as paragraphs, in the plain part and in the HTML part."""

from email import policy
from email.parser import BytesParser

from hushh_mcp.services.gmail_delivery_service import (
    _message_for,
    normalize_draft,
    paragraphs_as_html,
)

THREE = (
    "Hi Frieda,\n\n"
    "Anoushka asked me to pick this up. I will call you on 14 December.\n"
    "Please keep the morning free.\n\n"
    "Best,\nJhumma"
)


def _parsed(body: str, **extra):
    draft = normalize_draft(
        {"to": ["frieda@example.com"], "subject": "Follow-up", "body": body, **extra}
    )
    return BytesParser(policy=policy.default).parsebytes(_message_for(draft).as_bytes())


def test_the_plain_part_keeps_every_paragraph_and_line_as_written():
    plain = _parsed(THREE).get_body(preferencelist=("plain",)).get_content()
    assert plain.replace("\r\n", "\n").strip() == THREE


def test_the_html_part_has_a_paragraph_per_block_and_a_break_per_line():
    html_part = _parsed(THREE).get_body(preferencelist=("html",)).get_content()
    assert html_part.count("<p ") == 3
    # Two lines in the second paragraph and two in the sign-off: one <br> each.
    assert html_part.count("<br>") == 2
    assert "Hi Frieda," in html_part and "Jhumma" in html_part


def test_a_message_has_both_parts_in_order_plain_then_html():
    message = _parsed(THREE)
    kinds = [part.get_content_type() for part in message.iter_parts()]
    assert kinds == ["text/plain", "text/html"]


def test_nothing_typed_in_the_body_becomes_markup():
    html_part = paragraphs_as_html("<b>bold</b> & <script>x()</script>\n\nsecond")
    assert "<b>" not in html_part and "<script>" not in html_part
    assert "&lt;b&gt;bold&lt;/b&gt; &amp; &lt;script&gt;" in html_part


def test_a_one_line_message_stays_plain_only():
    message = _parsed("Thanks, see you then.")
    assert [part.get_content_type() for part in message.iter_parts()] == []
    assert message.get_content_type() == "text/plain"


def test_an_html_body_the_sender_wrote_is_used_as_it_is():
    message = _parsed(THREE, html_body="<p>Hello</p>")
    html_part = message.get_body(preferencelist=("html",)).get_content()
    assert "<p>Hello</p>" in html_part and html_part.count("<p") == 1
