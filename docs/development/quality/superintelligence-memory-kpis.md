# Superintelligence Memory and Personal Wiki KPIs

[Quality and Design System Index](README.md) · [Development](../README.md)

> Active `dev` and CI quantitative evaluation contract (verified 2026-12-25). Five deterministic KPIs measure how One separates Core Files (`soul.md`, `identity.md`, `style.md`, `memory.md`), versioned Personal Wiki pages (`wiki/v1`), turn-scoped instructions, and protected credentials across synthetic human populations with zero personal information.

## Purpose and Trust Boundaries

Long-term personal memory fails when an agent mixes writing preferences with owner facts, duplicates updated preferences instead of superseding prior claims, resurrects deleted facts during migration, or bloats every prompt prefix as deep knowledge grows.

Hussh evaluates memory quality continuously against a reproducible synthetic human cohort (`synthetic: true`, zero real personal information) across five non-negotiable invariants:

```mermaid
flowchart TB
  subgraph Cohort["Deterministic Synthetic Population (0 PII)"]
    seeds["Showcase Hero Seeds + Strided Global Cohort"]
  end

  subgraph CoreAndWiki["Four Core Files + Encrypted Personal Wiki"]
    style["style.md + Settings Sync<br/>How One writes"]
    soul["soul.md<br/>Who One is and operating restraint"]
    identity["identity.md<br/>Owner profile, household and goals"]
    memory["memory.md (at or under 2,000 tokens)<br/>Orientation index + topic pointers"]
    wiki["wiki/preferences & domain pages<br/>Cited wcl_* claims, [[wpg_*]] relations, wsr_* sources"]
    secrets["Vault & Secrets<br/>Refused and masked from memory (0% plaintext leak)"]
  end

  subgraph Gates["Quantitative KPI Gates"]
    kpi1["KPI 1: 100% Routing Accuracy"]
    kpi2["KPI 2: 34-Prompt Recall & Supersession"]
    kpi3["KPI 3: 0% Resurrection & Body-Only R1 Guard"]
    kpi4["KPI 4: 100% Zero-Loss 4-State Migration"]
    kpi5["KPI 5: Byte-Stable Tier 0 Prefix & Token Budget"]
  end

  seeds --> CoreAndWiki
  CoreAndWiki --> kpi1
  CoreAndWiki --> kpi2
  CoreAndWiki --> kpi3
  CoreAndWiki --> kpi4
  CoreAndWiki --> kpi5
```

## The Five Quantitative KPIs

| KPI | Target | What It Measures |
| --- | --- | --- |
| **KPI 1: Preference and Core File Routing** | `100%` accuracy (`0%` secret leak) | Routes writing style to `style.md` (with Settings sync), persona to `soul.md`, owner profile to `identity.md`, durable preferences to canonical `wiki/preferences/<topic>.md` plus a one-line `memory.md` pointer, drops turn-only instructions, and blocks credentials to Vault and Secrets. |
| **KPI 2: Multi-Turn Recall and Supersession** | `100%` across `>= 30` prompts | Evaluates exact fact recall, preference updates (for example tea to coffee supersession without duplicate active claims), cross-page `[[wpg_*]]` traversal, and locked-vault read-only sealed bundle parity. |
| **KPI 3: Zero Forgotten-Fact Resurrection (`R1`)** | `0%` resurrection (`0` false positives) | Confirms forgotten labels and tombstoned claims stay suppressed across updates, restarts, and replays, while YAML header-only edits (`updated_at`, `status_as_of`, `revision`, `title`) emit zero false-positive deletion-guard tokens when diffing page bodies. |
| **KPI 4: Zero-Loss Migration Conservation** | `100%` conservation (`0%` resurrection) | Verifies deterministic migration across classic V1 Markdown, paged V2 (`<!-- PAGE: ... -->`), native `wiki/v1`, and mixed tombstoned states with lossless rollback. |
| **KPI 5: Tier 0 Cache Stability and Token Ceiling** | `<= 2,000` tokens (`1` Tier 0 hash) | Keeps `memory.md` and the hot digest within `2,000` tokens (`8,000` characters) even past `50+` deep wiki pages, while keeping the Tier 0 root prompt byte-identical across turns and across distinct synthetic owners. |

<details>
<summary><strong>For coding agents: verification commands and module boundaries</strong></summary>

- **Evaluator module:** `consent-protocol/scripts/synthetic_profiles/memory_superintelligence_eval.py` (pure offline synthetic harness; never imported by `hushh_mcp` or `api` runtime packages).
- **Authoritative test suite:** `consent-protocol/tests/test_superintelligence_memory_wiki_kpis.py`.
- **Verification commands:**

```bash
consent-protocol/.venv/bin/pytest -v consent-protocol/tests/test_superintelligence_memory_wiki_kpis.py
consent-protocol/.venv/bin/ruff check consent-protocol/scripts/synthetic_profiles/memory_superintelligence_eval.py consent-protocol/tests/test_superintelligence_memory_wiki_kpis.py
./bin/hushh docs verify
```

</details>
