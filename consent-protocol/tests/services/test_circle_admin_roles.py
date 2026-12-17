"""Unit tests for Circle Make admin / Remove admin role management."""

from types import SimpleNamespace

import pytest

from hushh_mcp.services.one_location_circle_service import (
    OneLocationCircleError,
    OneLocationCircleService,
)

CIRCLE_ID = "11111111-1111-4111-8111-111111111111"


class _FakeDb:
    def __init__(self, responses):
        self._responses = list(responses)
        self.calls = []

    def execute_raw(self, sql, params=None):
        self.calls.append((sql, dict(params or {})))
        data = self._responses.pop(0) if self._responses else []
        return SimpleNamespace(data=data)


def test_member_payload_projects_admin_role_from_metadata():
    admin_row = {
        "user_id": "u2",
        "display_name": "Priya",
        "role": "member",
        "membership_metadata": {"circle_admin": True},
        "relationship": "connected",
        "phone_verified": True,
    }
    member_row = {
        "user_id": "u3",
        "display_name": "Sam",
        "role": "member",
        "membership_metadata": {},
        "relationship": "connected",
        "phone_verified": True,
    }
    owner_row = {
        "user_id": "u1",
        "display_name": "Owner",
        "role": "owner",
        "membership_metadata": {},
        "relationship": "self",
        "phone_verified": True,
    }

    assert OneLocationCircleService._member_payload(admin_row)["role"] == "admin"
    assert OneLocationCircleService._member_payload(member_row)["role"] == "member"
    assert OneLocationCircleService._member_payload(owner_row)["role"] == "owner"


def test_set_member_role_promotes_and_demotes_for_owner():
    db = _FakeDb(
        [
            [{"id": CIRCLE_ID, "owner_user_id": "owner-1"}],
            [{"user_id": "member-2", "role": "member", "metadata": {"circle_admin": True}}],
            [{"id": CIRCLE_ID, "owner_user_id": "owner-1"}],
            [{"user_id": "member-2", "role": "member", "metadata": {}}],
        ]
    )
    service = OneLocationCircleService(db=db)

    promoted = service.set_member_role(
        owner_user_id="owner-1",
        circle_id=CIRCLE_ID,
        member_user_id="member-2",
        role="admin",
    )
    assert promoted == {"circleId": CIRCLE_ID, "memberUserId": "member-2", "role": "admin"}
    assert db.calls[1][1]["is_admin"] is True

    demoted = service.set_member_role(
        owner_user_id="owner-1",
        circle_id=CIRCLE_ID,
        member_user_id="member-2",
        role="member",
    )
    assert demoted == {"circleId": CIRCLE_ID, "memberUserId": "member-2", "role": "member"}
    assert db.calls[3][1]["is_admin"] is False


def test_set_member_role_enforces_owner_only_and_validation():
    db_non_owner = _FakeDb([[{"id": CIRCLE_ID, "owner_user_id": "owner-1"}]])
    service = OneLocationCircleService(db=db_non_owner)
    with pytest.raises(OneLocationCircleError) as exc_info:
        service.set_member_role(
            owner_user_id="other-user",
            circle_id=CIRCLE_ID,
            member_user_id="member-2",
            role="admin",
        )
    assert exc_info.value.status_code == 403

    db_self = _FakeDb([[{"id": CIRCLE_ID, "owner_user_id": "owner-1"}]])
    service_self = OneLocationCircleService(db=db_self)
    with pytest.raises(OneLocationCircleError) as self_exc:
        service_self.set_member_role(
            owner_user_id="owner-1",
            circle_id=CIRCLE_ID,
            member_user_id="owner-1",
            role="admin",
        )
    assert self_exc.value.status_code == 422

    with pytest.raises(OneLocationCircleError) as invalid_exc:
        service_self.set_member_role(
            owner_user_id="owner-1",
            circle_id=CIRCLE_ID,
            member_user_id="member-2",
            role="owner",
        )
    assert invalid_exc.value.status_code == 422

    db_missing = _FakeDb([[{"id": CIRCLE_ID, "owner_user_id": "owner-1"}], []])
    service_missing = OneLocationCircleService(db=db_missing)
    with pytest.raises(OneLocationCircleError) as missing_exc:
        service_missing.set_member_role(
            owner_user_id="owner-1",
            circle_id=CIRCLE_ID,
            member_user_id="ghost",
            role="admin",
        )
    assert missing_exc.value.status_code == 404
