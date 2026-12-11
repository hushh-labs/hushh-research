"""Purpose-separated, read-only Hub-to-Edge lease inspection.

The existing identity master is already held by these two trusted control-plane
workloads. This read grants no activation, teardown or pod execution authority.
"""

import hashlib
import hmac
import re
import time
from typing import Any

CONTEXT = b"hussh-sandbox-edge-mail-lease-read-v1"
TIMESTAMP = "x-hussh-mail-lease-time"
SIGNATURE = "x-hussh-mail-lease-signature"


def sign(seed: bytes, hushh_id: str, *, now: int | None = None) -> dict[str, str]:
    if len(seed) < 32 or not re.fullmatch(r"ha1_[a-z2-7]{26,64}", hushh_id):
        raise ValueError("MAIL_WITNESS_LEASE_AUTHORITY_UNAVAILABLE")
    at = int(time.time()) if now is None else now
    payload = CONTEXT + f"|{hushh_id}|{at}".encode()
    return {TIMESTAMP: str(at), SIGNATURE: hmac.new(seed, payload, hashlib.sha256).hexdigest()}


def verify(seed: bytes, hushh_id: str, headers: Any, *, now: int | None = None) -> bool:
    try:
        at = int(headers.get(TIMESTAMP, ""))
        if abs((int(time.time()) if now is None else now) - at) > 30:
            return False
        expected = sign(seed, hushh_id, now=at)[SIGNATURE]
        return hmac.compare_digest(expected, str(headers.get(SIGNATURE, "")))
    except (ValueError, TypeError):
        return False
