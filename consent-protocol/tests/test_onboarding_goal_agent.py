import pytest
from pydantic_core import PydanticUndefined

from hushh_mcp.agents.onboarding.agent import (
    OnboardingAssessmentV1,
    OnboardingJourneyContext,
    resolve_onboarding_goal,
)
from hushh_mcp.services.action_gateway import AVAILABLE_ACTION_IDS_CAP


@pytest.fixture
def local_crm_enabled(monkeypatch):
    """Full-catalog cases run where the paused CRM product is admitted (03405e7524).

    Hosted runtimes withhold connected-systems; see
    test_hosted_setup_progress_and_actions_do_not_disclose_crm.
    """
    monkeypatch.setenv("ENVIRONMENT", "development")
    monkeypatch.setenv("HUSHH_LOCAL_CRM_ENABLED", "true")


def test_available_action_ids_bound_matches_the_frontend_publisher():
    """This field's max_length is one half of a cross-language invariant
    that has no automated sync: hushh-webapp/lib/voice/screen-context-builder.ts's
    AVAILABLE_ACTION_IDS_CAP must equal this exact number, and its
    ACTION_ID_SCREEN_SEGMENT_CAP must never exceed it either -- the
    frontend's own combine-then-cap loop only re-checks the cap while
    appending the GLOBAL_NAV_ACTION_IDS segment, so a screen-segment cap
    raised above this bound would let a context array through with MORE
    than this many ids, which resolve_onboarding_goal then rejects
    wholesale (a raised ValueError caught in agent_tree.py, surfaced to
    the person as "the app has not supplied a usable onboarding state
    yet."). If this number changes, AVAILABLE_ACTION_IDS_CAP must change
    with it, in the same commit.
    """
    field = OnboardingJourneyContext.model_fields["available_action_ids"]
    max_length = next(
        (
            constraint.max_length
            for constraint in field.metadata
            if hasattr(constraint, "max_length")
        ),
        PydanticUndefined,
    )
    assert max_length == AVAILABLE_ACTION_IDS_CAP


def test_login_only_permits_explicit_provider_actions_and_requests_choice() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="anonymous_auth",
            available_action_ids=[
                "auth.sign_in_google",
                "auth.sign_in_apple",
                "unrelated.action",
            ],
        )
    )

    assert goal.next_route == "/login"
    assert goal.expected_settlement == "auth_session"
    assert goal.permitted_action_ids == [
        "auth.sign_in_google",
        "auth.sign_in_apple",
    ]
    assert goal.missing_input == "provider"
    assert goal.resolves_root is False


def test_explicit_apple_request_selects_the_apple_action() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="anonymous_auth",
            assessment=OnboardingAssessmentV1(
                intent="execute_visible_action",
                provider="apple",
                candidate_action_id="auth.sign_in_apple",
            ),
            available_action_ids=["auth.sign_in_google", "auth.sign_in_apple"],
        )
    )

    assert goal.selected_action_id == "auth.sign_in_apple"
    assert goal.missing_input is None


def test_explicit_microsoft_request_selects_the_microsoft_action_only_when_offered() -> None:
    def resolve(available: list[str]):
        return resolve_onboarding_goal(
            OnboardingJourneyContext(
                phase="anonymous_auth",
                assessment=OnboardingAssessmentV1(
                    intent="execute_visible_action", provider="microsoft"
                ),
                available_action_ids=available,
            )
        )

    phone = ["auth.sign_in_google", "auth.sign_in_apple"]
    assert resolve([*phone, "auth.sign_in_microsoft"]).selected_action_id == (
        "auth.sign_in_microsoft"
    )
    # The phone app has no Microsoft sign-in, so its screen never offers one.
    assert resolve(phone).selected_action_id is None


def test_root_claim_is_selected_before_provider_choice() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="anonymous_auth",
            screen="one_intro",
            assessment=OnboardingAssessmentV1(
                intent="execute_visible_action",
                candidate_action_id="onboarding.claim_one",
            ),
            available_action_ids=["onboarding.claim_one"],
        )
    )

    assert goal.selected_action_id == "onboarding.claim_one"
    assert goal.expected_settlement == "route"
    assert goal.missing_input is None


def test_root_claim_with_google_carries_only_the_authored_destination_choice() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="anonymous_auth",
            screen="one_intro",
            assessment=OnboardingAssessmentV1(
                intent="execute_visible_action",
                candidate_action_id="onboarding.claim_one",
                provider="google",
            ),
            available_action_ids=["onboarding.claim_one"],
        )
    )

    assert goal.selected_action_id == "onboarding.claim_one"
    assert goal.deferred_action_id == "auth.sign_in_google"
    assert goal.expected_settlement == "route"
    assert goal.assessment_status == "admitted"


def test_unavailable_explicit_provider_keeps_safe_provider_recovery() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="anonymous_auth",
            assessment=OnboardingAssessmentV1(
                intent="execute_visible_action",
                provider="apple",
                candidate_action_id="auth.sign_in_apple",
            ),
            available_action_ids=["auth.sign_in_google"],
        )
    )

    assert goal.selected_action_id is None
    assert goal.missing_input == "provider"


def test_finance_capability_returns_to_hub_without_resolving_root() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="capability_setup",
            authenticated=True,
            active_capability="finance",
            available_action_ids=["kai.setup.launch_dashboard"],
        )
    )

    assert goal.phase == "capability_setup"
    assert goal.next_route == "/one/setup"
    assert goal.return_to_hub is True
    assert goal.resolves_root is False
    assert goal.permitted_action_ids == ["kai.setup.launch_dashboard"]


def test_gmail_finish_requires_the_visible_verified_finish_action() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="capability_setup",
            authenticated=True,
            active_capability="gmail",
            available_action_ids=["setup.finish_gmail"],
            assessment=OnboardingAssessmentV1(
                intent="execute_visible_action",
                candidate_action_id="setup.finish_gmail",
            ),
        )
    )

    assert goal.selected_action_id == "setup.finish_gmail"
    assert goal.return_to_hub is True
    assert goal.resolves_root is False


def test_capability_skip_is_admitted_only_when_the_visible_skip_action_is_published() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="capability_setup",
            authenticated=True,
            active_capability="gmail",
            available_action_ids=["setup.skip_gmail"],
            assessment=OnboardingAssessmentV1(
                intent="execute_visible_action",
                candidate_action_id="setup.skip_gmail",
            ),
        )
    )

    assert goal.selected_action_id == "setup.skip_gmail"
    assert goal.return_to_hub is True
    assert goal.resolves_root is False


@pytest.mark.usefixtures("local_crm_enabled")
def test_static_capability_terminal_actions_are_admitted_only_when_visible() -> None:
    terminal_actions = [
        "setup.finish_location",
        "setup.skip_email",
        "setup.finish_finance",
        "setup.skip_ria",
        "setup.finish_connected_systems",
    ]
    for capability_id, action_id in zip(
        ["location", "email", "finance", "ria", "connected-systems"],
        terminal_actions,
        strict=True,
    ):
        goal = resolve_onboarding_goal(
            OnboardingJourneyContext(
                phase="capability_setup",
                authenticated=True,
                active_capability=capability_id,
                available_action_ids=[action_id],
                assessment=OnboardingAssessmentV1(
                    intent="execute_visible_action",
                    candidate_action_id=action_id,
                ),
            )
        )
        assert goal.selected_action_id == action_id
        assert goal.return_to_hub is True
        assert goal.resolves_root is False


def test_static_terminal_action_for_a_different_active_capability_is_rejected() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="capability_setup",
            authenticated=True,
            active_capability="gmail",
            available_action_ids=["setup.finish_location"],
            assessment=OnboardingAssessmentV1(
                intent="execute_visible_action",
                candidate_action_id="setup.finish_location",
            ),
        )
    )

    assert goal.selected_action_id is None
    assert goal.assessment_status == "rejected"
    assert goal.reason_code == "action_not_available_on_screen"


def test_root_resolution_overrides_stale_capability_context() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="capability_setup",
            authenticated=True,
            active_capability="finance",
            root_resolved=True,
            available_action_ids=["kai.setup.launch_dashboard"],
        )
    )

    assert goal.phase == "root_completion"
    assert goal.next_route == "/one"
    assert goal.resolves_root is False
    assert goal.permitted_action_ids == []


def test_external_connector_failure_recovers_at_the_setup_hub() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="external_connector",
            authenticated=True,
            callback_state="failed",
        )
    )

    assert goal.next_route == "/one/setup"
    assert goal.return_to_hub is True
    assert goal.recovery == "retry"


def test_stale_capability_does_not_override_the_setup_hub_phase() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="setup_hub",
            authenticated=True,
            active_capability="finance",
            available_action_ids=["setup.open_finance"],
        )
    )

    assert goal.phase == "setup_hub"
    assert goal.permitted_action_ids == ["setup.open_finance"]


@pytest.mark.usefixtures("local_crm_enabled")
def test_setup_hub_admits_every_catalog_action() -> None:
    actions = [
        "setup.open_gmail",
        "setup.open_location",
        "setup.open_email",
        "setup.open_finance",
        "setup.open_ria",
        "setup.open_connected_systems",
    ]
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="setup_hub",
            authenticated=True,
            available_action_ids=actions,
        )
    )

    assert goal.permitted_action_ids == actions


def test_intelligence_assessment_admits_only_current_visible_action() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="setup_hub",
            authenticated=True,
            available_action_ids=["setup.open_ria"],
            assessment=OnboardingAssessmentV1(
                intent="execute_visible_action",
                candidate_action_id="setup.open_ria",
                confidence=0.97,
            ),
        )
    )

    assert goal.selected_action_id == "setup.open_ria"
    assert goal.assessment_status == "admitted"


def test_wrong_screen_intelligence_assessment_fails_closed() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="setup_hub",
            authenticated=True,
            available_action_ids=["setup.open_ria"],
            assessment=OnboardingAssessmentV1(
                intent="execute_visible_action",
                candidate_action_id="auth.sign_in_apple",
            ),
        )
    )

    assert goal.selected_action_id is None
    assert goal.assessment_status == "rejected"
    assert goal.reason_code == "action_not_available_on_screen"


@pytest.mark.usefixtures("local_crm_enabled")
def test_setup_progress_is_partitioned_in_authored_order() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="setup_hub",
            authenticated=True,
            setup_capability_ids=["finance", "gmail", "marketplace"],
            available_action_ids=["setup.open_location"],
        )
    )

    assert goal.setup_completed_ids == ["gmail", "finance"]
    assert goal.setup_remaining_ids == [
        "calendar",
        "location",
        "email",
        "ria",
        "connected-systems",
    ]


def test_hosted_setup_progress_and_actions_do_not_disclose_crm(monkeypatch) -> None:
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("HUSHH_LOCAL_CRM_ENABLED", "true")

    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="setup_hub",
            authenticated=True,
            setup_capability_ids=[],
            available_action_ids=["setup.open_connected_systems"],
            assessment=OnboardingAssessmentV1(
                intent="execute_visible_action",
                candidate_action_id="setup.open_connected_systems",
            ),
        )
    )

    assert "connected-systems" not in goal.setup_remaining_ids
    assert goal.selected_action_id is None


def test_conversational_assessment_does_not_force_onboarding() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="anonymous_auth",
            screen="one_intro",
            available_action_ids=["onboarding.claim_one"],
            assessment=OnboardingAssessmentV1(intent="answer_conversationally"),
        )
    )

    assert goal.selected_action_id is None
    assert goal.assessment_status == "not_applicable"


def test_ambiguous_assessment_retains_goal_and_requests_input() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="anonymous_auth",
            available_action_ids=["auth.sign_in_google", "auth.sign_in_apple"],
            assessment=OnboardingAssessmentV1(
                intent="ask_clarifying_question",
                ambiguous=True,
                missing_input="provider",
            ),
        )
    )

    assert goal.selected_action_id is None
    assert goal.assessment_status == "needs_input"
    assert goal.missing_input == "provider"


def test_provider_and_candidate_mismatch_is_rejected() -> None:
    goal = resolve_onboarding_goal(
        OnboardingJourneyContext(
            phase="anonymous_auth",
            available_action_ids=["auth.sign_in_google", "auth.sign_in_apple"],
            assessment=OnboardingAssessmentV1(
                intent="execute_visible_action",
                provider="apple",
                candidate_action_id="auth.sign_in_google",
            ),
        )
    )

    assert goal.selected_action_id is None
    assert goal.assessment_status == "rejected"
    assert goal.reason_code == "provider_action_mismatch"


def test_location_intro_terminal_requires_visible_action_and_matching_capability() -> None:
    for active_capability, visible in [("location", True), ("gmail", True), ("location", False)]:
        goal = resolve_onboarding_goal(
            OnboardingJourneyContext(
                phase="capability_setup",
                authenticated=True,
                active_capability=active_capability,
                available_action_ids=["setup.finish_location_intro"] if visible else [],
                assessment=OnboardingAssessmentV1(
                    intent="execute_visible_action",
                    candidate_action_id="setup.finish_location_intro",
                ),
            )
        )
        if active_capability == "location" and visible:
            assert goal.selected_action_id == "setup.finish_location_intro"
            assert goal.return_to_hub is True
            assert goal.resolves_root is False
        else:
            assert goal.selected_action_id is None
            assert goal.assessment_status == "rejected"
