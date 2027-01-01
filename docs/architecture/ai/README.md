# AI Reference

[Architecture](../README.md)


## Visual Map

```mermaid
flowchart TD
  root["AI Reference"]
  current["Puppy One on-device tier<br/>measured implementation"]
  proposal["Puppy One rendezvous<br/>design only; failed review"]
  n1["On Device Future Plan<br/>planning only"]
  root --> current
  root --> proposal
  root --> n1
```

Cross-cutting AI strategy references live here.

## Status

This folder contains both measured implementation references and explicitly
unshipped designs. Read each page's status before treating it as runtime truth.
The rendezvous design failed its second review and is not an implementation
guide. The `on-device-future-plan/` subtree remains planning guidance.

When implementation is completed and validated, each plan doc must be replaced or promoted to production-grade reference docs with:

1. Final architecture and contract details from shipped code.
2. Measured benchmark information (not estimates).
3. Operational runbooks and ownership.

## Sections

1. [Puppy One on-device tier](./puppy-one-on-device.md): measured local execution history; `/api/hermes/*` routes are retired in favor of the pod-backed One desktop app relay.
2. [Puppy One outbound rendezvous](./puppy-one-rendezvous.md): historical design proposal; do not build from it.
3. [On-Device AI Future Plan](../../roadmap/on-device/README.md): planning only.
