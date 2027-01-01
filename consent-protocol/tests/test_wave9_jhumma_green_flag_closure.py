"""Wave 9 regression tests for Jhumma Report 12 / Report 3 & 5 green-flag closure."""

from __future__ import annotations

from types import SimpleNamespace

from hushh_mcp.one_adk.external_read_boundary import STATE_EXECUTION_SURFACE
from hushh_mcp.one_adk.location_chat_proposal import (
    STATE_LOCATION_CHAT_CONVERSATION,
    LocationChatIntent,
    propose_location_action,
)


def _conv_ctx() -> SimpleNamespace:
    """The owner's own typed message, before One has read anything else."""
    return SimpleNamespace(
        invocation_id="turn-1",
        state={STATE_LOCATION_CHAT_CONVERSATION: True, STATE_EXECUTION_SURFACE: "typed_chat"},
    )


def test_invite_to_one_proposal_accepts_multiple_named_invitees() -> None:
    res = propose_location_action(
        action="invite_to_one",
        people=["Zara Khan", "Vyomesh"],
        tool_context=_conv_ctx(),
        complete_turn=True,
    )
    assert res["status"] == "proposal_ready"
    assert res["action"] == "invite_to_one"
    assert res["people"] == ["Zara Khan", "Vyomesh"]
    assert res.get("autoExecute") is None


def test_reversible_metadata_actions_mark_auto_execute_in_conversational_chat() -> None:
    ctx = _conv_ctx()
    stop_res = propose_location_action(
        action="stop",
        people=["Neelesh"],
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert stop_res["status"] == "proposal_ready"
    assert stop_res.get("autoExecute") is True

    stop_all_res = propose_location_action(
        action="stop",
        stop_all=True,
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert stop_all_res["status"] == "proposal_ready"
    assert stop_all_res.get("autoExecute") is True

    checkout_res = propose_location_action(
        action="checkout_nearby",
        tool_context=ctx,
    )
    assert checkout_res["status"] == "proposal_ready"
    assert checkout_res.get("autoExecute") is True

    revoke_links_res = propose_location_action(
        action="manage_links",
        stop_all=True,
        tool_context=ctx,
    )
    assert revoke_links_res["status"] == "proposal_ready"
    assert revoke_links_res.get("autoExecute") is True

    for op in ("create", "rename", "add", "remove"):
        kwargs: dict[str, object] = {
            "action": "manage_circles",
            "circle_member_op": op,
            "circles": ["QA Party"],
            "tool_context": ctx,
        }
        if op == "rename":
            kwargs["new_circle_name"] = "QA Party 2"
        if op in {"create", "add", "remove"}:
            kwargs["people"] = ["Neelesh"]
        res = propose_location_action(**kwargs)  # type: ignore[arg-type]
        assert res["status"] == "proposal_ready"
        # Putting someone in a circle shows them more, so only a tap does it.
        assert res.get("autoExecute") is (True if op in {"rename", "remove"} else None)

    empty = propose_location_action(
        action="manage_circles", circle_member_op="create", circles=["QA"], tool_context=ctx
    )
    assert empty.get("autoExecute") is True


def test_high_trust_actions_never_auto_execute() -> None:
    ctx = _conv_ctx()
    share_res = propose_location_action(
        action="share_live",
        people=["Neelesh"],
        duration_hours=1.0,
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert share_res["status"] == "proposal_ready"
    assert share_res.get("autoExecute") is None

    pub_res = propose_location_action(
        action="share_public",
        duration_hours=1.0,
        explicit_public_link_requested=True,
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert pub_res["status"] == "proposal_ready"
    assert pub_res.get("autoExecute") is None

    del_circle_res = propose_location_action(
        action="manage_circles",
        circle_member_op="delete",
        circles=["QA Party"],
        tool_context=ctx,
    )
    assert del_circle_res["status"] == "proposal_ready"
    assert del_circle_res.get("autoExecute") is None

    check_in_res = propose_location_action(
        action="nearby_check_in",
        check_in_place="Office",
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert check_in_res["status"] == "proposal_ready"
    assert check_in_res.get("autoExecute") is None

    targeted_check_in_res = propose_location_action(
        action="check_in",
        circles=["Trusted"],
        check_in_place="Office",
        terms_check="as_requested",
        tool_context=ctx,
    )
    assert targeted_check_in_res["status"] == "invalid_proposal"
    assert "share_live" in str(targeted_check_in_res.get("message", ""))


def test_invite_to_one_intent_validates_strictly() -> None:
    intent = LocationChatIntent.model_validate({"action": "invite_to_one", "people": ["Zara Khan"]})
    assert intent.action == "invite_to_one"
    assert intent.people == ["Zara Khan"]
