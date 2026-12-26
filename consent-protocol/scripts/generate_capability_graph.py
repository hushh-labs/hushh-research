#!/usr/bin/env python3
"""Build the immutable Agent One CapabilityGraphV1 artifact.

The production command and chat paths read the checked-in artifact only. Source
discovery (including the intentionally non-executable endpoint catalog) happens
here at build time, never while a command is being interpreted.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from copy import deepcopy
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = ROOT.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from hushh_mcp.services.app_intelligence_runtime import (  # noqa: E402
    CAPABILITY_GRAPH_SCHEMA_VERSION,
    capability_graph_compiler_source_digest,
    capability_graph_evolution_source_digest,
    capability_graph_policy_digest,
    compile_capability_graph_from_sources,
    location_agent_manifest_source_digest,
    location_knowledge_package_source_digest,
    location_onboarding_runtime_source_digest,
    location_workflow_api_contract_source_digest,
    service_knowledge_packages_source_digest,
)
from scripts import capability_graph_history as graph_history  # noqa: E402

EVOLUTION_CONTRACT_PATH = ROOT / "hushh_mcp" / "agents" / "capability_graph_evolution.v1.json"
WORKFLOW_REVISION_COMPATIBILITY_SCHEMA_VERSION = "one.workflow_revision_compatibility.v1"
CAPABILITY_GRAPH_EVOLUTION_SCHEMA_VERSION = "one.capability_graph_evolution.v1"
CAPABILITY_GRAPH_BASE_REF_ENV = "CAPABILITY_GRAPH_BASE_REF"
DEFAULT_CAPABILITY_GRAPH_BASE_REF = "origin/main"

OUTPUTS = (
    REPO_ROOT / "contracts" / "kai" / "one-capability-graph.v1.json",
    REPO_ROOT / "hushh-webapp" / "contracts" / "kai" / "one-capability-graph.v1.json",
    ROOT / "contracts" / "kai" / "one-capability-graph.v1.json",
)


def _sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _semantic_index(graph: dict[str, Any]) -> dict[str, str]:
    """Hash semantic nodes, excluding generated revision/diff metadata."""
    nodes: dict[str, Any] = {}
    for collection in (
        "actions",
        "workflows",
        "services",
        "screens",
        "entities",
        "render_surfaces",
    ):
        for node in graph.get(collection) or []:
            if not isinstance(node, dict):
                continue
            node_id = str(node.get("capability_id") or node.get("service_id") or "").strip()
            if node_id:
                nodes[f"{collection}:{node_id}"] = node
    # Model-facing service brains are semantic artifacts in their own right.
    # They have no executable authority, so a change is non-breaking here,
    # but excluding them would hide a package wording/policy revision from the
    # generated semantic diff and make review of future model context harder.
    projections = graph.get("model_projections")
    if isinstance(projections, dict):
        for service_id, projection in sorted(projections.items()):
            if isinstance(projection, dict) and str(service_id or "").strip():
                nodes[f"brains:{service_id}"] = projection
    return {
        node_id: hashlib.sha256(
            json.dumps(node, sort_keys=True, separators=(",", ":"), default=str).encode("utf-8")
        ).hexdigest()
        for node_id, node in sorted(nodes.items())
    }


def _remote_branch_ref(value: str) -> str:
    """Name a base branch as the fetched remote-tracking ref.

    `GITHUB_BASE_REF` is a bare branch name on GitHub and the checkout only
    carries it as `origin/<name>`. `WEB_TARGETED_BASE_REF` may already carry
    the prefix; a full ref or a commit id is passed through untouched.
    """

    ref = value.strip()
    if not ref or ref.startswith(("origin/", "refs/")):
        return ref
    return f"origin/{ref}"


def _resolve_base_ref(explicit: str | None = None) -> str:
    """Pick the ref the breaking-change gate compares against.

    Precedence: `--base-ref`, then `CAPABILITY_GRAPH_BASE_REF` (verbatim, so
    a local run may name `main` or a commit), then GitHub's `GITHUB_BASE_REF`
    and the web-targeted lane's `WEB_TARGETED_BASE_REF`, else `origin/main`.
    """

    for candidate in (explicit, os.environ.get(CAPABILITY_GRAPH_BASE_REF_ENV)):
        if candidate and candidate.strip():
            return candidate.strip()
    for name in ("GITHUB_BASE_REF", "WEB_TARGETED_BASE_REF"):
        ref = _remote_branch_ref(os.environ.get(name) or "")
        if ref:
            return ref
    return DEFAULT_CAPABILITY_GRAPH_BASE_REF


def _resolve_base_commit(base_ref: str) -> str | None:
    """Return the merge-base of HEAD and the base ref, or None when unresolvable.

    On a pull request merge ref that is the base branch tip; on a local branch
    it is the fork point. Either way it is a committed ancestor of HEAD.
    """

    try:
        resolved = subprocess.run(  # noqa: S603 - fixed git executable/arguments
            [
                "git",
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                f"{base_ref}^{{commit}}",
            ],  # noqa: S607
            cwd=REPO_ROOT,
            check=False,
            capture_output=True,
            text=True,
        )
        if resolved.returncode != 0 or not resolved.stdout.strip():
            return None
        merge_base = subprocess.run(  # noqa: S603 - fixed git executable/arguments
            ["git", "merge-base", "HEAD", resolved.stdout.strip()],  # noqa: S607
            cwd=REPO_ROOT,
            check=False,
            capture_output=True,
            text=True,
        )
    except OSError:
        return None
    if merge_base.returncode != 0:
        return None
    return merge_base.stdout.strip() or None


def _read_committed_graph(revision: str) -> dict[str, Any] | None:
    """Read the graph as committed at `revision`; None when absent or unparsable."""

    relative = OUTPUTS[0].relative_to(REPO_ROOT).as_posix()
    try:
        completed = subprocess.run(  # noqa: S603 - fixed git executable/arguments
            ["git", "show", f"{revision}:{relative}"],  # noqa: S607
            cwd=REPO_ROOT,
            check=False,
            capture_output=True,
            text=True,
        )
    except OSError:
        return None
    if completed.returncode != 0:
        return None
    try:
        payload = json.loads(completed.stdout)
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None


def _read_previous(*, base_ref: str | None = None) -> dict[str, Any] | None:
    """Read the committed predecessor at the pull request base, never HEAD.

    On a pull request the checkout is the merge ref, so `HEAD:` holds the
    author's own committed graph and its recorded diff. Comparing against it
    let a repurposed action land with `breaking: []`. The predecessor is the
    graph at the merge-base with the base branch instead, and only a
    verified-missing path there (the graph's first release) reads as None.
    """

    # In an exported source archive there may be no Git object database. Keep
    # `--check` useful there by comparing the checked-in file to itself. In a
    # Git checkout, a missing base path means this is the graph's first release
    # and an untracked intermediate artifact is not a compatibility ancestor.
    if not (REPO_ROOT / ".git").exists():
        try:
            payload = json.loads(OUTPUTS[0].read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        return payload if isinstance(payload, dict) else None

    ref = _resolve_base_ref(base_ref)
    base_commit = _resolve_base_commit(ref)
    if base_commit is not None:
        print(
            f"capability graph base: {ref} (merge-base {base_commit[:12]})",
            file=sys.stderr,
        )
        return _read_committed_graph(base_commit)
    if os.environ.get("GITHUB_ACTIONS") or os.environ.get("CI"):
        raise RuntimeError(
            f"capability graph base ref unavailable ({ref}); checkout needs fetch-depth 0"
        )
    print(
        f"capability graph base: HEAD (warning: {ref} is unresolvable locally, "
        "comparing against the committed graph at HEAD)",
        file=sys.stderr,
    )
    return _read_committed_graph("HEAD")


def _workflow_by_id(graph: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {
        str(workflow.get("capability_id") or ""): workflow
        for workflow in graph.get("workflows") or []
        if isinstance(workflow, dict) and str(workflow.get("capability_id") or "")
    }


def _node_version(node: dict[str, Any] | None) -> int:
    if not isinstance(node, dict):
        return 0
    try:
        return max(1, int(node.get("version") or 1))
    except (TypeError, ValueError):
        return 0


def _load_evolution_contract() -> dict[str, Any]:
    try:
        payload = json.loads(EVOLUTION_CONTRACT_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise RuntimeError("Capability graph evolution contract is unavailable.") from exc
    allowed_keys = {"schema_version", "deprecations"}
    if (
        not isinstance(payload, dict)
        or set(payload) not in (allowed_keys, allowed_keys | {"workflow_predecessor_refs"})
        or payload.get("schema_version") != CAPABILITY_GRAPH_EVOLUTION_SCHEMA_VERSION
        or not isinstance(payload.get("deprecations"), list)
    ):
        raise RuntimeError("Capability graph evolution contract is invalid.")
    return payload


def _load_workflow_predecessor_refs() -> tuple[str, ...]:
    refs = _load_evolution_contract().get("workflow_predecessor_refs", [])
    if (
        not isinstance(refs, list)
        or len(refs) > 8
        or any(not isinstance(ref, str) or not re.fullmatch(r"[0-9a-f]{40}", ref) for ref in refs)
        or len(set(refs)) != len(refs)
    ):
        raise RuntimeError("Capability graph workflow predecessors are invalid.")
    return tuple(refs)


def _load_evolution_deprecations() -> tuple[dict[str, Any], ...]:
    """Load exact-revision, fail-closed capability retirement declarations."""

    payload = _load_evolution_contract()
    declarations: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    required = {
        "schema_version",
        "semantic_id",
        "from_revision",
        "from_version",
        "to_version",
        "active_run_policy",
    }
    for raw in payload["deprecations"]:
        if not isinstance(raw, dict) or set(raw) != required:
            raise RuntimeError("Capability graph deprecation declaration is invalid.")
        semantic_id = str(raw.get("semantic_id") or "").strip()
        from_revision = str(raw.get("from_revision") or "").strip()
        from_version = raw.get("from_version")
        to_version = raw.get("to_version")
        if (
            raw.get("schema_version") != "one.capability_deprecation.v1"
            or not semantic_id.startswith(("actions:", "workflows:"))
            or not from_revision
            or not isinstance(from_version, int)
            or from_version < 1
            or (to_version is not None and (not isinstance(to_version, int) or to_version < 1))
            or raw.get("active_run_policy") != "reject"
            or (semantic_id, from_revision) in seen
        ):
            raise RuntimeError("Capability graph deprecation declaration is invalid.")
        seen.add((semantic_id, from_revision))
        declarations.append(dict(raw))
    return tuple(declarations)


def _semantic_node(graph: dict[str, Any], semantic_id: str) -> dict[str, Any] | None:
    collection, separator, capability_id = semantic_id.partition(":")
    if not separator or collection not in {"actions", "workflows"}:
        return None
    id_field = "capability_id"
    return next(
        (
            node
            for node in graph.get(collection) or []
            if isinstance(node, dict) and str(node.get(id_field) or "") == capability_id
        ),
        None,
    )


def _semantic_change_has_deprecation(
    previous: dict[str, Any],
    graph: dict[str, Any],
    semantic_id: str,
    declarations: tuple[dict[str, Any], ...],
) -> bool:
    old = _semantic_node(previous, semantic_id)
    new = _semantic_node(graph, semantic_id)
    if old is None:
        return False
    old_version = _node_version(old)
    new_version = _node_version(new) if new is not None else None
    previous_revision = str(previous.get("revision") or "").strip()
    if not previous_revision or not old_version:
        return False
    return any(
        declaration.get("semantic_id") == semantic_id
        and declaration.get("from_revision") == previous_revision
        and declaration.get("from_version") == old_version
        and declaration.get("to_version") == new_version
        and declaration.get("active_run_policy") == "reject"
        for declaration in declarations
    )


def _action_change_is_additive(
    previous: dict[str, Any],
    graph: dict[str, Any],
    semantic_id: str,
) -> bool:
    """Preserve paused actions when discovery and navigation reachability grow.

    Aliases retain their existing relative order. Search terms may append. Only
    existing navigation-only actions may append reachable routes/screens. Targets, fallback, input,
    authorization, confirmation, version and every other field remain exact.
    """
    old = deepcopy(_semantic_node(previous, semantic_id))
    new = deepcopy(_semantic_node(graph, semantic_id))
    if not old or not new or _node_version(old) != _node_version(new):
        return False
    navigation_only = (
        old.get("execution", {}).get("outcome") == "NAVIGATE"
        and old.get("execution", {}).get("target", {}).get("path") == "route"
        and old.get("execution", {}).get("target", {}).get("status") == "wired"
        and old.get("side_effect", {}).get("classification") == "navigation"
    )
    added = False
    for before, after, keys in (
        (old, new, ("aliases", "search_keywords")),
        (old.get("navigation", {}), new.get("navigation", {}), ("routes", "screens")),
    ):
        if not isinstance(before, dict) or not isinstance(after, dict):
            return False
        for key in keys:
            prior, current = before.get(key), after.get(key)
            if prior == current:
                continue
            if key in {"routes", "screens"} and not navigation_only:
                return False
            if (
                not isinstance(prior, list)
                or not isinstance(current, list)
                or len(current) <= len(prior)
                or not all(isinstance(item, str) and item for item in [*prior, *current])
            ):
                return False
            if key == "aliases":
                survivors = iter(current)
                if not all(alias in survivors for alias in prior):
                    return False
            elif current[: len(prior)] != prior:
                return False
            after[key] = prior
            added = True
    return added and new == old


def _workflow_change_has_migration(
    previous: dict[str, Any],
    graph: dict[str, Any],
    semantic_id: str,
) -> bool:
    workflow_id = semantic_id.removeprefix("workflows:")
    old = _workflow_by_id(previous).get(workflow_id)
    new = _workflow_by_id(graph).get(workflow_id)
    if old is None or new is None:
        return False
    try:
        old_version = int(old.get("version") or 1)
        new_version = int(new.get("version") or 1)
    except (TypeError, ValueError):
        return False
    if new_version <= old_version:
        return False
    plan = new.get("plan") if isinstance(new.get("plan"), dict) else {}
    migrations = plan.get("migrations") if isinstance(plan.get("migrations"), list) else []
    old_step_ids = {
        str(step.get("step_id") or "")
        for step in old.get("steps") or []
        if isinstance(step, dict) and str(step.get("step_id") or "")
    }
    new_step_ids = {
        str(step.get("step_id") or "")
        for step in new.get("steps") or []
        if isinstance(step, dict) and str(step.get("step_id") or "")
    }
    for migration in migrations:
        if (
            not isinstance(migration, dict)
            or migration.get("policy") != "map_known_cursor_fail_closed"
            or migration.get("from_workflow_version") != old_version
            or not isinstance(migration.get("cursor_map"), dict)
            or not migration["cursor_map"]
        ):
            continue
        cursor_map = migration["cursor_map"]
        source_ids = {str(source) for source in cursor_map}
        target_ids = {str(target) for target in cursor_map.values()}
        if old_step_ids and not old_step_ids.issubset(source_ids):
            continue
        if any(target not in new_step_ids and not target.startswith("$") for target in target_ids):
            continue
        return True
    return False


def _workflow_change_is_additive(
    previous: dict[str, Any], graph: dict[str, Any], semantic_id: str
) -> bool:
    """An added app-result transition preserves every older client operation.

    All other workflow semantics remain byte-for-byte equal. In particular,
    button/native results, executors, receipts, cursors and policies cannot be
    changed under this compatibility rule.
    """
    old = deepcopy(_semantic_node(previous, semantic_id))
    new = deepcopy(_semantic_node(graph, semantic_id))
    if not old or not new or _node_version(old) != _node_version(new):
        return False
    # These digests fingerprint the wider capability catalog rather than this
    # workflow's behavior. A catalog-only refresh must not require a workflow
    # migration when every executable workflow field remains unchanged.
    old_without_digests = deepcopy(old)
    new_without_digests = deepcopy(new)
    for workflow in (old_without_digests, new_without_digests):
        workflow.get("plan", {}).pop("knowledge_package_digest", None)
        workflow.get("knowledge_package", {}).pop("source_digest", None)
    if old != new and old_without_digests == new_without_digests:
        return True
    # New command schemas may add a client completion recipe while legacy
    # durable workflow cursors stay identical. Each referenced action retains
    # its own independently versioned admission and settlement contract.
    old_tail = old.get("command_completion_action_ids", [])
    new_tail = new.get("command_completion_action_ids", [])
    actions = {item["capability_id"]: item for item in graph.get("actions", [])}
    if new_tail[: len(old_tail)] != old_tail or any(
        action_id not in actions for action_id in new_tail
    ):
        return False
    # Service catalog additions do not change this workflow's cursors, inputs,
    # permissions or proof. Every new action still has its own contract gate.
    old_catalog = old.get("knowledge_package", {}).get("catalog_capability_ids", [])
    new_catalog = new.get("knowledge_package", {}).get("catalog_capability_ids", [])
    catalog_additions = set(new_catalog) - set(old_catalog)
    if not set(old_catalog).issubset(new_catalog) or any(
        item not in actions for item in catalog_additions
    ):
        return False
    if "catalog_capability_ids" in new.get("knowledge_package", {}):
        new["knowledge_package"]["catalog_capability_ids"] = old_catalog
    # Discovered endpoints have no executor binding. A new owner-authenticated
    # DELETE or existing-boundary PATCH is metadata just like a GET: the compiler
    # excludes it from the model's selectable capabilities. Preserve every
    # existing endpoint and the complete executable plan exactly; admitting a
    # bound endpoint or changing an existing authority still requires migration.
    before_endpoints = {item["capability_id"]: item for item in old.get("api_endpoints", [])}
    after_endpoints = {item["capability_id"]: item for item in new.get("api_endpoints", [])}
    if any(after_endpoints.get(key) != value for key, value in before_endpoints.items()):
        return False
    endpoint_additions = [
        value for key, value in after_endpoints.items() if key not in before_endpoints
    ]
    existing_read_authorities = {
        value.get("authorization")
        for value in before_endpoints.values()
        if value.get("method") == "GET"
    }
    allowed_read_authorities = {"vault_owner"} | ({"firebase_auth"} & existing_read_authorities)
    if any(
        not (
            value.get("method") == "GET"
            and value.get("authorization") in allowed_read_authorities
            or value.get("method") == "DELETE"
            and value.get("authorization") == "vault_owner"
            or value.get("method") == "PATCH"
            and value.get("authorization") == "firebase_auth"
            and "firebase_auth" in existing_read_authorities
        )
        or value.get("binding_status") != "discovered_unbound"
        for value in endpoint_additions
    ):
        return False
    if endpoint_additions:
        new["api_endpoints"] = old.get("api_endpoints", [])
        for executor in new.get("plan", {}).get("executor_hierarchy", []):
            if (
                executor.get("kind") == "backend_api"
                and executor.get("status") == "adapter_required"
            ):
                if executor.get("discovered_endpoint_count") != len(after_endpoints):
                    return False
                executor["discovered_endpoint_count"] = len(before_endpoints)
    old.pop("command_completion_action_ids", None)
    new.pop("command_completion_action_ids", None)
    old_surfaces = {item["surface_id"]: item for item in old.get("interaction_surfaces", [])}
    new_surfaces = {item["surface_id"]: item for item in new.get("interaction_surfaces", [])}
    if old_surfaces.keys() != new_surfaces.keys():
        return False
    added_results: set[str] = set()
    for surface_id, before in old_surfaces.items():
        after = new_surfaces[surface_id]
        prior = before.get("allowed_results", [])
        additions = [item for item in after.get("allowed_results", []) if item not in prior]
        if not additions:
            if before != after:
                return False
            continue
        if any(item.get("presentation") != "app_result" for item in additions):
            return False
        codes = {item["result"] for item in additions}
        if codes & {item["result"] for item in prior}:
            return False
        added_results.update(codes)
        after["allowed_results"] = [
            item for item in after.get("allowed_results", []) if item not in additions
        ]
        variants = after.get("result_schema", {}).get("oneOf", [])
        after.get("result_schema", {})["oneOf"] = [
            item
            for item in variants
            if item.get("properties", {}).get("result", {}).get("const") not in codes
        ]
        if before != after:
            return False
    if (
        not added_results
        and old_tail == new_tail
        and not catalog_additions
        and not endpoint_additions
    ):
        return False
    for step in new.get("steps", []) if added_results else []:
        step["transitions"] = [
            item for item in step.get("transitions", []) if item.get("when") not in added_results
        ]
        verifier = step.get("verifier", {})
        if "outcomes" in verifier:
            verifier["outcomes"] = [
                item for item in verifier["outcomes"] if item not in added_results
            ]
    for workflow in (old, new):
        workflow.get("plan", {}).pop("knowledge_package_digest", None)
        workflow.get("knowledge_package", {}).pop("source_digest", None)
    return old == new


def _semantic_diff(
    previous: dict[str, Any] | None,
    graph: dict[str, Any],
    *,
    deprecations: tuple[dict[str, Any], ...] = (),
) -> dict[str, Any]:
    # A fresh `--check` rebuilds the same graph.  Preserve the recorded diff
    # in that case rather than comparing the graph to itself and producing an
    # artifact that changes on every verification run.
    if (
        isinstance(previous, dict)
        and str(previous.get("revision") or "") == str(graph.get("revision") or "")
        and isinstance(previous.get("semantic_diff"), dict)
    ):
        return dict(previous["semantic_diff"])
    old = _semantic_index(previous or {})
    new = _semantic_index(graph)
    added = sorted(set(new) - set(old))
    removed = sorted(set(old) - set(new))
    changed = sorted(key for key in set(new) & set(old) if new[key] != old[key])
    # A missing capability or a changed action contract can invalidate a paused
    # run. A versioned workflow change is non-breaking only when the new
    # package explicitly maps the prior cursor version and fails closed for
    # unknown cursors.
    previous_graph = previous or {}
    migrated = sorted(
        item
        for item in changed
        if item.startswith("workflows:")
        and _workflow_change_has_migration(previous_graph, graph, item)
    )
    compatible = sorted(
        item
        for item in changed
        if (
            item.startswith("workflows:")
            and _workflow_change_is_additive(previous_graph, graph, item)
        )
        or (item.startswith("actions:") and _action_change_is_additive(previous_graph, graph, item))
    )
    deprecated = sorted(
        item
        for item in [*removed, *changed]
        if item.startswith(("actions:", "workflows:"))
        and _semantic_change_has_deprecation(
            previous_graph,
            graph,
            item,
            deprecations,
        )
    )
    breaking = sorted(
        item
        for item in [*removed, *changed]
        if item.startswith(("actions:", "workflows:"))
        and item not in migrated
        and item not in compatible
        and item not in deprecated
    )
    return {
        "from_revision": str((previous or {}).get("revision") or "") or None,
        "added": added,
        "removed": removed,
        "changed": changed,
        "migrated": migrated,
        "compatible": compatible,
        "deprecated": deprecated,
        "breaking": breaking,
    }


def _require_acknowledged_semantic_changes(semantic_diff: dict[str, Any]) -> None:
    breaking = semantic_diff.get("breaking")
    if not isinstance(breaking, list) or not breaking:
        return
    raise RuntimeError(
        "Capability graph has unacknowledged breaking changes: "
        + ", ".join(str(item) for item in breaking)
        + ". Add an applicable workflow migration or exact-revision deprecation."
    )


def _previous_workflow_compatibility(previous: dict[str, Any], workflow_id: str) -> dict[str, Any]:
    compatibility = previous.get("workflow_revision_compatibility")
    if not isinstance(compatibility, dict):
        return {}
    entries = compatibility.get("workflows")
    if not isinstance(entries, list):
        return {}
    return next(
        (
            dict(entry)
            for entry in entries
            if isinstance(entry, dict) and entry.get("workflow_id") == workflow_id
        ),
        {},
    )


def _clean_revisions(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return sorted({str(item).strip() for item in value if str(item).strip()})


def _workflow_revision_compatibility(
    previous: dict[str, Any] | None,
    graph: dict[str, Any],
    semantic_diff: dict[str, Any],
) -> dict[str, Any]:
    current_revision = str(graph.get("revision") or "").strip()
    if not current_revision:
        raise RuntimeError("Capability graph revision is unavailable.")
    if (
        isinstance(previous, dict)
        and previous.get("revision") == current_revision
        and isinstance(previous.get("workflow_revision_compatibility"), dict)
    ):
        return dict(previous["workflow_revision_compatibility"])

    previous_revision = str((previous or {}).get("revision") or "").strip()
    old_workflows = _workflow_by_id(previous or {})
    migrated = set(semantic_diff.get("migrated") or [])
    additive = set(semantic_diff.get("compatible") or [])
    deprecated = set(semantic_diff.get("deprecated") or [])
    entries: list[dict[str, Any]] = []
    for workflow_id, workflow in sorted(_workflow_by_id(graph).items()):
        semantic_id = f"workflows:{workflow_id}"
        digest = _semantic_index({"workflows": [workflow]}).get(semantic_id, "")
        old = old_workflows.get(workflow_id)
        prior = _previous_workflow_compatibility(previous or {}, workflow_id)
        compatible = _clean_revisions(prior.get("compatible_graph_revisions"))
        migration_required = _clean_revisions(prior.get("migration_required_graph_revisions"))
        rejected = _clean_revisions(prior.get("rejected_graph_revisions"))
        predecessor_revisions = sorted(
            set(compatible + ([previous_revision] if previous_revision else []))
        )
        if old is not None:
            old_digest = _semantic_index({"workflows": [old]}).get(semantic_id, "")
            if semantic_id in migrated:
                migration_required = sorted(set(migration_required + predecessor_revisions))
                compatible = []
            elif semantic_id in deprecated:
                rejected = sorted(set(rejected + predecessor_revisions))
                compatible = []
            elif old_digest == digest or semantic_id in additive:
                compatible = predecessor_revisions
        entries.append(
            {
                "workflow_id": workflow_id,
                "workflow_version": _node_version(workflow),
                "workflow_digest": digest,
                "compatible_graph_revisions": compatible,
                "migration_required_graph_revisions": migration_required,
                "rejected_graph_revisions": rejected,
            }
        )
    return {
        "schema_version": WORKFLOW_REVISION_COMPATIBILITY_SCHEMA_VERSION,
        "current_graph_revision": current_revision,
        "workflows": entries,
    }


def _read_workflow_predecessor(
    ref: str, *, allow_unpublished: bool = False
) -> dict[str, Any] | None:
    return graph_history.read_workflow_predecessor(
        REPO_ROOT,
        OUTPUTS,
        ref,
        allow_unpublished=allow_unpublished,
        declared_divergent=ref in _load_workflow_predecessor_refs(),
    )


def _merged_workflow_predecessor_refs(base_ref: str | None = None) -> tuple[str, ...]:
    if not (REPO_ROOT / ".git").exists():
        return ()
    return graph_history.merged_workflow_predecessor_refs(
        REPO_ROOT, _resolve_base_commit(_resolve_base_ref(base_ref))
    )


def _merge_workflow_predecessor(
    graph: dict[str, Any],
    predecessor: dict[str, Any],
    deprecations: tuple[dict[str, Any], ...] = (),
) -> None:
    """Preserve a merged branch's history only after proving its workflow semantics."""

    current = _workflow_by_id(graph)
    compatibility = deepcopy(graph["workflow_revision_compatibility"])
    entries = {entry["workflow_id"]: entry for entry in compatibility["workflows"]}
    for workflow_id, old in _workflow_by_id(predecessor).items():
        new = current.get(workflow_id)
        semantic_id = f"workflows:{workflow_id}"
        equal = _semantic_index({"workflows": [old]}) == _semantic_index(
            {"workflows": [new] if new else []}
        )
        retired = not equal and _semantic_change_has_deprecation(
            predecessor, graph, semantic_id, deprecations
        )
        if retired:
            # The exact deprecation record rejects active runs on the old graph.
            # Do not merge that predecessor into current compatibility.
            continue
        if not equal and not _workflow_change_is_additive(predecessor, graph, semantic_id):
            raise RuntimeError(f"Workflow predecessor is not compatible: {workflow_id}")
        entry = entries[workflow_id]
        prior = _previous_workflow_compatibility(predecessor, workflow_id)
        current_rejected = set(_clean_revisions(entry.get("rejected_graph_revisions")))
        if str(predecessor["revision"]) in current_rejected:
            raise RuntimeError(f"Workflow predecessor is already rejected: {workflow_id}")
        for field in (
            "compatible_graph_revisions",
            "migration_required_graph_revisions",
            "rejected_graph_revisions",
        ):
            incoming = set(_clean_revisions(prior.get(field)))
            if field == "compatible_graph_revisions":
                # A reviewed target retirement dominates stale ancestral compatibility.
                # Do not hide existing malformed policy or an incoming rejection.
                incoming -= current_rejected
            revisions = set(_clean_revisions(entry.get(field))) | incoming
            if field == "compatible_graph_revisions":
                revisions.add(str(predecessor["revision"]))
                revisions.discard(str(graph["revision"]))
            entry[field] = sorted(revisions)
        compatible = set(entry["compatible_graph_revisions"])
        migration_required = set(entry["migration_required_graph_revisions"])
        rejected = set(entry["rejected_graph_revisions"])
        if (
            compatible & (migration_required | rejected)
            or migration_required & rejected
            or str(graph["revision"]) in migration_required | rejected
        ):
            raise RuntimeError(
                f"Workflow predecessor conflicts with revision policy: {workflow_id}"
            )
    graph["workflow_revision_compatibility"] = compatibility


def build_payload(
    *,
    workflow_predecessor_refs: tuple[str, ...] = (),
    base_ref: str | None = None,
) -> dict[str, Any]:
    previous = _read_previous(base_ref=base_ref)
    deprecations = _load_evolution_deprecations()
    graph = compile_capability_graph_from_sources()
    if graph.get("schema_version") != CAPABILITY_GRAPH_SCHEMA_VERSION:
        raise RuntimeError("capability graph compiler returned an unsupported schema")
    graph = json.loads(json.dumps(graph, sort_keys=True, default=str))
    graph["generator"] = "consent-protocol/scripts/generate_capability_graph.py"
    graph["source_digests"] = {
        "kai_action_gateway": _sha256_file(
            ROOT / "contracts" / "kai" / "kai-action-gateway.vnext.json"
        ),
        "route_orchestration_index": _sha256_file(
            ROOT / "contracts" / "kai" / "one-route-orchestration-index.v1.json"
        ),
        "product_agent_registry": _sha256_file(
            ROOT / "contracts" / "agents" / "product-agent-registry.v2.json"
        ),
        "location_agent_manifest": location_agent_manifest_source_digest(),
        "location_knowledge_package": location_knowledge_package_source_digest(),
        "service_knowledge_packages": service_knowledge_packages_source_digest(),
        "location_onboarding_runtime": location_onboarding_runtime_source_digest(),
        "location_workflow_api_contract": location_workflow_api_contract_source_digest(),
        # The generated sources above describe product inventory. These two
        # fingerprints cover compiler-owned execution/security policy as well:
        # trusted render catalog, hard confirmations, direct binding registry,
        # and the code that turns those sources into a graph.
        "capability_runtime_policy": capability_graph_policy_digest(),
        "capability_runtime_compiler": capability_graph_compiler_source_digest(),
        "capability_graph_evolution": capability_graph_evolution_source_digest(),
    }
    semantic_diff = _semantic_diff(previous, graph, deprecations=deprecations)
    _require_acknowledged_semantic_changes(semantic_diff)
    # Ref-specific provenance is diagnostic, not a semantic transition. Only
    # canonicalize a freshly proven zero transition; keep the original comparison
    # for workflow admission and reject breaking changes before serializing it.
    serialized_diff = dict(semantic_diff)
    if not any(
        semantic_diff.get(key) for key in ("added", "removed", "changed")
    ) and _semantic_index(previous or {}) == _semantic_index(graph):
        print(
            f"capability graph comparison: from_revision={semantic_diff.get('from_revision')} "
            "zero_semantic_transition=1",
            file=sys.stderr,
        )
        serialized_diff["from_revision"] = None
    graph["semantic_diff"] = serialized_diff
    graph["workflow_revision_compatibility"] = _workflow_revision_compatibility(
        previous,
        graph,
        semantic_diff,
    )
    declared_predecessors = dict.fromkeys(
        (
            *_load_workflow_predecessor_refs(),
            *workflow_predecessor_refs,
        )
    )
    predecessors = dict.fromkeys(
        (*declared_predecessors, *_merged_workflow_predecessor_refs(base_ref))
    )
    for ref in predecessors:
        predecessor = _read_workflow_predecessor(
            ref, allow_unpublished=ref not in declared_predecessors
        )
        if predecessor is not None:
            if ref in _load_workflow_predecessor_refs() and _resolve_base_commit(ref) != ref:
                # A reviewed serving pin can belong to a retained release history.
                # Workflow compatibility alone cannot approve changed actions.
                transition = _semantic_diff(predecessor, graph, deprecations=deprecations)
                _require_acknowledged_semantic_changes(transition)
            _merge_workflow_predecessor(graph, predecessor, deprecations)
    return graph


def _uat_pr_payload(
    serving_payload: dict[str, Any], base_ref: str, predecessor_refs: tuple[str, ...]
) -> dict[str, Any] | None:
    """Replay the landed PR comparison after validating the exact serving comparison."""
    ref = os.environ.get("GITHUB_REF")
    isolated = os.environ.get("UAT_CI_CANDIDATE") if ref == "refs/heads/main" else None
    source = isolated or os.environ.get("GITHUB_SHA")
    # TestFlight is dispatched from Main, but its preflight admits an exact
    # protected UAT source and the serving comparison recorded by release CI.
    normal_testflight = (
        bool(isolated)
        and os.environ.get("SOURCE_BRANCH") == "uat"
        and os.environ.get("GITHUB_WORKFLOW_REF")
        == "hushh-labs/hushh-research/.github/workflows/ship-ios-testflight.yml@refs/heads/main"
    )
    declared_serving = (
        (ref == "refs/heads/uat" and not isolated) or normal_testflight
    ) and base_ref in _load_workflow_predecessor_refs()
    if (
        os.environ.get("GITHUB_EVENT_NAME") != "workflow_dispatch"
        or (
            not isolated
            and ref not in {"refs/heads/dev", "refs/heads/uat", "refs/heads/uat-isolated"}
        )
        or os.environ.get("CI_VALIDATION_LEVEL") != "release"
        or not re.fullmatch(r"[0-9a-f]{40}", base_ref)
        or (_resolve_base_commit(base_ref) != base_ref and not declared_serving)
        or not source
        or _resolve_base_commit("HEAD") != source
        or _resolve_base_commit("HEAD^2") is None
    ):
        return None
    parent = _resolve_base_commit("HEAD^1")
    if parent is None:
        return None
    ancestry = subprocess.run(  # noqa: S603 - fixed git executable and validated commits
        ["git", "merge-base", "--is-ancestor", base_ref, parent],  # noqa: S607
        cwd=REPO_ROOT,
        check=False,
    )
    if ancestry.returncode and (ancestry.returncode != 1 or not declared_serving):
        return None
    pr_payload = build_payload(base_ref=parent, workflow_predecessor_refs=predecessor_refs)
    if {**pr_payload, "semantic_diff": serving_payload["semantic_diff"]} != serving_payload:
        return None
    return pr_payload


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--check", action="store_true", help="fail when a committed mirror is stale"
    )
    parser.add_argument(
        "--workflow-predecessor-ref",
        action="append",
        default=[],
        help="preserve a merged ancestor's workflow history after semantic compatibility proof",
    )
    parser.add_argument(
        "--base-ref",
        default=None,
        help=(
            "ref the breaking-change gate compares against; overrides "
            f"{CAPABILITY_GRAPH_BASE_REF_ENV}, GITHUB_BASE_REF and WEB_TARGETED_BASE_REF"
        ),
    )
    args = parser.parse_args()
    predecessor_refs = tuple(args.workflow_predecessor_ref)
    payload = build_payload(workflow_predecessor_refs=predecessor_refs, base_ref=args.base_ref)
    text = json.dumps(payload, indent=2, sort_keys=True) + "\n"
    if args.check and OUTPUTS[0].is_file() and OUTPUTS[0].read_text(encoding="utf-8") != text:
        pr_payload = _uat_pr_payload(payload, _resolve_base_ref(args.base_ref), predecessor_refs)
        if pr_payload is not None:
            pr_text = json.dumps(pr_payload, indent=2, sort_keys=True) + "\n"
            if OUTPUTS[0].read_text(encoding="utf-8") == pr_text:
                print("Capability graph: verified serving transition and landed PR comparison.")
                text = pr_text
    stale = []
    for output in OUTPUTS:
        current = output.read_text(encoding="utf-8") if output.exists() else ""
        if current != text:
            stale.append(output)
            if not args.check:
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_text(text, encoding="utf-8")
    if args.check and stale:
        joined = ", ".join(str(path.relative_to(REPO_ROOT)) for path in stale)
        raise SystemExit(
            f"CapabilityGraphV1 artifacts are stale: {joined}. "
            f"Comparison base: {_resolve_base_ref(args.base_ref)}. "
            "For a standalone check, set CAPABILITY_GRAPH_BASE_REF to the verified destination "
            "SHA and rerun npm run verify:capability-graph before rebuilding. "
            "If still stale, run npm run build:capability-graph with that same base."
        )
    print(
        "CapabilityGraphV1 is current "
        f"(revision={payload.get('revision')}, actions={len(payload.get('actions') or [])}, "
        f"workflows={len(payload.get('workflows') or [])})."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
