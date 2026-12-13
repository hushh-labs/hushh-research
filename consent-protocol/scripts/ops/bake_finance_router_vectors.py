# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hussh
"""Bake Finance semantic pre-router exemplar vectors into the pod image at build time.

Modeled directly on ``scripts/ops/bake_action_catalog_vectors.py``: uses the exact
offline pinned ``BAAI/bge-small-en-v1.5`` ONNX model already cached at
``/opt/hushh/models/email-router-fastembed`` under ``HF_HUB_OFFLINE=1`` and verifies
the SHA-256 artifact with the runtime reader so a corrupted build fails immediately.

Must run with zero runtime secrets.
"""

from __future__ import annotations

import argparse
import time
from pathlib import Path

from hushh_mcp.one_adk.semantic_prerouter import (
    BAKED_VECTORS_PATH,
    FINANCE_ROUTE_SPECS,
    load_baked_finance_vectors,
    write_baked_finance_vectors,
)
from hushh_mcp.services.email_oss.routing import get_shared_offline_bge_encoder


def bake(output: Path) -> tuple[str, int]:
    """Encode all Finance route exemplars offline and write the verified JSON artifact."""
    encoder = get_shared_offline_bge_encoder()
    vectors_by_route: dict[str, list[list[float]]] = {}
    total = 0
    for spec in FINANCE_ROUTE_SPECS:
        encoded = encoder(list(spec.exemplars))
        vectors_by_route[spec.route_id] = [list(vec) for vec in encoded]
        total += len(spec.exemplars)
    checksum = write_baked_finance_vectors(output, vectors_by_route=vectors_by_route)
    loaded = load_baked_finance_vectors(output)
    if loaded is None or loaded.artifact_sha256 != checksum:
        raise RuntimeError("Baked finance router vectors failed runtime verification")
    return checksum[:16], total


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, default=BAKED_VECTORS_PATH)
    args = parser.parse_args()
    started = time.perf_counter()
    digest, count = bake(args.output)
    print(
        f"Baked {count} finance router vectors sha256={digest} "
        f"duration_ms={(time.perf_counter() - started) * 1000:.0f} path={args.output}"
    )


if __name__ == "__main__":
    main()
