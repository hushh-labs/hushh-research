# syntax=docker/dockerfile:1
# Multi-stage build for Python FastAPI backend
# Optimized for Google Cloud Run

# Stage 0: dependency inputs without this project's own version.
# A release bump changes only that version, yet it used to change these files and
# reinstall, recompress and re-upload the whole locked graph. Dependencies, hashes
# and sources are untouched, so a real lock change still rebuilds.
FROM python:3.13-slim AS dependency-inputs
WORKDIR /inputs
COPY pyproject.toml uv.lock ./
RUN sed -i '/^name = "hushh-consent-protocol"$/{n;s/^version = ".*"$/version = "0.0.0"/;}' pyproject.toml uv.lock \
    && grep -A1 -x 'name = "hushh-consent-protocol"' pyproject.toml | grep -qx 'version = "0.0.0"' \
    && grep -A1 -x 'name = "hushh-consent-protocol"' uv.lock | grep -qx 'version = "0.0.0"'

# Stage 1: Build dependencies
FROM python:3.13-slim as builder

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

# Install build dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    && rm -rf /var/lib/apt/lists/*

# Install uv map requirements to virtual environment
RUN pip install uv

# Install the locked graph with its explicit CPU-only Torch package source.
COPY --from=dependency-inputs /inputs/pyproject.toml /inputs/uv.lock ./
RUN uv venv /opt/venv
ENV VIRTUAL_ENV=/opt/venv \
    PATH=/opt/venv/bin:$PATH
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --frozen --no-dev --no-install-project --active

# Bake the exact-revision local E5 snapshot in the same virtual environment as
# the serving API. The document worker uses this image offline at runtime.
COPY hushh_mcp/services/embedding_client_leaf.py hushh_mcp/services/embedding_client_leaf.py
COPY scripts/ops/bake_drive_embedding_model.py scripts/ops/bake_drive_embedding_model.py
RUN python -m scripts.ops.bake_drive_embedding_model

# Email routing uses the upstream FastEmbed encoder, with its exact ONNX/tokenizer
# snapshot baked and verified now. Serving workers never download router models.
COPY hushh_mcp/services/email_oss/routing.py hushh_mcp/services/email_oss/routing.py
COPY scripts/ops/bake_email_router_model.py scripts/ops/bake_email_router_model.py
RUN python -m scripts.ops.bake_email_router_model

# Preserve the cached dependency install and model download layers above. Compile
# their already-installed graph offline for cold instances with bytecode writes
# disabled; a code-only build never needs another dependency/model download here.
RUN uv sync --offline --frozen --no-dev --no-install-project --active --compile-bytecode

# Stage 2: Production runtime
FROM python:3.13-slim

WORKDIR /app

# Install runtime dependencies needed by operational jobs (Tesseract OCR removed per #9736).
RUN apt-get update && apt-get install -y --no-install-recommends \
    postgresql-client \
    && rm -rf /var/lib/apt/lists/*

# Copy Python dependencies from builder
COPY --from=builder /opt/venv /opt/venv
COPY --from=builder /opt/hushh/models /opt/hushh/models
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    HUSHH_DRIVE_EMBEDDING_MODEL_DIR=/opt/hushh/models/multilingual-e5-small \
    HUSHH_EMAIL_ROUTER_MODEL_CACHE=/opt/hushh/models/email-router-fastembed \
    HF_HUB_OFFLINE=1

# Make sure scripts in .local are usable
ENV VIRTUAL_ENV=/opt/venv \
    PATH=/opt/venv/bin:$PATH

# Copy application code
COPY . .
RUN test -s hushh_mcp/services/push_serving.py
LABEL ai.hussh.push-serving-gate="v1"

# Circle chat loads this catalogue while FastAPI imports its routes. Fail the
# build if the Cloud Build upload filter omitted it, before deploying a revision.
RUN test -s hushh_mcp/data/emoji-reactions.v1.json
# Inline MIME CID email assets must survive upload so every One email renders at 0ms.
RUN test -s hushh_mcp/data/email-assets/hushh-mark.png \
    && test -s hushh_mcp/data/email-assets/icon-x-slate.png \
    && test -s hushh_mcp/data/email-assets/icon-x-light.png

# Validate the filtered image contents with the runtime loader. compileall alone
# cannot detect a missing YAML prompt_reference. No model or network calls.
RUN python -c 'from pathlib import Path; from hushh_mcp.hushh_adk.manifest import ManifestLoader; paths=sorted(Path("hushh_mcp/agents").rglob("agent.yaml")); assert paths, "No runtime manifests packaged"; [ManifestLoader.load(str(path)) for path in paths]'

# The action catalog's passage vectors are a checked-in hosted-embedding
# artifact (hushh_mcp/data/action-catalog-vectors.npz), copied with the source.
# No local model embeds them here or on any chat path (2026-12-18).

RUN python -m compileall -q -j 0 .

# Run as a non-root, least-privilege user (FedRAMP CM-6 / SC-2). The app writes
# no bytecode at runtime (PYTHONDONTWRITEBYTECODE=1) and reads world-readable
# code, so a non-root UID needs no extra grants.
RUN useradd --system --uid 10001 --home-dir /app appuser
USER 10001

# Expose port (Cloud Run will override this)
EXPOSE 8080

# Run FastAPI with uvicornWorker via gunicorn
# Cloud Run sets PORT env var, default to 8080
# Cloud Run sends SIGTERM and kills the container 10 s later. Keep gunicorn's
# graceful shutdown (default 30 s) inside that window so workers stop on their
# own terms: open agent-chat streams get their terminal event first.
# Honor the governed per-environment worker count; unset keeps the UAT/prod default.
CMD ["sh", "-c", "exec gunicorn server:app -w ${WEB_CONCURRENCY:-2} -c gunicorn.conf.py -k uvicorn.workers.UvicornWorker --timeout 120 --graceful-timeout 8 -b 0.0.0.0:${PORT:-8080}"]
