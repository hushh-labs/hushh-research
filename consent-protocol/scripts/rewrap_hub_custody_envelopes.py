#!/usr/bin/env python3
"""Re-wrap stored hub-brokered pod DEK envelopes from hub_aead to Cloud KMS.

Runs as a one-off Cloud Run job built from the serving backend revision (same image,
runtime identity, secrets and database binding), so every KMS call is made by the hub
runtime service account and lands in Cloud Audit Logs. See
docs/operations/hosting/hub-custody-cloud-kms.md.

Dry run is the default and calls no cloud API. ``--execute`` re-wraps. Prints one JSON
line of counts; never an owner id, pod id, or key material. Re-running is the resume:
envelopes already on Cloud KMS are skipped. Exit codes: 0 complete, 3 incomplete
(raise --max-pages and re-run), 4 failures or unreadable envelopes, 2 refused.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def _parse(argv: list[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--execute", action="store_true", help="re-wrap (default: dry run)")
    parser.add_argument("--page-size", type=int, default=100)
    parser.add_argument("--max-pages", type=int, default=1000)
    return parser.parse_args(argv)


async def _run(args: argparse.Namespace) -> int:
    from api.routes.one.pod_prefix_storage_gateway import _resolve_store
    from hushh_mcp.services.hub_custody_rewrap import (
        HubCustodyRewrapRefused,
        rewrap_hub_custody_envelopes,
    )
    from hushh_mcp.services.personal_agent_registry_repo import PersonalAgentRegistryRepo

    try:
        report = await rewrap_hub_custody_envelopes(
            registry=PersonalAgentRegistryRepo(),
            store=_resolve_store(),
            dry_run=not args.execute,
            page_size=args.page_size,
            max_pages=args.max_pages,
        )
    except HubCustodyRewrapRefused as exc:
        print(json.dumps({"refused": str(exc)}))
        return 2
    print(json.dumps(report.as_dict(), sort_keys=True))
    if report.failed or report.unreadable:
        return 4
    return 0 if report.complete else 3


def main(argv: list[str] | None = None) -> int:
    return asyncio.run(_run(_parse(argv)))


if __name__ == "__main__":
    raise SystemExit(main())
