"""Admission must not report a specialist ready and then refuse it.

`resolve_specialist_availability` had NO test file at all, which is how its
authority pre-gate became dead code without anyone noticing: the branch tested
`not is_wired_specialist(agent_id)` -- whether the specialist was REGISTERED --
and once all three authority-ingress specialists were wired the condition could
never fire again. Admission answered `ready`, dispatch then raised
`EXACT_AUTHORITY_REQUIRED`, and the accurate per-specialist messages in
`_specialist_turn` were unreachable.

Registration is not authorisation. These tests pin that distinction.

History: e7a11c7474 added an ``exact_authority_available`` admission argument;
it did not survive the August pod-branch sync and was then superseded. Email
(23096aa92d) and Documents (761640596f) moved to owner-bound invocation
capabilities checked at dispatch, which a turn with no information refs still
satisfies, so a refs-only pre-gate would now refuse working specialists.
Connections and Connected Systems are registered only by the owner-bound pod
(``register_pod_specialists``), so outside a pod the registration pre-gate is
again the honest answer. The removed argument's cases are replaced below.
"""

from __future__ import annotations

import dataclasses
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from hushh_mcp.adk_bridge.contract import (  # noqa: E402
    A2AAuthorityContext,
    supplies_exact_authority,
)
from hushh_mcp.one_adk.specialist_availability import (  # noqa: E402
    _AUTHORITY_INGRESS_ONLY,
    resolve_specialist_availability,
)

USER = "HA1AVAIL0000001"
TOKEN = "consent-token-stub"  # noqa: S105 - a placeholder, never validated here


def _availability(agent_id: str, **kw):
    return resolve_specialist_availability(
        agent_id=agent_id,
        user_id=USER,
        consent_token=TOKEN,
        voice_context={},
        **kw,
    )


def _invocation_only() -> A2AAuthorityContext:
    """Exactly what a first-party hop carries today: permission to start, nothing more."""
    return A2AAuthorityContext(
        subject_user_id=USER,
        tenant_id=USER,
        task_id="task-1",
        caller_kind="first_party",
        invocation_capabilities=("custom.temporary",),
    )


# -- the derived predicate ------------------------------------------------------------


def test_invocation_alone_is_not_exact_authority() -> None:
    """Permission to START a task is not permission to read holdings or act."""
    assert supplies_exact_authority(None) is False
    assert supplies_exact_authority(_invocation_only()) is False


def test_any_ref_or_capability_counts_as_exact_authority() -> None:
    """Derived from the object, so it opens automatically when refs start flowing."""
    base = _invocation_only()
    for field, value in (
        ("information_grant_refs", ("grant",)),
        ("encrypted_export_refs", ("export",)),
        ("action_capabilities", ("act",)),
    ):
        assert supplies_exact_authority(dataclasses.replace(base, **{field: value})) is True


# -- the pre-gate ---------------------------------------------------------------------


def test_an_authority_ingress_specialist_without_a_pod_registration_is_never_ready(
    monkeypatch,
) -> None:
    """Outside the owner-bound pod nothing can supply its refs, so admission says so."""
    import hushh_mcp.one_adk.specialist_availability as availability  # noqa: PLC0415

    monkeypatch.setattr(availability, "is_wired_specialist", lambda _agent_id: False)
    for agent_id in sorted(_AUTHORITY_INGRESS_ONLY):
        result = _availability(agent_id)
        assert result.state == "authority_required", (
            f"{agent_id} was reported {result.state!r} with no registered handler"
        )
        assert result.reason_code == "exact_a2a_authority_required"


def test_the_gate_is_scoped_to_the_specialists_that_demand_exact_authority() -> None:
    """Location and Nav do not call require_attenuated_authority(information=True).

    Widening this gate to them would break two working specialists to fix three
    broken ones.
    """
    import hushh_mcp.adk_bridge  # noqa: F401,PLC0415 - side-effect registration

    for agent_id in ("agent_location", "agent_nav"):
        assert agent_id not in _AUTHORITY_INGRESS_ONLY
        assert _availability(agent_id).state == "ready"
