"""Bake the generated action catalog's passage vectors with the hosted model.

Cloud agents never load a local embedding model (founder decision 2026-12-18).
The catalog is static per release, so its passages are embedded once, here,
with ``gemini-embedding-001`` at 768 dimensions, and the file is checked in at
``hushh_mcp/data/action-catalog-vectors.npz``. At request time One embeds only
the person's query. Until a file covers the current catalog, action search
ranks by keywords.

It runs the runtime's own code: the gateway loader every caller uses, the
wired filter and passage builder ``search_actions`` uses, and the same hosted
client, which needs managed Vertex ADC (the checked-in local profile already
selects it). Run it after any catalog change, from ``consent-protocol``:

    gcloud auth application-default login   # once, as an operator
    uv run python -m scripts.ops.bake_action_catalog_vectors

``--check`` needs no credentials and no network: it exits 1 when the checked-in
file does not cover the current catalog, so CI can say a re-bake is due.

Imports ``hushh_mcp.services`` modules only; never the agent tree or a model.
"""

from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path
from typing import Any

from hushh_mcp.services import action_catalog_vectors as acv
from hushh_mcp.services.action_gateway import load_action_gateway
from hushh_mcp.services.hosted_retrieval_embedding import HostedEmbeddingClient


def _wired_passages() -> tuple[dict[str, Any], list[str]]:
    # Bake the complete static catalog rather than environment-flag-filtered
    # list_action_gateway_actions(), so one checked-in artifact covers every
    # lane regardless of ONE_CAREER_ENABLED or CRM_PRODUCT_AVAILABLE flags.
    gateway = {"actions": list(load_action_gateway().get("actions") or [])}
    supported = [entry for entry in gateway["actions"] if acv.is_wired(entry)]
    if not supported:
        # An empty gateway is a packaging defect, not a catalog to bake.
        raise RuntimeError("the generated action gateway has no wired actions")
    return gateway, [acv.build_passage(entry) for entry in supported]


def bake(output: Path, *, client: Any | None = None, batch_size: int = 1) -> tuple[str, int]:
    """Embed the wired catalog and write it to ``output``; return (digest, count)."""
    gateway, passages = _wired_passages()
    digest = acv.catalog_digest(gateway)
    if client is None:
        vectors = HostedEmbeddingClient().embed_passages(passages, batch_size=batch_size)
    else:
        vectors = client.embed_passages(passages)
    acv.write_baked_vectors(output, digest=digest, passages=passages, vectors=vectors)
    # Read it back through the runtime reader: a file the runtime would reject
    # must fail the bake, not be checked in and silently rank by keywords.
    acv.clear_loaded_cache()
    if acv.baked_vectors_for(passages, path=output) is None:
        raise RuntimeError("baked action catalog vectors did not verify")
    return digest, len(passages)


def check(path: Path) -> int:
    """0 when ``path`` covers every wired passage for the hosted model, else 1."""
    _, passages = _wired_passages()
    acv.clear_loaded_cache()
    covered = acv.baked_vectors_for(passages, path=path) is not None
    state = "cover" if covered else "do NOT cover"
    print(f"action catalog vectors {state} {len(passages)} wired passages path={path}")
    return 0 if covered else 1


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=acv.DEFAULT_VECTORS_PATH)
    parser.add_argument("--batch-size", type=int, default=1)
    parser.add_argument("--check", action="store_true", help="verify only; no network")
    args = parser.parse_args()
    if args.check:
        sys.exit(check(args.output))
    started_at = time.perf_counter()
    digest, count = bake(args.output, batch_size=args.batch_size)
    print(
        f"Baked {count} action catalog vectors digest={digest} "
        f"duration_ms={(time.perf_counter() - started_at) * 1000:.0f} path={args.output}"
    )


if __name__ == "__main__":
    main()
