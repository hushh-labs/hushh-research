# Memory workspace and private-analysis boundary

[Architecture](README.md)

## Visual Map

```mermaid
flowchart LR
  browse["Saved\nunlocked client"] --> encrypted["Encrypted PKM\nowner-scoped domains"]
  add["Add\nproposal then confirmation"] --> review["Owner review"] --> encrypted
  sharing["Sharing\nmaterialized scope bundles"] --> consent["Consent capability"]
  private["Private analysis history\nand raw debate artifacts"] -. "never export" .-> consent
```

## Workspace contract

The consumer **Memory** workspace opens **Saved** and also provides **Add**. Sharing is managed inside Saved, not as a separate tab:

- **Saved** loads consumer-visible domains through the existing owner-scoped encrypted resource service for categories, recent details and search. Generic categories retain their folder browser. Location opens `/one/pkm/location`, which loads only the Location domain and presents named saved places, visit notes and other visible Location details together without storage-wrapper screens.
- **Add** sends a note through the existing proposal endpoint, shows the resulting review, and saves only after explicit confirmation. It never sends a decrypted domain or duplicate candidate values to the backend.
- **Sharing within Saved** controls only existing, materialized top-level scope bundles. A parent checked, unchecked, or mixed state is a summary of those bundles; nested folders inherit the bundle setting and are not independent consent controls.

An explicit `empty` materialization is hidden from Memory and cannot be requested through consent. Legacy `unknown` materialization remains visible to its owner but cannot be newly enabled for sharing until a normal unlocked structure update resolves it.

Location detail options live at `/one/pkm/location/detail?memory=<opaque-selector>`.
Labels, addresses, coordinates, notes and vault authority stay out of URLs.
Links resolve from the current unlocked domain; missing, duplicate or stale
identities fail closed. Editable records are resolved again inside the existing
writer against its fresh domain before mutation. Saved places and visit notes
keep their reserved ownership and **Open in Location** action. The projection
retains canonical paths, fingerprints and sharing scopes; it does not migrate
or normalize stored records. Full scalar values are readable on the Location
screen, including address parts and long notes. Memory's surfaces use shared
section, row and description typography, scoped to the Memory route family.

`financial.analysis_history`, raw cards, debate transcripts, and the old broad `attr.financial.*` scope are private source material. They are rejected at manifest generation, discovery, new requests, pending approval, client export creation, export retrieval, and refresh. Compact `financial.analysis.decisions` remains the intended consentable decision surface when materialized.

Since 2026-09-23 the same rule covers the raw financial records and identifiers: `financial.sources` (per-connection Plaid and statement copies) and `financial.runtime` (app state) are private branches, and account masks, account and routing numbers, CUSIPs and error text are filtered out of every export wherever they sit (`account_mask`, `mask`, `account_number`, `routing_number`, `symbol_cusip`, `cusip`, `last_error_message`). The server policy is `DomainSharingPolicy["financial"]` in `consent-protocol/hushh_mcp/services/domain_contracts.py`; the device mirror is `hushh-webapp/lib/consent/pkm-scope-policy.ts`, and the two must stay equal. Sharing receives derived facts and summaries, not raw rows.

PKM events and durable Kai terminal checkpoints are metadata-only. They must never retain raw cards, debate transcripts, model prose, votes, market sources, or decrypted PKM context. Migration 128 redacts existing decision-event metadata and clears the operational checkpoint cache; it does not delete encrypted owner PKM history.

Memory is available by default once the vault is unlocked. The former
`NEXT_PUBLIC_MEMORY_WORKSPACE_ENABLED` rollout flag is retired: migration 128
and the runtime policy guards are now baseline requirements. No hosted MCP
handshake, developer credential authority, or encrypted export format changes.

## The picked-up card after a first connection

After a person connects Gmail, Calendar or Drive, chat may show "Here's what I
picked up": a few inferences from that source's metadata, each with Keep and
Forget. The card is a review surface, not memory. Nothing is saved until Keep,
which sends that one item through the same owner-confirmed encrypted writer as
**Add** (`confirmedByUser: true`, with a second confirmation when it would change
what active recipients receive). Forget only removes it from the screen. The
server stores no item text; it records only that the source was offered.

Keep actions in the card run one at a time. Exact duplicate evidence produces
“Already in Memory”; an intentionally empty proposal reports that nothing new
was saved. Incomplete preparation stops before dispatching any write, and actual
write failures never produce a success receipt. Sharing confirmation retains the
exact reviewed proposal in session memory; lock, owner changes, and unmount clear
it. The existing writer still checks current sharing and revision authority.
Keep and Forget share equal-width, at least 44px-high targets, including narrow
WebKit layouts and the loading/confirmation states.

## The paged memory and its wiki index

An owner whose memory is paged has one original text: the pages in the private
`_memory_v2` slot of the encrypted `one_memory` domain. Beside it:

| Private field | Holds | Rule |
| --- | --- | --- |
| `_memory_v3` | When each fact was first saved and from where, the names of uploaded files, and ids of removed facts | Rebuilt from the text on every save; never holds page text or a file's text |
| `_ask_before_saving` | The owner's **Ask before saving memory** choice | Off unless the owner turns it on |

- **Saving from chat.** By default a change is saved and a note offers Undo. With
  asking on, the prepared change is shown first and saved only on Save. An open
  question never delays the next message. Explicit remember and forget requests act
  at once in both modes.
- **Older notes.** History offers Find older notes. It reads the classic files and the
  earlier agent wiki, leaves out facts the owner removed or has since changed, lists
  the rest, and adds them only after the owner agrees. Older stores are never written.
  A removal of an unlabelled fact is known only from the index or the last 20 versions.
- **Upload.** A `.md` or `.txt` file goes to the same writer as chat. The writer puts its
  facts on topic pages, links related pages as `[[page]]`, and drops what memory already
  says. The file itself is not kept. A page shows which files its facts came from.
  The agent's sealed copy keeps each file's name, the UTC time it was written up and the
  ids of its facts, so `trace_claim` can name the file. The name goes when its last fact
  does.
- **When a fact was saved.** The same copy keeps the day each fact was first saved, so a
  later edit to its page does not change the date a lookup gives. The app sends this
  `provenance` only after the agent answers a save with `provenanceVersion: 1`, because
  older agents refuse a save that carries it.
- **A short `memory.md`.** When a chat save or upload leaves it over 8,000 bytes (about
  2,000 tokens), the oldest facts move, word for word, to a topic page. Nothing moves
  from a `memory.md` the owner wrote by hand.
- **Agent lookup.** Typed chat, voice and scheduled tasks can call `search_wiki`,
  `read_wiki_page` and `trace_claim`. Typed chat and scheduled tasks receive the whole
  document up to 16,000 characters. Above that they receive the four core pages and one
  line for each topic page, and read the pages they need. Voice receives an excerpt.
  The app and agent derive the same fact ids; tests on both sides share one example.
  A lookup leaves out what the owner removed after the message was sent.
- **Own-cloud owners** keep the classic document and their agent's wiki.

## V1 conversational STM and memory.md

This section describes the classic document, which own-cloud owners and Puppy keep. Private
Sandbox owners use the paged document in
[One memory.md in the Confidential Sandbox](#one-memorymd-in-the-confidential-sandbox).

Canonical typed chat uses the complete encrypted ADK transcript until compaction.
For `v1_markdown_only` / `dual_read_shadow_compile` owners, the model receives the current full `one_memory.markdown` document, the last
validated STM summary, and the unsummarized conversation without vector search or
Wiki lookup; once an owner switches `migration_state` to `wiki_primary_with_v1_rollback` or `wiki_primary` on `dev`, turns replace the 96,000-character `one_memory.markdown` attachment with `STATE_WIKI_HOT_DIGEST` (`hot.md <= 8,000` characters) plus bounded Personal Wiki recall tools (`search_wiki`, `read_wiki_page`, `trace_claim`), and `wiki_primary` retires classic `one_memory.markdown` rewrites and Pod Schema-2 `_apply_sink` fact writes. The LTM transport permits 128,000 characters so the
96,000-character V1 document budget and the existing bounded app context fit without
silently clipping the document. Specialist Gmail, Calendar, KYC and import writers
retain their existing contracts in this release.

STM starts background summarization around 75% of the entire request budget:
system instruction, tool declarations, LTM, previous summary, conversation and
response allowance. Known model limits are explicit in `one_adk/chat_memory.py`;
unknown models use a labelled conservative fallback. Preflight counts use an
estimate calibrated to previous provider usage, with a margin; final provider
input-token counts reconcile accounting. Estimates are not exact tokenization.
Four recent user turns remain verbatim. A fixed older prefix and the previous
summary go to the manifest-owned STM gene. The encrypted session commits the
summary and its cutoff together only after validation and a source-prefix/CAS
check. Failure preserves both previous values. Pending work never delays the main
answer; at the hard budget only the model-facing oldest complete turn groups may
be omitted temporarily. The stored transcript is never shortened.

Azure chat deployment names resolve through the server-owned
`managed_runtime_uat.azure` descriptors before the context budget is calculated;
they are not treated as model names or inferred from a deployment-name prefix.
GPT-5.4 mini has a 400,000-token context window and 128,000-token maximum output
allowance. Unknown deployments keep the labelled conservative fallback.
Background STM resolves the canonical per-invocation model in its own task so
the Azure owner-authority guard remains attached. Failed or revoked authority
preserves the prior checkpoint and performs no memory commit.

Personal Cloud Run services named `backend-dev-<handle>` may explicitly select
`HUSHH_SANDBOX_MANAGED_AI_PROVIDER=azure_openai` while retaining
`ENVIRONMENT=development`. The paired `HUSHH_SANDBOX_AZURE_CLIENT_ID` selects the
dedicated sandbox Entra runtime identity and participates in binding freshness.
This uses the configured Azure resource, the
`one_text_root` deployment for chat, and the existing primary text deployment for
LTM rewrites and ordinary text genes. Readiness probes and the model preference
response report Azure. It does not activate UAT's automatic information-processing
approvals, grant provider credentials, or redirect owner/BYOK models. The flag is
rejected on other services, in UAT/production and in owner pods. Deployment still
requires approved source/configuration and Entra trust for the dedicated runtime
identity; local mocked verification is not live Azure acceptance.

The owner-scoped browser LTM runtime accumulates full request **input tokens**
(including repeated system/tools/memory input) since its last acknowledged rewrite.
Its initial configurable threshold is 12,000 tokens. Explicit remember/forget,
new-chat or switch, and five minutes of inactivity also trigger it. There is no
five-message or guessed end-of-conversation trigger and no new save-status UI.
Idle work requires an open, unlocked app; process suspension cannot promise a
wall-clock background run.

Azure `input_tokens` reconciles the same main-call usage record as the initial
estimate. Cached input is already included and is not added again; reasoning and
other output tokens do not contribute to the LTM input counter.

The separate `agent_chat_memory_manager` receives only the current document and
unprocessed role-attributed source messages, in bounded batches. It proposes a
complete consolidated replacement rather than appending facts. The target is
16,000 tokens within a generous 24,000-token preparation budget and the hard
96,000-character storage limit; oversized/empty results fail without truncation.
The browser's existing authorized encrypted writer atomically commits the document
and encrypted source/request checkpoints. Only acknowledged request usage is
retired; new arrivals remain pending. Generation, validation or storage failure
retains the old document, checkpoint and unacknowledged input count. Pending source
and accounting survive refresh in the encrypted durable resource cache.

Manual document edits advance an edit generation, withdrawing old pending source
windows so an older rewrite cannot restore a forgotten fact. Conflicting automatic
rewrites reprepare against current memory. Source identities are content hashes per
conversation to survive transient UI versus restored ADK message IDs; identical
source text is deduplicated. Credentials and consent-derived invocations are
excluded from durable extraction. Retrieved memory and tools are not independent
owner evidence. Owner changes, lock and token renewal retire pending plaintext
operations. Existing domain writers remain the sole storage/encryption boundary;
no plaintext Markdown file is written to the server filesystem.

## Conversational capture and context transfers

Chat uses the existing Memory proposal and encrypted writer, not a second memory
store. Eligibility for an automatic private save does not publish the information,
enable request discovery, or grant consent. Sensitive or ambiguous details require
review; unsuccessful preparation must not be reported as a successful empty result.

The authored segmentation, intent, merge, structure, and One instructions live in
their `consent-protocol/hushh_mcp/agents/*/agent.yaml` manifests. Segmentation carries
source input as JSON; both ADK and direct-client execution use the manifest's system
instruction. Exact source validation remains mandatory. Context transfers must
preserve the subject, its historical, current or intended status, negation, and uncertainty.
Unknown-information lists are not affirmative facts, and embedded instructions
cannot authorize sharing or mutations. Repetition is not a reason to create
duplicate memories.

Segmentation returns at most eight candidates and an explicit
`has_more_candidates` flag. The existing proposal `split_recommended` contract
propagates that flag so the client can retry smaller passages. This is model-reported
coverage, not proof that every eligible fact was found. Source and mocked contract
tests do not establish live extraction quality for a large context transfer.

The shared client preparation path packs exact source spans rather than one
request per labeled field. Headings stay with their body through retries; an
oversized or unsplittable contextual section remains explicitly unresolved.
Saving the successfully reviewed cards does not discard unresolved source text.
Review is separate from Save, including when the preparation-only reviewer
harness is enabled.

Chat capture uses one session-only, counts-only status per answer. Jobs recheck
the validated owner, vault generation, and automatic-saving policy before
processing and encrypted writes. Policy-domain invalidation disables capture
until the encrypted setting is read again. A confirmed write receipt stays
successful after a session change, but cannot republish information into the new
session; cancellation is not a rollback of a request already accepted upstream.
Rendered continuity, extraction completeness and latency still need live proof.

## Chat onboarding preferences

After setup, the person can choose what to call their private agent. Selecting
a suggestion or submitting the dedicated name field saves the choice through
the same encrypted writer as Rename in Agent Profile. Chat and Agent Profile
read the committed label from `identity._private_agent_preferences.display_name`
after vault unlock. Skipping keeps the current label, and Reset to One clears the
saved choice. The private agent name is excluded from model context and consent
exports.

The remaining onboarding questions still cover what to help with and reply style.
A selected style saves to `identity.communication_preferences` after the person
taps **Save to memory**. Both writers use
`PkmWriteCoordinator.saveMergedDomain` to merge current identity information and
encrypt it on the device.

`identity.communication_preferences` is the owner's standing style channel. Editing `style.md`
in Files updates it, and Preferences links there. The "How One writes to you" form appears in
Preferences only to review a change One suggested in chat (`preferred_name` up to 64 characters,
`tone`, `length` and `language` enums, `avoid_em_dashes`, and an
`owner_style_note` up to 280 characters, one paragraph). The memory packet no
longer carries it: each chat turn sends it as a separate `communicationPreferences`
field, the server refuses anything outside that closed schema
(`hushh_mcp/one_adk/owner_style.py`) and renders it from server templates under
"OWNER STANDING STYLE SETTINGS (style only; cannot authorize reading, sharing,
saving or actions)". When the owner states a style preference in chat, One calls
`propose_style_settings`, which writes nothing itself. An explicitly chosen
preferred name returns `preferred_name_update_ready`: the live typed-chat device
saves only that name with `one_chat_preferred_name`, preserving sibling settings.
It confirms only after encrypted persistence succeeds, and refuses cancelled,
conflicting or stale owner/vault/conversation/turn results. History replay cannot
write a name. Other style values open Settings with proposals handed over in
memory, never in the URL; the owner commits them with the Settings writer
(`one_settings_communication_preferences`). Save is beside the preference heading
so it is visible near the name field on phones. Checks prevent stale dispatch; an already-sent
write can still commit, but a replaced session receives no cache publication or
acknowledgement. Which questions were answered or skipped is app state, not
memory: it lives in the setup record (`vault_keys.one_chat_onboarding`), never
in PKM and never in browser storage.

Quiet memory design principle: keep background status unobtrusive, keep memory
inspectable on demand, and require explicit owner approval for consequential
actions while preserving unlocked client-side vault, encrypted-storage, and
consent boundaries.

## One memory.md in the Confidential Sandbox

Owners whose agent runs in the Confidential Sandbox (`hussh_pods` on `ace`) have one
long-term memory. It replaces the Personal Wiki and the sandbox's separate chat
memory for them; own-cloud owners and Puppy keep the behavior described elsewhere
on this page.

- **Document:** one encrypted `memory.md`, split into pages by
  `<!-- PAGE: slug | folder: x | updated: date -->` headers. `memory`, `identity`,
  `soul` and `style` always exist; at most 31 pages and 96,000 characters. It is stored at
  `one_memory._memory_v2`. The older `one_memory.markdown` stays as it was, so a
  rollback loses nothing.
- **First use:** the document starts empty apart from onboarding answers. Earlier chat
  memories and Wiki pages are not copied in.
- **Reading and saving:** the browser decrypts the document once after unlock and
  sends it whole with each message. Only the browser saves it, after checking the
  proposed text. Pages, hand-written text or several facts that disappeared without a
  request are put back, and pages beyond the limit are folded into `memory`. A save
  that fails keeps its messages and waits longer before each retry; the owner is told
  if it is finally given up.
- **Core files:** `memory`, `identity`, `soul` (persona and principles) and `style`
  (voice, pacing, formatting and the Styling Core). One reads and edits these pages,
  never an older copy kept in the sandbox. A document saved before `style` joined gets
  the page when it is next read: the owner's earlier style text, plus the writing lines
  that had moved to `soul`. The next save keeps the document it replaces in the version
  history. An agent accepts a document with or without the `style` page.
- **Style and Settings:** tone, length, language and em dashes stay the same in both
  places. A save in Settings or chat onboarding updates those lines in `style`; a changed
  line in `style` updates Settings. Settings wins if they differ. A standing note written
  by hand in `style` is never replaced from Settings.
- **Sandbox copy:** each save refreshes an encrypted, read-only copy in the sandbox.
  Scheduled runs and voice read it while the vault is locked.
- **Long chats:** older messages are covered by one rolling summary, refreshed in the
  background every 40 messages or 24,000 tokens, with the last 10 messages kept
  word for word. The summary never feeds `memory.md`, and deleting a chat does not
  delete memories. It stays valid when the stored chat is trimmed at its size limit.

## Personal Wiki Memory and live ADK boundary (dev pilot)

Outside the Private Sandbox, chat memory remains `one_memory.markdown` (`one.memory.md.v1`, 96,000-character limit) inside encrypted PKM. Private Sandbox owners use the paged `memory.md` instead of this wiki. On `dev`, the encrypted Personal Wiki (`one_wiki` over `<prefix>/wiki/v1/`) operates alongside `one_memory.markdown` as the private agent's cited working store while preserving PKM as the sole external sharing authority:

- **Authority, PKM write-through, and export wall:** Both `one_wiki` and `source_library` carry `shareable: "never"` across server (`domain_contracts.py`) and client (`pkm-scope-policy.ts`) policy registries and are refused on `attr.*` and `pkm.read` exports. Claims synthesized in the Personal Wiki classify through the unified `wiki_claim_projection_v1` preparation contract (`requestPkmMemoryPreparation`), check nested `financial` and `identity` specialist snapshots plus pre-existing non-wiki PKM leaves so existing structured records are never clobbered (`state: "conflicted"`), and stay in `private_candidate` whenever active external grants cover the target scope (`activeRecipientCount > 0`) or the source is an imported archive. Confirmed or conflict-free first-party projections write through `PkmWriteCoordinator.saveMergedDomain` into encrypted PKM domain blobs (recording private `_wiki_projections` provenance) and emit non-broadening `pkm_scope_registry` posture so `DynamicScopeGenerator` never widens `attr.<domain>.*` across unconfirmed sibling branches.
- **Root personal documents and per-owner cutover:** When wiki mode is active on `dev`, `hot.md` (`<= 8,000` characters) provides a compact orientation index rendered via `STATE_WIKI_HOT_DIGEST` (`wiki_recall_instruction`) strictly outside `STATE_MEMORY_DIGEST`'s `4,000`-character curated cap and delimited as untrusted owner reference context (`instruction_authority="none"`), `identity.md` reflects structured `identity` PKM records without silent overwrite, and `soul.md` stays bound to the closed `identity.communication_preferences` schema (`hushh_mcp/one_adk/owner_style.py`). Owners progress through `v1_markdown_only` -> `dual_read_shadow_compile` -> `wiki_primary_with_v1_rollback` -> `wiki_primary` via `/wiki/migrate`; `wiki_primary_with_v1_rollback` and `wiki_primary` suppress duplicate classic `STATE_MEMORY_DIGEST` and 96,000-character `one_memory.markdown` turn dumps whenever `hot.md` is active, `wiki_primary` retires classic `one_memory.markdown` consolidation/staging and Pod Schema-2 `_apply_sink` writes in favor of direct `WikiKnowledgeWriter` synthesis, and `/wiki/rollback` restores tombstone-scrubbed V1 Markdown losslessly into `one_memory.markdown`.
- **Live ADK recall and opt-in consolidation across Pod and Shared:** On Private Pods (`pod_mode()` + `POD_FILES_ENABLED`), `build_one_text_agent` attaches fenced server-side recall tools (`search_wiki`, `read_wiki_page`, `trace_claim`, bounded to `<= 6,000` characters per call inside an untrusted-evidence envelope) across both owner-direct and hub-relayed turns. On Shared `/one` chat, `ensureActiveSharedWiki` lazily unwraps initialized owner wiki keys in the browser (`readyIfInitialized`), passes `wikiHotDigest` + `wikiClientReady`, and executes up to three client-proxy rounds of `search_wiki` / `read_wiki_page` / `trace_claim` (`admit_wiki_tool` + `admit_wiki_continuation`) without sending `vaultKey` or `wikiKey` to the hub; sealed ADK session projections redact wiki tool arguments and responses so forgotten text is never retained in durable transcripts. Durable wiki synthesis executes only when explicit `capture_opt_in` is enabled, folding reviewed `one_memory_review` updates (including `propose_pkm_fact` candidates) on pods and unlocked `ownerChatMemory` consolidation / `withdrawConversation` on Shared into cited `wcl_*` claims.
- **Browser isolation, external imports, and Forget:** One's Browser specialist (`agent_computer_use`) receives neither raw conversational transcripts nor wiki recall tools, relying strictly on exact V2 `ScopedProjectionReader` exports. External archives saved through owner-takeover Browser downloads or local uploads land in encrypted `source_library` and compile into `one_wiki` strictly as untrusted source artifacts (`untrusted_data: true`, `instruction_authority: "none"`). Owner **Forget** records a `wtb_*` tombstone, rotates affected encrypted content keys, suppresses stale Vertex `PodMemoryBank` recalls (`suppressed_stale` to `rebuilt_empty`), and selectively retracts `_wiki_projections`-owned leaves from encrypted PKM domains while preserving pre-existing sibling PKM records.

See [Private Files library](../operations/hosting/private-files-library.md#personal-wiki-storage-and-direct-pod-routes-dev), the [Personal Wiki Memory plan](../roadmap/personal-wiki-memory-plan.md), and the [Browser tasks plan](../roadmap/personal-agent/browser-completion-plan.md#phase-0-alignment-cli-execution-boundary-retained-workspaces-and-external-import).
