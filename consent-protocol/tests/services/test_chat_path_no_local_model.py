"""Cloud chat paths never import a local embedding model.

Founder decision (2026-12-18): local models run only for Puppy One on the
device. Cloud agents rank with hosted embeddings. Before this, the first app
action search (or a mail search after it) loaded multilingual-e5 through
Torch and sentence-transformers in the serving process, about 1 GB that was
never released.

The probe runs in a fresh interpreter so no other test's imports can hide or
fake the result. It imports the chat entrypoints, then runs one app action
search through the real hosted client and a real vector file. Only the
provider call itself is replaced, so nothing leaves the machine.
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parents[2]

PROBE = r"""
import hashlib, math, sys, tempfile
from pathlib import Path
from types import SimpleNamespace

from hushh_mcp.one_adk import action_retrieval as ar
from hushh_mcp.one_adk import action_tools  # noqa: F401  list_app_actions
import hushh_mcp.agents.email.chat_tools  # noqa: F401  mail search and re-rank
import api.routes.one.agent_chat  # noqa: F401  command palette
from hushh_mcp.services import action_catalog_vectors as acv
from hushh_mcp.services import hosted_retrieval_embedding as hosted
from hushh_mcp.services.action_gateway import load_action_gateway

DIM = hosted.HOSTED_EMBEDDING_DIMENSIONS

def vector(text):
    raw = [b - 128 for b in hashlib.sha256(text.encode()).digest()] * (DIM // 32)
    norm = math.sqrt(sum(v * v for v in raw)) or 1.0
    return [v / norm for v in raw]

class FakeModels:
    def embed_content(self, *, model, contents, config):
        return SimpleNamespace(embeddings=[SimpleNamespace(values=vector(t)) for t in contents])

gateway = load_action_gateway()
wired = [e for e in gateway["actions"] if acv.is_wired(e)]
passages = [acv.build_passage(e) for e in wired]
path = Path(tempfile.mkdtemp()) / "vectors.npz"
acv.write_baked_vectors(
    path,
    digest=acv.catalog_digest(gateway),
    passages=passages,
    vectors=[vector(p) for p in passages],
    model_id=hosted.HOSTED_EMBEDDING_MODEL,
)
acv.BAKED_VECTORS_PATH = path
client = hosted.HostedEmbeddingClient(client_factory=lambda: SimpleNamespace(models=FakeModels()))
ar.get_embedding_client = lambda: client

results = ar.search_actions("share my location with mom", gateway, limit=5)
assert results, "the search must still answer"
assert ar.retrieval_error() is None, ar.retrieval_error()
assert ar.is_retrieval_available() is True

loaded = sorted(m for m in ("torch", "sentence_transformers") if m in sys.modules)
assert not loaded, "local model stack imported on a chat path: %s" % loaded
print("ok")
"""


def test_chat_entrypoints_and_an_action_search_never_import_a_local_model(tmp_path):
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": os.environ.get("HOME", ""),
        "PYTHONPATH": str(BACKEND_ROOT),
        "TESTING": "true",
        "APP_SIGNING_KEY": "test_secret_key_for_pytest_only_32chars_min",
        "VAULT_DATA_KEY": "0" * 64,
        "HF_HUB_OFFLINE": "1",
        "TRANSFORMERS_OFFLINE": "1",
    }
    completed = subprocess.run(  # noqa: S603 - fixed interpreter and repository-owned source
        [sys.executable, "-c", PROBE],
        cwd=BACKEND_ROOT,
        env=env,
        capture_output=True,
        text=True,
        timeout=300,
    )
    assert completed.returncode == 0, completed.stderr[-3000:]
    assert completed.stdout.strip().endswith("ok")
