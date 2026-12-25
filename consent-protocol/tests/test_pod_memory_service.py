"""Tests for per-pod agent memory.

These assert the four invariants named in the module docstring, not just that the code
runs. The isolation and no-plaintext tests are the load-bearing ones: they are what make
"the pod may remember" safe under the revised Agent Architecture Doctrine.
"""

from __future__ import annotations

import base64
import json

import pytest

from hushh_mcp.services.pod_memory_service import (
    PodMemoryError,
    PodMemoryStore,
    resolve_pod_memory_service,
)

_KEY_A = b"pod-key-alpha-32-bytes-long-xxxx"
_KEY_B = b"pod-key-bravo-32-bytes-long-yyyy"


def _store(hushh_id: str = "ha1_alice", key: bytes = _KEY_A) -> PodMemoryStore:
    return PodMemoryStore(hushh_id=hushh_id, pod_key=key)


# --- invariant 1: memory never crosses a pod boundary ------------------------------


def test_search_for_another_owner_raises():
    s = _store("ha1_alice")
    s.add(text="Alice prefers morning flights out of SEA")
    with pytest.raises(PodMemoryError):
        s.search(hushh_id="ha1_bob", query="flights")


def test_store_requires_an_owner():
    with pytest.raises(PodMemoryError):
        PodMemoryStore(hushh_id="", pod_key=_KEY_A)


def test_store_requires_a_pod_key():
    with pytest.raises(PodMemoryError):
        PodMemoryStore(hushh_id="ha1_alice", pod_key=b"")


def test_another_pods_key_cannot_read_this_pods_memory():
    """The strongest isolation claim: even holding the ciphertext, a different pod key
    neither matches the search index nor recovers the text."""
    alice = _store("ha1_alice", _KEY_A)
    rec = alice.add(text="Alice's cardiologist is Dr Reyes")
    assert rec is not None

    # A second pod, different key, handed the same sealed record.
    bob = _store("ha1_bob", _KEY_B)
    bob._records.append(rec)  # simulate a leaked blob landing in another pod

    # The keyed digests were computed under Alice's key, so Bob's query cannot match them.
    assert bob.search(hushh_id="ha1_bob", query="cardiologist") == []


# --- invariant 2: only ciphertext at rest ------------------------------------------


def test_plaintext_never_appears_at_rest():
    s = _store()
    secret = "Alice's passport number is X1234567"
    s.add(text=secret)
    exported = s.export()
    assert "passport number" not in exported
    assert "X1234567" not in exported
    # and the export really is the record set, not an empty stub
    assert len(json.loads(exported)) == 1


def test_search_index_holds_no_plaintext_tokens():
    s = _store()
    rec = s.add(text="renew the passport before travel")
    assert rec is not None
    assert "passport" not in " ".join(rec.token_digests)
    assert "travel" not in " ".join(rec.token_digests)


def test_roundtrip_recovers_text_for_the_owning_pod():
    s = _store()
    s.add(text="Alice prefers aisle seats and no red-eye flights")
    hits = s.search(hushh_id="ha1_alice", query="aisle seats")
    assert hits, "the owning pod must be able to recall its own memory"
    _, plain = hits[0]
    assert "aisle seats" in plain


# --- behaviour --------------------------------------------------------------------


def test_empty_text_is_not_stored():
    s = _store()
    assert s.add(text="   ") is None
    assert len(s) == 0


def test_search_ranks_stronger_overlap_first():
    s = _store()
    s.add(text="a note about coffee")
    s.add(text="a longer note about coffee and espresso machines")
    hits = s.search(hushh_id="ha1_alice", query="coffee espresso")
    assert len(hits) == 2
    assert "espresso" in hits[0][1], "the record matching more query terms must rank first"


def test_purge_clears_everything():
    s = _store()
    s.add(text="something forgettable")
    assert s.purge() == 1
    assert len(s) == 0


# --- invariant 3: flag-off is inert, and the hub never gets memory ------------------


def test_hub_gets_no_memory_even_with_the_flag_on(monkeypatch):
    """The doctrine's first half, proven by test rather than prose: outside pod mode the
    runtime gets no memory service regardless of the kill-switch."""
    monkeypatch.setenv("POD_AGENT_MEMORY_ENABLED", "1")
    monkeypatch.delenv("HUSSH_POD_MODE", raising=False)
    assert resolve_pod_memory_service() is None


def test_pod_without_the_flag_gets_no_memory(monkeypatch):
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.delenv("POD_AGENT_MEMORY_ENABLED", raising=False)
    assert resolve_pod_memory_service() is None


def test_pod_with_flag_but_no_identity_fails_safe(monkeypatch):
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("POD_AGENT_MEMORY_ENABLED", "1")
    monkeypatch.delenv("HUSSH_ID", raising=False)
    monkeypatch.delenv("HUSSH_POD_MEMORY_KEY", raising=False)
    assert resolve_pod_memory_service() is None


def test_pod_fully_configured_resolves_a_service(monkeypatch):
    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("POD_AGENT_MEMORY_ENABLED", "1")
    monkeypatch.setenv("HUSSH_ID", "ha1_alice")
    monkeypatch.setenv("HUSSH_POD_MEMORY_KEY", base64.b64encode(_KEY_A).decode("ascii"))
    svc = resolve_pod_memory_service()
    assert svc is not None
    assert hasattr(svc, "search_memory") and hasattr(svc, "add_session_to_memory")


def test_memory_initialization_never_logs_private_custody_failures(monkeypatch, caplog):
    from hushh_mcp.services import byoc_key_custody

    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("POD_AGENT_MEMORY_ENABLED", "1")
    monkeypatch.setenv("HUSSH_ID", "private-owner-sentinel")
    monkeypatch.setattr(byoc_key_custody, "byoc_custody_configured", lambda: True)

    def unavailable():
        raise byoc_key_custody.ByocKeyCustodyError("private-provider-body-sentinel")

    monkeypatch.setattr(byoc_key_custody, "resolve_pod_log_key", unavailable)
    caplog.set_level("INFO")
    assert resolve_pod_memory_service() is None
    assert "pod_memory.build_failed reason=ByocKeyCustodyError" in caplog.text
    assert "private-owner-sentinel" not in caplog.text
    assert "private-provider-body-sentinel" not in caplog.text
    assert all(record.exc_info is None for record in caplog.records)


def test_byoc_memory_rechecks_custody_without_duplicate_unwrap(monkeypatch):
    from types import SimpleNamespace

    from hushh_mcp.services import byoc_key_custody, pod_memory_bank, pod_storage

    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("POD_AGENT_MEMORY_ENABLED", "1")
    monkeypatch.setenv("HUSSH_ID", "ha1_alice")
    monkeypatch.setattr(byoc_key_custody, "byoc_custody_configured", lambda: True)
    attempts = []
    log_keys = []

    def custody():
        attempts.append(True)
        if len(attempts) > 1:
            raise byoc_key_custody.ByocKeyCustodyError("access withdrawn")
        return _KEY_A

    def storage(*, log_key):
        log_keys.append(log_key)
        return SimpleNamespace(_log=None)

    monkeypatch.setattr(byoc_key_custody, "resolve_pod_log_key", custody)
    monkeypatch.setattr(pod_storage, "resolve_pod_storage", storage)
    monkeypatch.setattr(pod_memory_bank, "resolve_memory_bank_service", lambda: None)
    assert resolve_pod_memory_service() is not None
    assert log_keys == [_KEY_A]
    # A later request cannot reuse custody after cloud authorization is lost.
    assert resolve_pod_memory_service() is None
    assert len(attempts) == 2


# -- authenticated sealing (AES-256-GCM) ---------------------------------------
#
# The seal was an unauthenticated XOR keystream. These assert the two properties
# that change, both of which a placeholder cannot be excused for once real
# holdings pass through it.


def _key() -> bytes:
    return b"pod-key-material-for-tests-32b!!"


def test_a_tampered_record_refuses_to_open_rather_than_opening_wrong():
    """The defect that mattered most: a keystream cipher with no MAC is malleable,
    so flipping a ciphertext bit flips exactly that plaintext bit, undetectably.
    An agent whose job is to remember you accurately must fail loudly instead of
    reciting something its owner never said."""
    import base64

    from hushh_mcp.services.pod_memory_service import PodMemoryError, _seal, _unseal

    blob = _seal(_key(), "the owner said yes", owner="hushh-1")
    prefix, b64 = blob.split(".", 1)
    raw = bytearray(base64.b64decode(b64))
    raw[-1] ^= 0x01  # one bit, anywhere in the ciphertext
    tampered = f"{prefix}.{base64.b64encode(bytes(raw)).decode()}"

    with pytest.raises(PodMemoryError):
        _unseal(_key(), tampered, owner="hushh-1")


def test_identical_plaintexts_produce_different_ciphertexts():
    """The old nonce was sha256(plaintext + time_ns), so equal records could collide
    on a nonce — catastrophic for a keystream — and equal nonces proved equal
    content without decrypting anything."""
    from hushh_mcp.services.pod_memory_service import _seal

    a = _seal(_key(), "same text", owner="hushh-1")
    b = _seal(_key(), "same text", owner="hushh-1")
    assert a != b


def test_a_record_cannot_be_replayed_into_another_owners_pod():
    """Owner is bound as AAD, so a sealed record is bound to WHOSE it is, not merely
    to the key that sealed it."""
    from hushh_mcp.services.pod_memory_service import PodMemoryError, _seal, _unseal

    blob = _seal(_key(), "private note", owner="hushh-owner-a")
    assert _unseal(_key(), blob, owner="hushh-owner-a") == "private note"

    with pytest.raises(PodMemoryError):
        _unseal(_key(), blob, owner="hushh-owner-b")


def test_the_legacy_format_is_refused_not_silently_read():
    """Accepting an unversioned blob would quietly reinstate the malleability this
    change removed. Nothing durable was ever written in that format."""
    import base64

    from hushh_mcp.services.pod_memory_service import PodMemoryError, _unseal

    legacy = base64.b64encode(b"x" * 32).decode("ascii")  # no version prefix
    with pytest.raises(PodMemoryError):
        _unseal(_key(), legacy, owner="hushh-1")


def test_a_wrong_key_refuses_rather_than_returning_garbage():
    from hushh_mcp.services.pod_memory_service import PodMemoryError, _seal, _unseal

    blob = _seal(_key(), "secret", owner="hushh-1")
    with pytest.raises(PodMemoryError):
        _unseal(b"a-completely-different-key-32b!!", blob, owner="hushh-1")


def test_plaintext_never_appears_in_the_sealed_blob():
    from hushh_mcp.services.pod_memory_service import _seal

    bank = "canary-bank-name"
    balance = "canary-balance-12345-secret"
    blob = _seal(_key(), f"my {bank} balance is {balance}", owner="hushh-1")
    assert bank not in blob
    assert balance not in blob


# -- schema 2 vocabulary --------------------------------------------------------------


def test_schema_two_names_its_kinds_and_bounds():
    from hushh_mcp.services import pod_memory_service as mod

    assert mod.MEMORY_SCHEMA_VERSION == 2
    assert mod.MEMORY_KIND_RAW == "agent_memory"
    assert {
        "agent_memory_fact",
        "agent_memory_supersede",
        "agent_memory_revoke",
        "agent_memory_review",
        "agent_memory_provider_consent",
    } <= mod.MEMORY_RECORD_KINDS
    assert mod.MEMORY_FACT_MAX_CHARS == 300
    assert mod.MEMORY_REVIEW_MAX_OPS == 5
    assert mod.MEMORY_PROVIDER_CONSENT_SCOPE == "cap.memory.provider.process"


def test_a_curated_fact_outranks_the_transcript_line_it_came_from():
    """Same overlap, same words: the fact wins, so a correction written by the
    review beats the transcript in which the person said the thing it corrects."""
    s = PodMemoryStore(hushh_id="ha1_alice", pod_key=_key())
    s.add(text="she prefers aisle seats on long flights", author="user")  # raw, older
    s.add(text="she prefers aisle seats on long flights", author="review", kind="fact")
    hits = s.search(hushh_id="ha1_alice", query="aisle seats flights")
    assert [rec.kind for rec, _ in hits] == ["fact", "raw"]


def test_the_digest_is_curated_facts_only_newest_first_and_bounded():
    s = PodMemoryStore(hushh_id="ha1_alice", pod_key=_key())
    s.add(text="raw transcript line that must never be in a prompt", author="user")
    s.add(text="fact one", author="review", kind="fact")
    older = s.add(text="fact zero", author="review", kind="fact")
    assert older is not None
    # Force ordering: make "fact zero" older than "fact one".
    object.__setattr__(older, "created_at_ms", 1)
    digest = s.digest(max_chars=4000)
    assert digest.splitlines() == ["- fact one", "- fact zero"]
    assert "transcript" not in digest
    assert s.digest(max_chars=12) == "- fact one"
    assert s.digest(max_chars=0) == ""
    s.apply_revoke(owner="ha1_alice", memory_ids=[older.memory_id])
    assert s.digest(max_chars=4000) == "- fact one"


def test_the_persisted_record_carries_its_kind_outside_the_seal():
    from hushh_mcp.services.pod_memory_service import SealedMemory

    s = PodMemoryStore(hushh_id="ha1_alice", pod_key=_key())
    rec = s.add(text="a curated fact", kind="fact")
    assert rec is not None
    payload = rec.as_payload(_key())
    assert payload["kind"] == "fact"
    assert SealedMemory.from_payload(_key(), payload).is_fact
    legacy = {k: v for k, v in payload.items() if k != "kind"}
    assert SealedMemory.from_payload(_key(), legacy).kind == "raw"


async def test_private_chat_memory_maps_only_verified_owner_and_commits_new_events():
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from google.adk.events import Event
    from google.adk.sessions import Session

    from hushh_mcp.one_adk.consent_redaction import consent_invocations_state_key
    from hushh_mcp.one_adk.pod_chat_memory import PodChatMemory

    original = Session(
        id="synthetic-chat",
        app_name="one",
        user_id="firebase-owner",
        state={consent_invocations_state_key("b" * 32): ["shared-original", "shared-derived"]},
        events=[
            Event(id="prior", author="user"),
            Event(id="new", author="model", invocation_id="ordinary"),
            Event(id="shared", author="model", invocation_id="shared-original"),
            Event(id="derived", author="model", invocation_id="shared-derived"),
            Event(id="unknown-lineage", author="model"),
        ],
    )
    service = SimpleNamespace(add_session_to_memory=AsyncMock(), search_memory=AsyncMock())
    context = SimpleNamespace(
        owner="firebase-owner",
        hushh_id="ha1_owner",
        require_access=AsyncMock(),
        sessions=SimpleNamespace(get_session=AsyncMock(return_value=original)),
    )
    memory = PodChatMemory(context, service)
    memory._prior_event_ids = {"prior"}
    await memory.commit(SimpleNamespace(thread_id="synthetic-chat"))
    stored = service.add_session_to_memory.call_args.args[0]
    assert stored.user_id == "ha1_owner"
    assert [event.id for event in stored.events] == ["new"]
    assert original.user_id == "firebase-owner" and len(original.events) == 5
    original.events = [event for event in original.events if event.id == "shared"]
    await memory.commit(SimpleNamespace(thread_id="synthetic-chat"))
    service.add_session_to_memory.assert_awaited_once()
    with pytest.raises(PermissionError):
        await memory.search_memory(app_name="one", user_id="foreign-owner", query="synthetic")
    service.search_memory.assert_not_awaited()


async def test_resolve_pod_memory_service_reuses_matching_owner_recovery_projection(monkeypatch):
    import base64
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from hushh_mcp.services import pod_memory_service as pms_mod

    monkeypatch.setenv("HUSSH_POD_MODE", "1")
    monkeypatch.setenv("HUSSH_ID", "ha1_owner")
    monkeypatch.setenv("HUSSH_POD_MEMORY_KEY", base64.b64encode(b"M" * 32).decode("ascii"))
    monkeypatch.setenv("POD_AGENT_MEMORY_ENABLED", "1")

    cold_log = SimpleNamespace(
        _owner_id="ha1_owner",
        require_open=AsyncMock(),
        replay=AsyncMock(return_value=[]),
    )
    warm_log = SimpleNamespace(
        _owner_id="ha1_owner",
        require_open=AsyncMock(),
        replay=AsyncMock(side_effect=AssertionError("cold replay should be bypassed")),
    )
    warm_projection = SimpleNamespace(replay=AsyncMock(return_value=[]))
    monkeypatch.setattr(pms_mod, "_resolve_log", lambda **_kw: cold_log)
    monkeypatch.setattr(
        "hushh_mcp.services.pod_memory_bank.resolve_memory_bank_service", lambda: None
    )

    # Matching owner authority reuses warm recovery_projection + warm log.
    monkeypatch.setattr(
        "hushh_mcp.services.pod_session_authority.active_session_authority",
        lambda: SimpleNamespace(
            store=SimpleNamespace(_log=warm_log),
            recovery_projection=warm_projection,
        ),
    )
    svc = pms_mod.resolve_pod_memory_service()
    assert svc is not None
    assert await svc.fact_index(limit=10) == []
    warm_projection.replay.assert_awaited_once_with(warm_log)
    cold_log.replay.assert_not_awaited()

    # Negative control: foreign authority log owner never leaks into this owner's memory service.
    foreign_projection = SimpleNamespace(replay=AsyncMock(return_value=[]))
    monkeypatch.setattr(
        "hushh_mcp.services.pod_session_authority.active_session_authority",
        lambda: SimpleNamespace(
            store=SimpleNamespace(_log=SimpleNamespace(_owner_id="ha1_other")),
            recovery_projection=foreign_projection,
        ),
    )
    svc_foreign = pms_mod.resolve_pod_memory_service()
    assert svc_foreign is not None
    assert await svc_foreign.fact_index(limit=10) == []
    foreign_projection.replay.assert_not_awaited()
    cold_log.replay.assert_awaited_once()
