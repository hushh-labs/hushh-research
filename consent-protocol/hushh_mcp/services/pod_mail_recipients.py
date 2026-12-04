"""Who an approved reply may go to. Shared by the immediate send and the scheduled one.

The person replied to and the subject are derived from the email on every check, so a request can
never swap them. Cc and Bcc are exactly what the owner saw and approved, and are bounded: no model
chose them, and no one is added by inference. Reply all offers the email's own people to the owner;
it adds none by itself.
"""

from __future__ import annotations

from typing import Any

# Beyond the person replied to, an approved send can add at most this many Cc and Bcc recipients.
MAX_EXTRA_RECIPIENTS = 20


def recipients_hold(draft: Any, source: Any, *, subject: str) -> bool:
    """True when the normalized draft's envelope is the reply's own plus only what was approved."""
    if draft.to != (source.recipient_email,) or draft.subject != subject:
        return False
    return len(draft.cc) + len(draft.bcc) <= MAX_EXTRA_RECIPIENTS
