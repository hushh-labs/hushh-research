# Product-First Feature Discovery

Distilled into canonical `.agents/` planning craft from the retired `skillsagentic/` product-first discovery bundle. Complements `future-planner/SKILL.md`.

## Core Rule

Research the real user problem, current repository reality, trust boundaries, and measurable outcome before designing architecture or writing feature code.

## Pre-Build Synthesis Checklist

Before converting a concept into an implementation spec, answer these six questions concisely using real repo, user, and market evidence:

1. **Owner Job-to-Be-Done:** What concrete human task is broken, slow, or missing today, and what does the owner see within three seconds when it works?
2. **Evidence Grounding:** What real evidence motivates this (user/QA reports, support feedback, usage telemetry, benchmark comparison, or founder wiki north star) versus unverified assumption?
3. **Current Code Reality:** What primitives, connectors, state owners, or UI shells already exist in this repository that should be reused instead of building a parallel stack?
4. **Trust, Consent, and Failure Boundaries:** What happens on cold start, offline state, revoked permission, multi-device conflict, partial failure, or ambiguous owner intent?
5. **Explicit Non-Goals:** What is deliberately excluded from this slice so scope stays small, verifiable, and shippable?
6. **Success Metrics and Acceptance Proof:** What exact observable outcomes (latency ceiling, completion rate, reload persistence, and negative controls) prove the feature works end to end?

## Operating Guardrails

- Distinguish clearly between current repository behavior, approved execution scope, and future north-star ideas.
- Never invent user demand metrics or claim competitive parity from memory; mark unverified assumptions explicitly.
- Hand off approved, build-ready specs to the owning execution skill (`frontend`, `backend`, `mobile-native`, or `security-audit`) rather than keeping implementation details inside planning docs.
