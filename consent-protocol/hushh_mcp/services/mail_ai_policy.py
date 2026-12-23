"""One switch for reading Mail with few AI requests.

Off by default. On, a private mailbox waits for its whole Gmail window and is read in one request
(at most ``MAX_FIRST_REQUESTS``), and new mail waits to be read in groups.
"""

from __future__ import annotations

import os

MAX_FIRST_REQUESTS = 3


def mail_one_request_enabled() -> bool:
    return os.getenv("MAIL_ONE_REQUEST_ENABLED", "false").strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }
