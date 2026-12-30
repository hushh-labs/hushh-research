"""Shopping is unavailable on the Hub; only consent authority routes stay mounted there."""

from fastapi import FastAPI
from fastapi.testclient import TestClient

from api.routes.one import pod_shopping, shopping_comparison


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
    monkeypatch.setattr(pod_shopping, "private_pod_runtime", lambda: False)
    assert client.get("/api/one/pod/shopping/catalogs").status_code == 404
    monkeypatch.setattr(pod_shopping, "private_pod_runtime", lambda: True)
    monkeypatch.setenv("SHOPPING_COMPARISON_ENABLED", "0")
    assert client.get("/api/one/pod/shopping/catalogs").status_code == 404
