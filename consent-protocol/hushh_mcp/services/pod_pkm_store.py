"""Log-backed PKM for the pod: SQLite is the index, the sealed commit log is the truth.

Composition, not invention: this wraps the oracle-conformant
:class:`SqlitePkmWriteEngine` and appends every SUCCESSFUL mutating operation to
the :class:`PodCommitLog` -- after the engine committed, so the log never
records an operation the store refused (a conflict, a binding mismatch), and
idempotent replays are never logged twice.

``rebuild`` is the durability story on an ephemeral-disk platform: kill the
SQLite file, replay the log through a fresh engine, and the store is back --
same ciphertext, same revisions, same commit ids. The engine's own idempotency
ledger makes replay safe even against a partially-surviving database.

This class satisfies the ``PkmWriteEngine`` Protocol, so everything that speaks
to the seam (the service, the oracle) can run against it unchanged.
"""

from __future__ import annotations

import logging
import re
from datetime import datetime, timezone
from typing import Any

from hushh_mcp.services import pod_fold_checkpoint
from hushh_mcp.services.pkm_sqlite_engine import SqlitePkmWriteEngine
from hushh_mcp.services.pod_commit_log import PodCommitLog, PodLogCursor

logger = logging.getLogger(__name__)

_SECRET_KEY_RE = re.compile(
    r"(access_?token|refresh_?token|plaid_?token|secret|password|passphrase|vault_?key|private_?key|api_?key|pan|cvv|pin|account_?number|routing_?number)",
    re.IGNORECASE,
)
_RAW_LONG_DIGITS_RE = re.compile(r"\b\d{9,17}\b")
_ISO_CURRENCY_RE = re.compile(r"^[A-Z]{3}$")
_STALE_DAYS_THRESHOLD = 30

_KIND_BY_OP = {
    "commit_domain_mutation": "pkm_commit",
    "merge_domain_summary": "pkm_merge_summary",
    "delete_domain": "pkm_delete",
    "delete_domain_legacy": "pkm_delete_legacy",
}
_OP_BY_KIND = {kind: op for op, kind in _KIND_BY_OP.items()}
_CHECKPOINT_MAX_BYTES = 8 * 1024 * 1024


def _decode_checkpoint(state: Any, _cursor: PodLogCursor) -> list[tuple[str, dict[str, Any]]]:
    """The owner's saved operations, oldest first. Any other shape is refused."""
    if not isinstance(state, list):
        raise ValueError("operations")
    operations = []
    for row in state:
        kind, payload = row
        if kind not in _OP_BY_KIND or not isinstance(payload, dict):
            raise ValueError("operation")
        operations.append((kind, payload))
    return operations


def _plain_params(params: dict[str, Any]) -> dict[str, Any]:
    """JSON-ready copy of the stored-procedure params (JsonParam wrappers unwrapped)."""
    return {key: getattr(value, "value", value) for key, value in params.items()}


def _applied(op: str, result: Any) -> bool:
    """Did this operation change state? Only then does it belong in the log.

    Dict results carry the stored-procedure shape (conflict / idempotent_replay /
    success / deleted). Non-dict results (merge returns True, legacy delete
    returns a boolean) are applied exactly when truthy -- the first cut got this
    wrong and silently dropped every summary merge from the log, which the
    rebuild test caught as a summary that did not survive.
    """
    if isinstance(result, dict):
        if result.get("conflict"):
            return False
        if op == "commit_domain_mutation" and result.get("idempotent_replay"):
            return False
        return bool(result.get("success") or result.get("deleted"))
    return bool(result)


def _scrub_mirror_value(value: Any, *, depth: int = 0) -> Any:
    """Fail-closed scrubbing of secrets, PAN/CVV/PIN, Plaid tokens, and raw 9-17 digit numbers."""
    if depth > 8:
        return None
    if isinstance(value, str):
        return _RAW_LONG_DIGITS_RE.sub("[redacted-number]", value)
    if isinstance(value, list):
        return [_scrub_mirror_value(item, depth=depth + 1) for item in value[:128]]
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for raw_key, raw_val in value.items():
            key = str(raw_key)
            if _SECRET_KEY_RE.search(key):
                continue
            cleaned[key] = _scrub_mirror_value(raw_val, depth=depth + 1)
        return cleaned
    return value


def _compute_stale_gt_30d(
    observation_date: str | None,
    *,
    explicit_flag: Any = None,
    explicit_days: Any = None,
) -> bool:
    if isinstance(explicit_flag, bool) and explicit_flag:
        return True
    if isinstance(explicit_days, (int, float)) and not isinstance(explicit_days, bool):
        return int(explicit_days) > _STALE_DAYS_THRESHOLD
    if not observation_date:
        return False
    raw = str(observation_date).strip()
    try:
        parsed = (
            datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if "T" in raw
            else datetime.fromisoformat(f"{raw[:10]}T00:00:00+00:00")
        )
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        delta_days = (datetime.now(timezone.utc) - parsed.astimezone(timezone.utc)).days
        return delta_days > _STALE_DAYS_THRESHOLD
    except ValueError:
        return False


def _extract_single_currency(projection: dict[str, Any]) -> str | None:
    """Return a single 3-letter ISO currency code or None if multi-currency (never merge USD/INR)."""
    raw_currencies = projection.get("currencies")
    if isinstance(raw_currencies, list):
        valid = {
            str(c).strip().upper()
            for c in raw_currencies
            if isinstance(c, str) and _ISO_CURRENCY_RE.fullmatch(c.strip().upper())
        }
        if len(valid) > 1:
            return None
        if len(valid) == 1:
            return next(iter(valid))
    raw_currency = str(projection.get("currency") or "").strip().upper()
    return raw_currency if _ISO_CURRENCY_RE.fullmatch(raw_currency) else None


def extract_financial_mirror_projection(
    snapshot: dict[str, Any] | None, *, owner_user_id: str
) -> dict[str, Any] | None:
    """Extract a bounded, scrubbed read-only financial mirror from a PodPkmStore snapshot."""
    if not isinstance(snapshot, dict):
        return None
    snapshot_owner = str(snapshot.get("user_id") or "").strip()
    if snapshot_owner and snapshot_owner != owner_user_id:
        raise PermissionError("pod_pkm_owner_mismatch")
    manifest = snapshot.get("manifest")
    if not isinstance(manifest, dict):
        return None
    summary = manifest.get("summary_projection")
    if not isinstance(summary, dict) or not summary:
        return None

    portfolio_snapshot = summary.get("portfolio_snapshot")
    derived_v1 = summary.get("financial.derived_v1") or summary.get("financial_derived_v1")
    nws_report = summary.get("nws_report")
    if (
        not isinstance(portfolio_snapshot, dict)
        and not isinstance(derived_v1, dict)
        and not isinstance(nws_report, dict)
    ):
        return None

    obs_raw = (
        summary.get("observation_date")
        or (portfolio_snapshot.get("as_of") if isinstance(portfolio_snapshot, dict) else None)
        or (derived_v1.get("computed_at") if isinstance(derived_v1, dict) else None)
        or snapshot.get("updated_at")
    )
    observation_date = str(obs_raw).strip()[:30] if obs_raw else None
    is_stale_gt_30d = _compute_stale_gt_30d(
        observation_date,
        explicit_flag=summary.get("is_stale_gt_30d")
        if "is_stale_gt_30d" in summary
        else summary.get("is_stale"),
        explicit_days=summary.get("stale_days"),
    )
    currency = _extract_single_currency(
        portfolio_snapshot if isinstance(portfolio_snapshot, dict) else summary
    )

    mirror: dict[str, Any] = {
        "source": "pod_pkm_store",
        "owner_id": owner_user_id,
        "observation_date": observation_date,
        "is_stale_gt_30d": is_stale_gt_30d,
        "currency": currency,
        "content_revision": snapshot.get("content_revision"),
        "untrusted_data": True,
        "instruction_authority": "none",
    }
    if isinstance(portfolio_snapshot, dict):
        mirror["portfolio_snapshot"] = _scrub_mirror_value(portfolio_snapshot)
    if isinstance(derived_v1, dict):
        mirror["financial.derived_v1"] = _scrub_mirror_value(derived_v1)
    if isinstance(nws_report, dict):
        # Preserve owner-supplied NWS report verbatim (scrubbing only secret keys/tokens).
        mirror["nws_report"] = _scrub_mirror_value(nws_report)
    return mirror


class PodPkmStore:
    """The pod's PKM data plane: oracle-conformant engine + durable log."""

    engine_id = "sqlite+log"

    def __init__(
        self,
        engine: SqlitePkmWriteEngine,
        log: PodCommitLog,
        *,
        replayed_record_count: int = -1,
    ) -> None:
        self._engine = engine
        self._log = log
        self._replayed_record_count = replayed_record_count

    @property
    def replayed_record_count(self) -> int:
        """Records read and verified at rebuild; -1 for a store built without one."""
        return self._replayed_record_count

    async def require_open(self) -> None:
        """Admission for consumers of this store's derived SQLite index."""
        await self._log.require_open()

    # -- mutations: engine first, then the log ---------------------------------------

    async def _mutate(self, op: str, params: dict[str, Any]) -> Any:
        # Existing SQLite-first semantics remain. This admission check blocks
        # work begun after closure; append's CAS blocks committed successors.
        # It is not a transaction spanning SQLite and object storage or a drain
        # of local mutations already admitted before the fence.
        await self._log.require_open()
        result = await getattr(self._engine, op)(params)
        if _applied(op, result):
            # Engine first, log second: the log records what HAPPENED. The
            # opposite order would let a crashed process replay an operation the
            # store never accepted. If the append itself fails the caller sees
            # the error with the engine already committed -- the same "row stays
            # visibly ahead for reconcile" posture the hub takes, and the next
            # rebuild reconverges via the engine's idempotency ledger.
            await self._log.append(_KIND_BY_OP[op], _plain_params(params))
        await self._log.require_open()
        return result

    async def commit_domain_mutation(self, params: dict[str, Any]) -> Any:
        return await self._mutate("commit_domain_mutation", params)

    async def merge_domain_summary(self, params: dict[str, Any]) -> Any:
        return await self._mutate("merge_domain_summary", params)

    async def delete_domain(self, params: dict[str, Any]) -> Any:
        return await self._mutate("delete_domain", params)

    async def delete_domain_legacy(self, params: dict[str, Any]) -> Any:
        return await self._mutate("delete_domain_legacy", params)

    # -- reads: straight through ------------------------------------------------------

    async def get_domain_snapshot(self, params: dict[str, Any]) -> Any:
        await self._log.require_open()
        result = await self._engine.get_domain_snapshot(params)
        await self._log.require_open()
        return result

    async def read_financial_mirror(
        self,
        owner_user_id: str,
        *,
        expected_owner_id: str | None = None,
    ) -> dict[str, Any] | None:
        """Read the owner's in-pod financial mirror (<50ms) with strict owner isolation.

        Fail-closed: raises ``PermissionError("pod_pkm_owner_mismatch")`` if the caller
        asks for any owner other than ``expected_owner_id`` or if the snapshot owner disagrees.
        Returns ``None`` when no financial mirror is present so callers fall back cleanly.
        """
        clean_owner = str(owner_user_id or "").strip()
        if not clean_owner:
            raise PermissionError("pod_pkm_owner_required")
        if expected_owner_id is not None and str(expected_owner_id).strip() != clean_owner:
            raise PermissionError("pod_pkm_owner_mismatch")
        snapshot = await self.get_domain_snapshot(
            {"p_user_id": clean_owner, "p_domain": "financial"}
        )
        return extract_financial_mirror_projection(snapshot, owner_user_id=clean_owner)

    # -- durability -------------------------------------------------------------------

    @classmethod
    async def rebuild(
        cls, log: PodCommitLog, sqlite_path: str, *, owner_user_id: str
    ) -> "PodPkmStore":
        """Reconstruct the SQLite index from the log, for ONE owner. The log IS the record.

        Chain verification happens inside the fold -- a tampered log refuses to
        rebuild rather than materializing altered history.

        Only PKM records are held, and a sealed checkpoint of this owner's
        operations lets the next start read just the records added since.

        ``owner_user_id`` is REQUIRED, and required is the point. This replayed every
        record and dispatched on ``kind`` alone, with no check that the payload
        belonged to this pod's owner -- while ``CommitLogPodStorage.restore``, reading
        the SAME log, does filter on ``hushh_id``. Two consumers of one log, one
        filtering and one not, is the shape a leak hides in.

        It was dormant because pod-unique keys and prefixes meant a log only ever held
        one owner's records, so configuration was standing in for a guard. That is
        exactly the positional-rather-than-cryptographic defence the north star moves
        away from, and it gets weaker rather than stronger as pods become persistent
        and deployable into projects hussh does not own -- where the bucket layout is
        somebody else's decision. A shared bucket plus a shared log key would have let
        one pod rebuild another person's entire PKM into its own index.

        Making the parameter required rather than optional is deliberate: a rebuild
        that does not know whose index it is building is not a rebuild anyone should
        be able to ask for by accident.
        """
        checkpoint = pod_fold_checkpoint.FoldCheckpoint(
            log,
            key=pod_fold_checkpoint.PKM_KEY,
            owner=owner_user_id,
            hushh_id=log._owner_id,
            max_bytes=_CHECKPOINT_MAX_BYTES,
            decode=_decode_checkpoint,
        )
        anchor, saved = await checkpoint.start()
        records, cursor = await pod_fold_checkpoint.fold_matching(log, anchor, _OP_BY_KIND)
        operations = list(saved or ())
        skipped_foreign = 0
        for record in records:
            payload = record["payload"]
            if str(payload.get("p_user_id") or "") != owner_user_id:
                # Counted, not silently dropped: a foreign record in this log means
                # either a shared store or a recycled pod, and both are worth seeing.
                skipped_foreign += 1
                continue
            operations.append((record["kind"], payload))
        engine = SqlitePkmWriteEngine(sqlite_path)
        for kind, payload in operations:
            await getattr(engine, _OP_BY_KIND[kind])(payload)
        if skipped_foreign:
            logger.warning(
                "pod_pkm_store.rebuild_skipped_foreign_records count=%d", skipped_foreign
            )
        await checkpoint.save_if_due(cursor, lambda: [list(row) for row in operations])
        await log.require_open()
        verified = (cursor.seq if cursor else 0) - (anchor.seq if anchor else 0)
        return cls(engine, log, replayed_record_count=verified)
