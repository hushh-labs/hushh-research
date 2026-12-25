# Memory and PKM

[Modules](README.md) · [Architecture](../README.md) · [Documentation](../../README.md)

`hussh` separates **sovereign personal capital** (structured encrypted PKM domains governed by consent scopes) from **owner-private agent memory** (working context and Personal Wiki pages that help **One** serve you without automatically exposing your life to external requesters).

## Visual Map

```mermaid
flowchart TB
  chat["Owner Chat & Notes"]
  bg["Quarantined Connector Prep<br/>Provenance Tagged"]
  wiki["Owner-Private Memory & Personal Wiki<br/>Never Directly Shared"]
  replica["Encrypted Device Read Replica<br/>Sub-150ms Chats & Wiki"]
  pkm["Structured Encrypted PKM Domains<br/>Explicit Owner Confirmation"]
  export["Consent-Scoped External Export<br/>attr.* Scopes"]

  chat --> wiki
  chat --> replica
  wiki -.->|"Sealed snapshot"| replica
  bg -->|"High-signal only"| wiki
  bg -.->|"Staged for unlock"| pkm
  wiki -->|"Confirmed projection"| pkm
  pkm -->|"Explicit consent token"| export
```

## Owner journey

1. **Remember naturally:** Share preferences, commitments, or notes with One, or review quiet connector takeaways tagged with explicit provenance (`from Mail`, `from Calendar`, `from Drive`). Rolling Main Chat and Personal Wiki render in `0ms to 150ms` from the device's encrypted IndexedDB replica across reload and idle lock without blocking behind a waking sandbox.
2. **See what was saved:** In a Private Sandbox, One keeps a single paged `memory.md`. A chat change is saved with an Undo note, or waits for your Save when **Ask before saving memory** is on. You can upload a `.md` or `.txt` file: One writes its facts onto the right pages and does not keep the file. See [the paged memory and its wiki index](../memory-workspace.md#the-paged-memory-and-its-wiki-index).
3. **Stay protected from poisoning:** External connector text can never overwrite owner-stated preferences or consent rules, and low-signal noise (newsletters, promos, OTPs) is filtered out.
4. **Control Vault capital:** Financial, tax, or identity records discovered in background prep never silently overwrite the Sovereign Vault; they stage as encrypted 1-tap proposals for your next unlock.
5. **Forget cleanly:** Revoking a fact appends a durable tombstone and propagates erasure across consented surfaces.

## Trust boundary and limits

> [!IMPORTANT]
> **Possessing Memory Is Not Permission to Share It:** Both `one_memory` and `one_wiki` are strictly owner-private (`shareable: "never"`). Only confirmed projections written into structured PKM domains participate in external `attr.*` consent scopes.

- Operational metadata, provider caches, and discovery hints are never durable personal memory.
- Private Sandbox owners use the paged `memory.md` in place of the agent's separate wiki and chat memory. Own-cloud owners keep the classic document and their agent's wiki.
- Encrypted Personal Wiki (`<prefix>/wiki/v1/`, reserved `one_wiki` namespace, `hot.md <= 8,000` chars), Markdown memory (`one_memory`), and Rolling Main Chat share one encrypted per-owner namespace without Hub plaintext, flushing compacted recovery checkpoints on clean sandbox shutdown.

## Related references

- [PKM storage and contracts](../../../consent-protocol/docs/reference/personal-knowledge-model.md)
- [Memory workspace](../memory-workspace.md)
- [Personal Wiki Memory design](../../roadmap/personal-wiki-memory-plan.md)

<details>
<summary><strong>For coding agents: memory custody & PKM invariants</strong></summary>

- **Zero-loss upgrades:** Any PKM schema evolution must prove zero-loss migration with historical fixtures and rollback under `pkm-upgrade-rehearsal`.
- **Commit-log isolation & local read replica:** Pod memory records are sealed with owner AAD; replay must filter strictly by `hushh_id` and respect tombstones in sequence order. Client read-through caches for Rolling Main Chat (`hushh-webapp/lib/agent/agent-chat-history-cache.ts`) and Personal Wiki (`hushh-webapp/lib/files/files-cache.ts`) store only AES-256-GCM ciphertext in `hushh-owner-ui-cache` across reload and idle lock.
- **Verification:** Run `pod_memory`, `wiki_memory`, and `pkm` pytest suites plus `test_pod_config.py`.

</details>
