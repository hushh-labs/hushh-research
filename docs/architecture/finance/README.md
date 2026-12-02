# Hussh Kai Index

[Architecture](../README.md)


## Visual Map

```mermaid
flowchart TD
  root["Kai Index"]
  n1["Kai Accuracy Contract"]
  root --> n1
  n13["Kai Architecture Specification v1"]
  root --> n13
  n12["Kai Action Gateway vNext"]
  root --> n12
  n10["One Voice Kai Compatibility Runtime"]
  root --> n10
  n2["Kai Brokerage Connectivity Architecture"]
  root --> n2
  n3["Kai Change Impact Matrix"]
  root --> n3
  n4["Kai Interconnection Map"]
  root --> n4
  n5["Kai Rate Limit Playbook"]
  root --> n5
  n6["Kai Route Audit Matrix"]
  root --> n6
  n7["Kai Runtime Smoke Checklist"]
  root --> n7
  n9["Mobile Kai Parity Map"]
  root --> n9
  n14["Plaid Vault Passthrough"]
  root --> n14
```

Kai-specific architecture, runtime, rollout, and audit references live here.
Finance access controls and replacement semantics are documented in
[Finance sharing and access updates](./finance-sharing.md).
[Finance advisor introductions](./advisor-handshake.md) documents the combined
request, connection, Calendar and test-subscription boundary.
One-owned product-surface contracts live in [../one/README.md](../one/README.md).

Kai is the finance specialist under One, connecting approved financial inputs to analysis and product actions.

Kai is not the product-surface owner for all of One. Keep this directory focused on the current finance specialist runtime: portfolio, market intelligence, brokerage, RIA, voice/search/actionability, finance safety, and decision receipts. Planning for One as the broader product surface lives in [../../future/one-product-surface-evolution-plan.md](../../roadmap/one-product-surface-evolution-plan.md); current-state Kai claims must stay tied to checked routes, generated contracts, tests, and provider behavior.

Kai docs use founder language as part of the whole-platform vocabulary:

- `Kai` is the current mature finance-specialist intelligence runtime, not the platform-level identity
- `Separation of Duties` maps to the current frontend/backend trust boundary and the web-proxy/native-plugin split
- `Capability Tokens` map to `VAULT_OWNER`, consent tokens, and scoped tokens used by Kai surfaces

Canonical mapping: [../architecture/founder-language-matrix.md](../../product/terminology.md)
Brand and compatibility rule: [../operations/brand-and-compatibility-contract.md](../../operations/brand-and-compatibility-contract.md)

## Canonical Current-State References

- [kai-architecture-specification-v1.md](./kai-architecture-specification-v1.md): single current-state Kai architecture narrative across product surfaces, trust boundaries, voice/actionability, brokerage connectivity, and verification.
- [kai-interconnection-map.md](./kai-interconnection-map.md): dependency map and upstream boundaries.
- [kai-action-gateway-vnext.md](./kai-action-gateway-vnext.md): canonical capability-authoring and generated gateway contract for voice, search, UI actionables, and planner grounding.
- [kai-change-impact-matrix.md](./kai-change-impact-matrix.md): blast-radius guide for Kai changes.
- [../one/one-voice-kai-compatibility-runtime.md](../one/one-voice-kai-compatibility-runtime.md): One-owned compatibility runtime reference for the Kai-era planner, composer, English-only STT/realtime/TTS policy, execution, settlement, and generated action-gateway consumption.
- [../one/one-voice-runtime-architecture.md](../one/one-voice-runtime-architecture.md): current One Voice foundation: shared FSM, redacted context snapshot, provider-adapter seam, and `/api/one/voice/*` wrappers over the Kai-era compatibility runtime.
- [../one/one-voice-action-coverage-audit.md](../one/one-voice-action-coverage-audit.md): current audit of what One Voice can actually trigger and where screen/button/action coverage is incomplete.
- [kai-brokerage-connectivity-architecture.md](./kai-brokerage-connectivity-architecture.md): brokerage and import architecture.
- [plaid-vault-passthrough.md](./plaid-vault-passthrough.md): vault-backed Plaid passthrough (`/api/kai/plaid/vault/*`); the device seals connection information in the owner's vault, while the backend handles request and response values transiently. Legacy server-row cleanup remains environment-dependent.
- [kai-accuracy-contract.md](./kai-accuracy-contract.md): accuracy and output expectations.
- [kai-route-audit-matrix.md](./kai-route-audit-matrix.md): route-level audit map.
- [kai-runtime-smoke-checklist.md](./kai-runtime-smoke-checklist.md): runtime smoke checklist.
- [kai-rate-limit-playbook.md](./kai-rate-limit-playbook.md): rate-limit handling.
- [mobile-kai-parity-map.md](./mobile-kai-parity-map.md): mobile parity map.
