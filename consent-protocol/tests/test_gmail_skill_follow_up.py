"""A follow-up after a mail briefing stays about mail (UAT-13)."""

from __future__ import annotations

from pathlib import Path

SKILL = (
    Path(__file__).resolve().parents[1]
    / "hushh_mcp/agents/one/skills/gmail-correspondence/SKILL.md"
)


def test_mail_follow_up_is_answered_from_mail_and_names_gaps():
    text = SKILL.read_text()
    assert "never from saved tasks or reminders" in text
    assert "what could not be checked" in text
