# Roadmap and active designs

[Documentation](../README.md) · [Current capabilities](../product/capabilities.md)

Design proposals, active architecture evolution, and forward-looking research tracks for **`hussh` One**. Once a design ships and stabilizes, its durable contracts move into [Architecture](../architecture/README.md) and the retired proposal is removed cleanly under our Zero-Archive policy.

## Visual Map

```mermaid
flowchart TB
  idea["1. Design Proposal"]
  design["2. Trust Boundary Review"]
  source["3. Implemented Contracts"]
  current["4. Promote to Architecture & Retire Plan"]

  idea --> design
  design --> source
  source --> current
```

## Active workstreams

| Workstream | Focus |
| --- | --- |
| [Private-agent runtime evolution](personal-agent/README.md) | Agent Sandbox reliability, evaluation of Google Agent Compute Engine, standalone Browser workspace, and portable sandbox pools |
| [Active implementation plans](implementation/README.md) | Active-only queue for in-flight multi-PR plans and specs (completed plans distilled into Architecture) |
| [On-device research](on-device/README.md) | Local-device capacity, quantized open-weight models, and packaging research |
| [Identity assurance](identity-assurance/README.md) | Identity verification and assurance tier designs |
| [Infrastructure direction](hussh-one-infra/README.md) | Future integration, isolation, and sovereign hosting designs |
| [Finance roadmap](kai/README.md) | `Kai` finance specialist extensions |

## Further reading

- [Agent Sandbox pool and standalone Terminal](personal-agent/agent-sandbox-plan.md)
- [Apple a plus](apple-a-plus/README.md)
- [Email Agent: Inbox Nudges & A2A (`feat/email-a2a`)](email-agent-nudges-plan.md)
- [Independent Email OTP and Microsoft Sign-In Plan](independent-email-otp-and-microsoft-sign-in-plan.md)
- [One DocuSign and Fund Setup Workflow Plan](one-docusign-fund-setup-plan.md)
- [One Location to Consent Center Integration Plan (Phase C backend)](one-location-consent-center-integration-plan.md)
- [One on Meta Glasses: Ambient Private Agent Plan](one-meta-glasses-ambient-agent-plan.md)
- [One on Meta Glasses: DAT Integration Execution Plan](one-meta-glasses-dat-execution-plan.md)
- [One/Kai/Nav/KYC Runtime Plan](one-nav-runtime-plan.md)
- [One Product Surface Evolution Plan](one-product-surface-evolution-plan.md)
- [Agent One Voice: Siri Handshake and Voice Handoff PRD](one-voice-siri-handshake-prd.md)
- [Personal Wiki Memory, Consent-Safe PKM Projections, and ADK Recall Plan](personal-wiki-memory-plan.md)
- [Proposals](proposals/README.md)
- [Repository organization and unified development agents](repository-organization-plan.md)
- [Strategy](strategy/README.md)

<details>
<summary><strong>For coding agents: roadmap hygiene rules</strong></summary>

- Treat `docs/roadmap/` as active design proposals rather than runtime guarantees.
- When retiring a completed plan, distill durable contracts into the owning Architecture module, update inbound links, and run `./bin/hushh docs verify`.

</details>
