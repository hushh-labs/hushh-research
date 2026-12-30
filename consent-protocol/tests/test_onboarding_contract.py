from hushh_mcp.onboarding_contract import (
    SETUP_CAPABILITY_IDS,
    SETUP_CAPABILITY_ORDER,
    SETUP_DECLINABLE_PROMPT_IDS,
    SETUP_DECLINABLE_PROMPT_ORDER,
    SETUP_PREREQUISITE_ORDER,
    SETUP_STATE_IDS,
    SETUP_STATE_ORDER,
    normalize_one_chat_onboarding,
    normalize_setup_capability_declined_ids,
    normalize_setup_capability_id,
    normalize_setup_capability_ids,
)


def test_setup_capability_contract_has_exact_product_order() -> None:
    assert SETUP_CAPABILITY_ORDER == (
        "gmail",
        "calendar",
        "location",
        "email",
        "finance",
        "ria",
        "connected-systems",
    )
    assert SETUP_PREREQUISITE_ORDER == ("cloud", "connections")


def test_a_cloud_marker_survives_the_round_trip() -> None:
    """`cloud` must be admitted, and must sort ahead of AI access.

    This is the guard for the whole onboarding reorder, and it is worth more than it
    looks. `normalize_setup_capability_ids` filters against `SETUP_STATE_IDS` on the read
    AND the write path, so before `cloud` was admitted here every surface that wrote the
    marker would have had it dropped silently, with nothing raising and nothing logged --
    the step would simply never complete and no error would say why.

    Broken on purpose: remove "cloud" from SETUP_PREREQUISITE_ORDER and both asserts fail.
    """
    assert normalize_setup_capability_ids(["cloud"]) == ["cloud"]
    assert normalize_setup_capability_ids(["connections", "gmail", "cloud"]) == [
        "cloud",
        "connections",
        "gmail",
    ]
    # It is a root-setup prerequisite, never a product-agent capability, so it must stay
    # out of the generated action catalog.
    assert normalize_setup_capability_id("cloud") is None


def test_setup_capability_normalization_drops_retired_and_malformed_ids() -> None:
    assert normalize_setup_capability_ids(
        [
            "finance",
            " gmail ",
            "calendar",
            "marketplace",
            "connections",
            "pkm",
            "gmail",
            None,
        ]
    ) == ["connections", "gmail", "calendar", "finance"]
    assert normalize_setup_capability_id(" connected-systems ") == "connected-systems"
    assert normalize_setup_capability_id(" calendar ") == "calendar"
    assert normalize_setup_capability_id("consent") is None


def test_declined_capability_normalization_excludes_the_mandatory_prerequisite() -> None:
    # "connections" is mandatory and can never be declined, even if a caller
    # somehow supplies it -- unlike normalize_setup_capability_ids, which
    # legitimately carries it as the AI-access-choice marker.
    assert normalize_setup_capability_declined_ids(
        [
            "gmail",
            " calendar ",
            "connections",
            "marketplace",
            "gmail",
            None,
        ]
    ) == ["gmail", "calendar"]
    assert normalize_setup_capability_declined_ids([]) == []
    assert normalize_setup_capability_declined_ids(None) == []
    assert normalize_setup_capability_declined_ids("not-a-list") == []


def test_profile_discovery_is_declinable_without_entering_setup_catalog() -> None:
    """`profile-discovery` survives declined-id normalization only, never setup state."""
    assert SETUP_DECLINABLE_PROMPT_ORDER == ("profile-discovery",)
    assert SETUP_DECLINABLE_PROMPT_IDS == frozenset({"profile-discovery"})

    # Setup catalog and root-setup state sets stay completely unchanged.
    assert "profile-discovery" not in SETUP_CAPABILITY_ORDER
    assert "profile-discovery" not in SETUP_CAPABILITY_IDS
    assert "profile-discovery" not in SETUP_PREREQUISITE_ORDER
    assert "profile-discovery" not in SETUP_STATE_ORDER
    assert "profile-discovery" not in SETUP_STATE_IDS
    assert normalize_setup_capability_id("profile-discovery") is None
    assert normalize_setup_capability_ids(["profile-discovery", "cloud", "gmail"]) == [
        "cloud",
        "gmail",
    ]

    # Declined normalization admits "profile-discovery" alongside optional capabilities
    # while continuing to reject mandatory prerequisites and unknown IDs.
    assert normalize_setup_capability_declined_ids(
        [
            " profile-discovery ",
            "calendar",
            "cloud",
            "connections",
            "gmail",
            "profile-discovery",
            "unknown-prompt",
            None,
        ]
    ) == ["gmail", "calendar", "profile-discovery"]


def test_chat_onboarding_record_keeps_only_bounded_progress_never_answers() -> None:
    record = normalize_one_chat_onboarding(
        {
            "version": 1,
            "status": "in_progress",
            "answered": ["tone", "name", "name", "email", None],
            "skipped": ["focus", "name"],
            "completedOn": "2026-09-27",
            "tipDismissedOn": "not-a-date",
            # Negative control: answer values must never survive into the
            # plaintext row, whatever key a caller puts them under.
            "name": "Kushal",
            "tone": "casual",
            "answers": {"name": "Kushal"},
        }
    )
    assert record == {
        "version": 1,
        "status": "in_progress",
        "answered": ["name", "tone"],
        # Answered wins over skipped for the same question.
        "skipped": ["focus"],
        "completedOn": "2026-09-27",
        "tipDismissedOn": None,
    }
    assert "Kushal" not in repr(record)


def test_chat_onboarding_record_rejects_unknown_versions_and_statuses() -> None:
    assert normalize_one_chat_onboarding(None) is None
    assert normalize_one_chat_onboarding("{}") is None
    assert normalize_one_chat_onboarding({"version": 2, "status": "completed"}) is None
    assert normalize_one_chat_onboarding({"version": 1, "status": "done"}) is None
    assert normalize_one_chat_onboarding(
        {"version": 1, "status": "completed", "completedOn": "2026-02-31"}
    ) == {
        "version": 1,
        "status": "completed",
        "answered": [],
        "skipped": [],
        "completedOn": None,
        "tipDismissedOn": None,
    }
