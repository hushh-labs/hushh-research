"""The generic Drive path must never bypass selected-file connector policy."""

from fastapi.testclient import TestClient

from server import app


def test_legacy_one_drive_routes_are_not_mounted_or_documented():
    legacy_paths = [
        "/api/one/drive/connect/start",
        "/api/one/drive/connect/complete",
        "/api/one/drive/connect/native/start",
        "/api/one/drive/connect/native/complete",
        "/api/one/drive/status/synthetic-owner",
        "/api/one/drive/disconnect",
    ]
    documented = set(app.openapi()["paths"])
    # b1596a82c0 added one owner-confirmed write route under this prefix; it
    # is not a connection path and carries no OAuth or connection authority.
    one_drive_paths = {path for path in documented if path.startswith("/api/one/drive")}
    assert one_drive_paths <= {"/api/one/drive/reviewed-actions/execute"}
    legacy_prefixes = tuple(
        f"/api/one/drive/{segment}" for segment in ("connect", "status", "disconnect")
    )
    assert not any(path.startswith(legacy_prefixes) for path in documented)
    assert "/api/one/calendar/connect/start" in documented
    assert any(path.startswith("/api/connectors") for path in documented)

    client = TestClient(app)
    for path in legacy_paths:
        response = (
            client.get(path)
            if "/status/" in path
            else client.post(path, json={"user_id": "synthetic-owner"})
        )
        assert response.status_code == 404
