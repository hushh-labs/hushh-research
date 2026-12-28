#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Serve the local backend for a reviewer rehearsal without its background jobs.

A normal start also sends scheduled mail and push messages and manages agents
against whichever database the environment names. Startup handlers are therefore
allow-listed: a handler added later stays off here until someone lists it.
Use ``--check`` to print the two lists and exit.
"""

import os
import sys
from pathlib import Path

PROTOCOL_ROOT = Path(__file__).resolve().parents[4] / "consent-protocol"
REQUEST_ONLY = frozenset(
    {
        "startup_widen_default_executor",
        "startup_one_runtime_dependency_guard",
        "startup_pool_and_iam_cache",
        "startup_ticker_cache",
        "startup_email_router_warmup",
        "startup_one_turn_warmup",
        "startup_pkm_scope_validator_warmup",
        "startup_consent_token_verifier_prewarm",
        "startup_regulated_runtime_guards",
        "startup_required_schema_guard",
        "startup_hub_custody_kms_guard",
    }
)


def main() -> None:
    if os.getenv("K_SERVICE"):
        raise SystemExit("Refused: this launcher is for a local rehearsal only.")
    # An empty value keeps the local env file from naming a hosted environment,
    # which would hide the reviewer sign-in.
    os.environ["HUSHH_DEPLOY_ENV"] = ""
    os.chdir(PROTOCOL_ROOT)
    sys.path.insert(0, str(PROTOCOL_ROOT))
    import server

    handlers = server.app.router.on_startup
    dropped = [
        handler.__name__ for handler in handlers if handler.__name__ not in REQUEST_ONLY
    ]
    handlers[:] = [handler for handler in handlers if handler.__name__ in REQUEST_ONLY]
    print("on: ", ", ".join(handler.__name__ for handler in handlers))
    print("off:", ", ".join(dropped), flush=True)
    if "--check" in sys.argv:
        return
    import uvicorn

    uvicorn.run(server.app, host="127.0.0.1", port=8000, log_level="info")


if __name__ == "__main__":
    main()
