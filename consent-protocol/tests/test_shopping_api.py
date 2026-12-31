"""Shopping is unavailable on the Hub; only consent authority routes stay mounted there."""

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes.one import pod_shopping, shopping_comparison
from hushh_mcp.services.shopping import availability


def test_pod_endpoints_do_not_mount_on_hub():
    hub = FastAPI()
    hub.include_router(shopping_comparison.router)
    client = TestClient(hub)
    assert client.post("/api/one/shopping/search", json={"product": "kettle"}).status_code == 404
    assert (
        client.post("/api/one/pod/shopping/search", json={"product": "kettle"}).status_code == 404
    )


def test_shared_process_and_disabled_placement_cannot_answer_pod_request(monkeypatch):
    pod = FastAPI()
    pod.include_router(pod_shopping.router)
    client = TestClient(pod)
    monkeypatch.setattr(availability, "personal_sandbox_workspace_runtime", lambda: False)
    assert client.get("/api/one/pod/shopping/catalogs").status_code == 404
    monkeypatch.setattr(availability, "personal_sandbox_workspace_runtime", lambda: True)
    monkeypatch.setenv("SHOPPING_COMPARISON_ENABLED", "0")
    assert client.get("/api/one/pod/shopping/catalogs").status_code == 404


def test_busy_history_pages_have_typed_retry_response():
    from hushh_mcp.consent.subscriptions import SubscriptionError

    class BusyHistory:
        async def shopping_report_page(self, *_args):
            raise SubscriptionError(
                "SHOPPING_HISTORY_BUSY", "Shopping activity is busy. Try again.", status_code=503
            )

        shopping_flow_page = shopping_report_page

    hub = FastAPI()
    hub.include_router(shopping_comparison.router)
    hub.dependency_overrides[shopping_comparison.require_vault_owner_token] = lambda: {
        "user_id": "owner"
    }
    hub.dependency_overrides[shopping_comparison.subscription_service] = BusyHistory
    client = TestClient(hub)
    base = "/api/one/shopping/subscriptions"
    for suffix in ("", "/e6163b65-feec-4533-afda-dc2f5f90d9db/flows"):
        response = client.get(base + suffix)
        assert (
            response.status_code == 503
            and response.json()["detail"]["code"] == "SHOPPING_HISTORY_BUSY"
        )
        assert response.headers["Retry-After"] == "2"
        assert response.headers["Cache-Control"] == "private, no-store"
