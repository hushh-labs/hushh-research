from __future__ import annotations

import json
import os
from unittest.mock import patch

import pytest

from hushh_mcp import runtime_settings
from hushh_mcp.services.connector_feature_admission import (
    FEATURES,
    connector_feature_enabled,
    connector_features,
)


@pytest.fixture(autouse=True)
def closed_by_default(monkeypatch):
    for name in (
        *FEATURES.values(),
        "CONNECTOR_INTERNAL_OWNER_COHORT",
        "CONNECTOR_UAT_ALL_USERS",
        "CONNECTOR_PRODUCTION_OWNER_COHORT",
        "CONNECTOR_PRODUCTION_ALL_USERS",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ENVIRONMENT", "test")


def test_connection_and_read_only_chat_available_without_rollout_flags():
    features = connector_features("owner")
    assert all(
        features[name]
        for name in (
            "google_drive_connection",
            "google_drive_picker",
            "google_drive_chat_reads",
            "gmail_chat_reads",
            "curated_mcp_connectors",
        )
    )
    assert not features["google_drive_live"]
    assert not features["drive_document_indexing"]
    assert not features["drive_four_group_index"]
    assert not features["drive_period_packets"]
    assert not features["drive_document_sharing"]
    assert not connector_feature_enabled("google_drive_chat_writes", "owner")
    assert not connector_feature_enabled("google_drive_downloads", "owner")


@pytest.mark.parametrize("environment", ["uat", "test", "dev", "development", ""])
def test_curated_connectors_are_available_to_every_owner_outside_production(
    monkeypatch, environment
):
    """No flag and no owner cohort: what is offered is decided by the provider's
    registry row and secrets, not by who the person is."""
    monkeypatch.setenv("ENVIRONMENT", environment)
    assert connector_feature_enabled("curated_mcp_connectors", "any-firebase-uid")
    assert connector_feature_enabled("curated_mcp_connectors", "another-firebase-uid")
    assert connector_features("any-firebase-uid")["curated_mcp_connectors"] is True


def test_production_curated_connectors_require_explicit_rollout(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("CONNECTOR_UAT_ALL_USERS", "true")
    assert not connector_feature_enabled("curated_mcp_connectors", "owner")
    monkeypatch.setenv("CURATED_MCP_CONNECTORS", "true")
    assert connector_feature_enabled("curated_mcp_connectors", "owner")
    assert connector_feature_enabled("curated_mcp_connectors", "another-owner")
    assert not connector_feature_enabled("curated_mcp_connectors", " padded ")


def test_production_runtime_config_hydrates_curated_rollout():
    config = {
        "BACKEND_RUNTIME_CONFIG_JSON": json.dumps(
            {"environment": "production", "curated_mcp_connectors": True}
        )
    }
    with patch.dict(os.environ, config, clear=True):
        runtime_settings.hydrate_runtime_environment()
        assert connector_feature_enabled("curated_mcp_connectors", "owner")


@pytest.mark.parametrize("user_id", ["", "   ", " padded "])
def test_curated_connectors_still_need_a_real_owner(user_id):
    assert not connector_feature_enabled("curated_mcp_connectors", user_id)


@pytest.mark.parametrize(
    "cohort", ["", "all", "*", "owner,", ",owner", "owner,all", "owner,malformed owner"]
)
def test_malformed_cohort_cannot_block_connection_or_enable_sharing(monkeypatch, cohort):
    monkeypatch.setenv("GOOGLE_DRIVE_CONNECTION", "true")
    monkeypatch.setenv("CONNECTOR_INTERNAL_OWNER_COHORT", cohort)
    assert connector_feature_enabled("google_drive_connection", "owner")
    assert not connector_feature_enabled("drive_document_sharing", "owner")


def test_owner_membership_and_flags_are_independent(monkeypatch):
    monkeypatch.setenv("GOOGLE_DRIVE_CONNECTION", "true")
    monkeypatch.setenv("CONNECTOR_INTERNAL_OWNER_COHORT", "owner,second-owner")
    assert connector_feature_enabled("google_drive_connection", "owner")
    assert connector_feature_enabled("google_drive_connection", "other-owner")
    assert connector_feature_enabled("gmail_chat_reads", "owner")
    monkeypatch.setenv("ENVIRONMENT", "production")
    assert connector_feature_enabled("google_drive_connection", "owner")
    assert not connector_feature_enabled("google_drive_connection", "")


def test_period_packets_require_their_own_uat_flag_and_owner_admission(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("CONNECTOR_UAT_ALL_USERS", "true")
    assert not connector_features("owner")["drive_period_packets"]
    monkeypatch.setenv("DRIVE_PERIOD_PACKETS_ENABLED", "true")
    assert connector_features("owner")["drive_period_packets"]
    assert not connector_features("")["drive_period_packets"]
    monkeypatch.setenv("DRIVE_PERIOD_PACKETS_ENABLED", "false")
    assert not connector_features("owner")["drive_period_packets"]
    monkeypatch.setenv("DRIVE_PERIOD_PACKETS_ENABLED", "true")
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("CONNECTOR_PRODUCTION_ALL_USERS", "true")
    assert not connector_features("owner")["drive_period_packets"]


def test_legacy_all_users_mode_does_not_control_owner_initiated_connection(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("CONNECTOR_UAT_ALL_USERS", "true")
    monkeypatch.setenv("GOOGLE_DRIVE_CONNECTION", "true")
    assert connector_feature_enabled("google_drive_connection", "first-firebase-uid")
    assert connector_feature_enabled("google_drive_connection", "another-firebase-uid")
    assert not connector_feature_enabled("google_drive_connection", "")
    assert not connector_feature_enabled("google_drive_connection", "   ")
    assert not connector_feature_enabled("drive_document_sharing", "first-firebase-uid")
    monkeypatch.setenv("ENVIRONMENT", "production")
    assert connector_feature_enabled("google_drive_connection", "first-firebase-uid")
    monkeypatch.setenv("ENVIRONMENT", "test")
    assert connector_feature_enabled("google_drive_connection", "first-firebase-uid")


def test_conflicting_legacy_modes_do_not_block_connection(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "uat")
    monkeypatch.setenv("CONNECTOR_UAT_ALL_USERS", "true")
    monkeypatch.setenv("CONNECTOR_INTERNAL_OWNER_COHORT", "first-firebase-uid")
    monkeypatch.setenv("GOOGLE_DRIVE_CONNECTION", "true")
    assert connector_feature_enabled("google_drive_connection", "first-firebase-uid")


def test_structured_hosted_runtime_hydrates_flags_without_exposing_cohort():
    config = {
        "BACKEND_RUNTIME_CONFIG_JSON": json.dumps(
            {
                "environment": "test",
                "google_drive_connection": True,
                "gmail_chat_reads": True,
                "connector_internal_owner_cohort": ["owner"],
            }
        )
    }
    with patch.dict(os.environ, config, clear=True):
        runtime_settings.hydrate_runtime_environment()
        features = connector_features("owner")
        assert features["google_drive_connection"] and features["gmail_chat_reads"]
        assert "owner" not in str(features)


def test_structured_hosted_runtime_hydrates_explicit_uat_all_users_mode():
    config = {
        "BACKEND_RUNTIME_CONFIG_JSON": json.dumps(
            {
                "environment": "uat",
                "google_drive_connection": True,
                "connector_uat_all_users": True,
            }
        )
    }
    with patch.dict(os.environ, config, clear=True):
        runtime_settings.hydrate_runtime_environment()
        assert connector_feature_enabled("google_drive_connection", "new-firebase-uid")


@pytest.mark.parametrize(
    "feature",
    [
        "connections_panel_v2",
        "google_drive_live",
        "drive_document_indexing",
        "drive_four_group_index",
        "drive_document_sharing",
    ],
)
def test_production_drive_effects_require_separate_rollout_and_feature_flag(monkeypatch, feature):
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv(FEATURES[feature], "true")
    monkeypatch.setenv("CONNECTOR_UAT_ALL_USERS", "true")
    monkeypatch.setenv("CONNECTOR_INTERNAL_OWNER_COHORT", "owner")
    assert not connector_feature_enabled(feature, "owner")

    monkeypatch.setenv("CONNECTOR_PRODUCTION_OWNER_COHORT", "owner,second-owner")
    assert connector_feature_enabled(feature, "owner")
    assert not connector_feature_enabled(feature, "another-owner")

    monkeypatch.delenv(FEATURES[feature])
    assert not connector_feature_enabled(feature, "owner")


def test_production_all_users_is_explicit_and_conflicting_modes_fail_closed(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "true")
    monkeypatch.setenv("CONNECTOR_PRODUCTION_ALL_USERS", "true")
    assert connector_feature_enabled("drive_document_sharing", "new-firebase-uid")
    assert not connector_feature_enabled("drive_document_sharing", "")
    assert not connector_feature_enabled("drive_document_sharing", " padded ")
    monkeypatch.setenv("CONNECTOR_PRODUCTION_OWNER_COHORT", "owner")
    assert not connector_feature_enabled("drive_document_sharing", "owner")
    assert not connector_feature_enabled("drive_document_sharing", "new-firebase-uid")


@pytest.mark.parametrize(
    "cohort", ["*", "all", "owner,", ",owner", "owner,owner", "owner,other owner"]
)
def test_malformed_production_cohort_fails_closed(monkeypatch, cohort):
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "true")
    monkeypatch.setenv("CONNECTOR_PRODUCTION_OWNER_COHORT", cohort)
    assert not connector_feature_enabled("drive_document_sharing", "owner")


def test_production_rollout_does_not_open_unreviewed_features_or_uat(monkeypatch):
    monkeypatch.setenv("CONNECTOR_PRODUCTION_ALL_USERS", "true")
    monkeypatch.setenv("GMAIL_CHAT_READS", "true")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "true")
    monkeypatch.setenv("ENVIRONMENT", "production")
    assert not connector_feature_enabled("unknown_feature", "owner")
    monkeypatch.setenv("ENVIRONMENT", "uat")
    assert not connector_feature_enabled("drive_document_sharing", "owner")


def test_structured_runtime_hydrates_production_owner_admission():
    config = {
        "BACKEND_RUNTIME_CONFIG_JSON": json.dumps(
            {
                "environment": "production",
                "drive_document_sharing": True,
                "connector_production_owner_cohort": ["owner"],
                "connector_production_all_users": False,
            }
        )
    }
    with patch.dict(os.environ, config, clear=True):
        runtime_settings.hydrate_runtime_environment()
        assert connector_feature_enabled("drive_document_sharing", "owner")
        assert not connector_feature_enabled("drive_document_sharing", "another-owner")


def test_dev_cloud_run_environment_admits_internal_cohort_and_protected_delivery(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "dev")
    monkeypatch.setenv("CONNECTOR_INTERNAL_OWNER_COHORT", "dev-owner")
    monkeypatch.setenv("DRIVE_DOCUMENT_SHARING", "true")
    monkeypatch.setenv("PROTECTED_DOCUMENT_DELIVERY_ENABLED", "true")

    assert connector_feature_enabled("drive_document_sharing", "dev-owner")
    assert not connector_feature_enabled("drive_document_sharing", "other-owner")
    assert connector_feature_enabled("protected_document_delivery", "dev-owner")
