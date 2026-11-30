---
name: streaming-contracts
description: Use when changing SSE events, streaming payload contracts, parser behavior, degraded-state handling, or provider-specific streaming notes.
---

# Hussh Streaming Contracts Skill

## Purpose and Trigger

- Primary scope: `streaming-contracts`
- Trigger on SSE events, streaming payload contracts, parser behavior, degraded-state handling, and provider-specific streaming implementation notes.
- Avoid overlap with `quality-contracts` and `backend-api-contracts`.

## Coverage and Ownership

- Role: `spoke`
- Owner family: `security-audit`

Owned repo surfaces:

1. `docs/development/streaming`
2. `hushh-webapp/lib/streaming`
3. `hushh-webapp/__tests__/streaming`
4. `consent-protocol/api/routes/sse.py`
5. `consent-protocol/api/routes/kai/stream.py`
6. `consent-protocol/api/routes/kai/_streaming.py`

Non-owned surfaces:

1. `security-audit`
2. `backend`
3. `frontend`

## Do Use

1. SSE event and payload contract work.
2. Frontend parser or client-stream behavior that must stay aligned with backend stream semantics.
3. Streaming degraded-state, provider-note, or implementation-guide updates.

## Do Not Use

1. Broad security or backend intake where the correct spoke is still unclear.
2. Generic API contract work outside streaming.
3. General quality policy when streaming is not the main contract.

## Read First

1. `docs/development/streaming/streaming-contract.md`
2. `docs/development/streaming/streaming-implementation-guide.md`
3. `docs/development/streaming/vertex-ai-streaming-notes.md`

## Workflow

1. Treat backend events, frontend parsers, and streaming docs as one contract surface.
2. Keep degraded-state handling explicit in both docs and tests.
3. Keep UI stream mapping explicit: model/assistant token frames produce response text, app-owned tool/stage events produce progress rows, and optional provider thinking telemetry never drives control flow. Do not simulate tokens from progress placeholders.
4. When changing Agent Chat, One Voice, or portfolio-import stream UI, update the shared stream primitive, the implementation guide, and focused component/parser tests together.
5. Route broad quality-policy work to `quality-contracts` and broad backend routing to `backend`.
6. Separate transport detachment from explicit Stop. For private pods, verify original key expiry, owner-bound preparation cancellation, encrypted settlement and update permits; reconnect through the existing history or operation owner without replaying effects. Process-local tasks do not prove durable completion or scale-to-zero recovery.
7. Keep progress reconciliation bounded and visible-only. Background status reads must not keep sleeping owner compute awake. Private pod changes use `tests/test_pod_agui_lifetime.py` and the nearest chat/Files suites; Kai checks alone cannot qualify this boundary.
8. Expose a unified, sanitized live expandable ADK tool-calling trace across **every** connector (including Gmail, Memory, Calendar, Drive, Search, PKM, Consent, Location, and MCP) on both AG-UI (`/api/one/agent-chat`) and Native ADK (`/agent-chat`) streams. Never suppress connector tool steps from the live trace or strip step counts on settlement: collapse routine readiness probes into a compact nested sub-row, stream sanitized tool names and bounded count/status metadata (zero raw personal values), and settle completed turns into an expandable `"Used N tools · Xs"` trace pill.

## Handoff Rules

1. If the request is still broad or ambiguous, route it back to `security-audit`.
2. If the task becomes general quality-policy work, use `quality-contracts`.
3. If the task becomes general backend API contract work, use `backend-api-contracts`.

## Required Checks

```bash
cd hushh-webapp && npm test -- __tests__/streaming/sse-parser.test.ts
cd hushh-webapp && npx vitest run components/agent/__tests__/agent-turn-stream-panel.test.tsx __tests__/components/import-progress-view.test.tsx
cd consent-protocol && python3 -m pytest tests/test_kai_stream_contract.py -q
```
