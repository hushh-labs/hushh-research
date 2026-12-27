# One Agent Hierarchy

[One](README.md)

Location commands use the restricted semantic Location package and the shared action authority described in [One Voice Runtime Architecture](./one-voice-runtime-architecture.md). The old `/api/one/adk/*` Live path is retired; `/api/one/voice/*` remains a flag-gated Live adapter. The diagram below describes the retained text-agent hierarchy.

## Purpose

One is the only direct private-agent head. One chat executes exclusively inside the owner's Private Pod (`Private Sandbox` or `Deploy to Your Own Cloud`) over the Native ADK (`native-adk-v1`) stream and first-party catalog-validated Morphy-One Google A2UI v1.0 (`hussh.ai:morphy-one/v1`) across all environments; the control plane coordinates only identity, consent, and pod routing rather than serving a Shared Hub chat runtime. One owns the relationship layer, the user-facing voice/chat handoff, and the authority to route intent. Specialists sit below One and execute bounded work through local `AgentTool`, process-local dispatch, or scoped A2A as appropriate to each boundary, along with generated action contracts, tools, operons, services, consent tokens, and encrypted information boundaries.

This page is current-state implementation truth. It does not rename runtime identifiers, remove Kai compatibility paths, or claim external-agent zero-knowledge parity where checked-in code still uses first-party compatibility tokens.

## Visual Map

```mermaid
flowchart TD
  user["User"]
  voice["Typed Agent Chat / ordinary model"]
  runner["ADK Runner<br/>hushh_mcp/one_adk"]
  one["One root LlmAgent<br/>agent_one"]
  search["google_search"]
  nav_tool["open_screen<br/>governed navigation"]
  agenttools["In-process ADK AgentTool children<br/>Kai Finance -> RIA + Investor<br/>Wallet"]
  files["Files AgentTool<br/>agent_files<br/>dev owner pod + POD_FILES_ENABLED only"]
  dispatch["In-process adk_bridge registry<br/>Documents, Location, Email, Nav,<br/>Personal Information"]
  remoteCaller["Remote process / deployment caller"]
  a2a["External A2A entrypoints<br/>five-ID scope validation map"]
  kai["Kai<br/>agent_kai"]
  nav["Nav<br/>agent_nav"]
  kyc["KYC<br/>agent_kyc"]
  support["Connections, Connected Systems,<br/>Calendar + supporting tools"]
  personalInfo["Personal Information<br/>agent_personal_information"]
  operons["Tools + operons"]
  services["Services + encrypted PKM/vault"]
  consent["Consent tokens, encrypted exports,<br/>TrustLinks, device capability tokens"]

  user --> voice
  voice --> runner
  runner --> one
  one --> search
  one --> nav_tool
  one --> agenttools
  one -.conditional.-> files
  one --> dispatch
  remoteCaller --> a2a
  a2a --> kai
  a2a --> nav
  a2a --> kyc
  a2a --> one
  a2a --> personalInfo
  dispatch --> personalInfo
  agenttools --> operons
  files --> operons
  kai --> operons
  nav --> operons
  kyc --> operons
  personalInfo --> operons
  operons --> services
  consent --> one
  consent --> dispatch
  consent --> services

  subgraph hermes["Separate Hermes runtime (pre-existing)"]
    hermesOne["Local One parent"]
    source["Source Library Steward<br/>bounded product leaf"]
    sourceplane["Mounted provider files<br/>private PKM + local SQLite"]
    hermesOne -.bounded local delegation.-> source
    source --> sourceplane
  end
```

## Your Account in typed Chat

One remains the only semantic planner. A compatible signed-in app advertises
`accountContextContract=1`; shared and private-pod ingress author the closed
`read_account_context` declaration for that request. Saved state and caller tool
declarations cannot enable it. The owner device uses the existing read-only
account identity service, then the existing call-bound private-device continuation.
No new account agent, router, memory store or provider credential enters the pod.

The read returns the committed display name, masked email/phone, nullable
verification, photo presence and the shadow observation timestamp. Missing or
unavailable information stays unknown. The timestamp is neither signup date nor a fresh
Firebase check. Facts and the detailed answer are removed from durable history;
account handback names retain exact call pairing when an older binary reloads it.
Existing chat-summary and pod-memory writers exclude tagged account answers,
including direct raw-session calls; privacy-tag changes invalidate summary fences.
The private answer invocation cannot call further tools. Compound requests must
explain pending steps and their owning review rather than claim they ran.

Typed `profile.update_display_name` prepares the requested value in the existing
account editor. Opening the editor is a started result; Save performs the existing
fresh-auth mutation. The initial draft is distinct from the stored name and is
bound to the current owner generation. Old prepared name actions are rejected by
the exact-revision capability evolution contract. Native voice retains its own
confirmed identity-provider writer.

The supplied `gmail-profile-your-account-440-queries-adk.xlsx` corpus contains
440 unique requests across 49 intent families (SHA-256
`671b231c0c05a15d55f0c754e3165963c39cf42d8c3f2bd1fbcd4b62eb4a4786`).
Its example identities, invented account scopes and confirmation cells are test
input, never runtime facts or authority. Coverage is classified as follows:

| Workbook rows | Family | Supported behavior and limits |
| --- | --- | --- |
| 1-50 | Identity | Read bounded identity; preferred name uses admitted owner style. Signup date and plan remain unavailable. |
| 51-100 | Identity changes | Name draft and native photo/phone reviews. Preferred name keeps its encrypted writer. Primary email replacement has no implementation. |
| 101-140 | Sign-in/security | Existing sign-in and trusted-device surfaces. No invented 2FA state, all-device sign-out or provider password change. |
| 141-180 | Language/timezone | Reply in the requested language. Style review is distinct from account locale; no saved account timezone setter. |
| 181-220 | Plan/payouts | Existing payout navigation. No invented subscription options, prices or cancellation API. |
| 221-270 | Information | Native Download Memory and separately governed deletion. No fabricated export link, storage inventory or generic field deletion. |
| 271-320 | Connections | Existing connection/OAuth reviews; clarify the connector and await settled status. Profile email is not a Google grant. |
| 321-360 | Notifications | Manual email-update choice and Save. Marketing permission is distinct from security notices and email language. |
| 361-400 | Compound tasks | Preserve requested order and independent reviews; report partial and unsupported steps truthfully. |
| 401-440 | Ambiguous/Hinglish | Read a clear name question directly; ask for missing values or what “account band karo” means before a change. |

Contract tests exercise real ADK pause/resume and encrypted reload with synthetic
model/provider fixtures, plus owner rotation, masked projections and name Save.
These tests and this source classification do not establish 440 real-model passes
or a signed-in owner journey. Live model and deployed app acceptance are separate.

## Profile research and reviewed memory save

After durable onboarding completion, the ephemeral Magic Intelligence card invokes One's
bounded `one_profile_research` ADK task with the current account's name and
verified email/phone when available. The task uses One's existing public
`google_search` child; it has no PKM, action or conversation-history tools.
Its raw compatibility prompt starts with broad public name searches across roles, education,
projects, competitions and leadership. One remaining follow-up fills material
coverage gaps using established public identity anchors, or targets original
profile, university, project and event pages without an unhelpful domain filter
when the first pass cannot establish a credible profile. Namesake candidates
stay separate; a draft contains one coherent candidate, never a mix of people.
Occurrence lists and answer-site assertions alone cannot establish biography.
An organization domain remains only an optional hint. The task distinguishes
attendance, organization and winning; dated evidence cannot establish a current
role. Findings stay within the existing sections and exact source receipts.
Raw compatibility keeps contacts as matching context. The verified composite
instead sends all available full owner identifiers in one request.
Magic Intelligence is the single profile feature in One. Business Intelligence
populates its optional Business subsection, with no separate chat identity.
Personal research is independent of the optional business lookup. A person with no
business can review and save career, education and public personal findings.
The initial offer shows one short notice and Review details, with findings
revealed only after opening. Business facts start unchecked; public-source
business facts and directory listings share the Business subsection. Its
failure, absence or pending lookup does not hold up personal review or saving.
Search calls run sequentially, with at most one follow-up and five total model
calls inside a 160-second task budget. An unavailable attempt cannot borrow
another attempt's receipts. Supported first-pass facts survive a failed gap
search as a partial draft; the model never fills missing facts from memory.
Those limits describe the raw compatibility task. Default discovery uses one
grounded research request with all available owner identifiers, up to three
logical model calls, and one 160-second execution budget. There is no independent
confidence assessor, percentage score, numerical release threshold, alternate
identifier permutation or follow-up search. The researcher authors the profile,
including normal matched/uncertain/no-match semantics and cited fact uncertainty.
Full verified contacts go to the Search child in one unchanged JSON-quoted
request. Missing fields remain missing. Native Google grounding may reformulate
its internal queries; returned source receipts remain mandatory, but literal
identifier presence in query receipts is not required.
The Search child receives manifest-owned profile coverage guidance even when
its request contains only the quoted identifiers. Those identifiers are anchors,
not a mandatory intersection: contacts need not be published on a source page.
Coherent cited candidates without a verified owner link stay uncertain; absence
of public contact details alone does not establish no-match. Namesakes remain
separate, and the host never substitutes a match or reuses an old report.
The sole research slot is charged before dispatch in the existing owner-encrypted
checkpoint CAS. Recovery cannot replay a consumed slot. Policy binding invalidates
older scored drafts without clearing the rolling paid-start budget. Legacy score
metadata/status are recognized only for migration and decoder compatibility;
the current pipeline neither calculates nor emits them. Discovery remains
owner-scoped, not arbitrary-person or private-account access.
Structured task output and Search grounding receipts form the editable card.
The report stays outside ordinary transcript persistence and automatic capture.
Selected statements use the existing PKM agents for exact internal preparation;
Save to Memory commits those selections without a second raw PKM review screen.
Edit remains beside the checkbox selection. Active sharing impact still requires
the existing explicit acknowledgment. Exact scopes and payloads are pinned for
uncertain/partial retries; fresh create-target guards prevent overwriting an
existing entity. Business identity fences apply
only when a proposed write touches an existing business record; ordinary sharing
fences still apply. Back closes Edit/Review before route navigation.
`ONE_PROFILE_RESEARCH_ENABLED` defaults off pending live quality evaluation;
see the [semantic declaration](../../../consent-protocol/docs/reference/backend-semantic-boundary.md).


## Runtime Registry

| Layer | Runtime id | Current role | Authority |
| --- | --- | --- | --- |
| Head agent | `agent_one` | Relationship layer, intent framing, specialist routing | `cap.one.invoke` for external task invocation only |
| Onboarding policy adjudicator | `agent_onboarding` | Validates One's typed semantic assessment against redacted journey and current-screen action state; keeps capability messaging and verified completion boundaries aligned; never a second semantic router | No tools, scopes, vault access, speaking authority, or standing authority |
| Legacy alias | `agent_orchestrator` | Compatibility package and manifest alias for One | Must resolve to One semantics |
| Finance specialist | `agent_kai` | Finance, portfolio, markets; RIA (advisor workspace) and Investor (personal investing) are its subagents. Finance and Investor carry read-only `get_market_quotes` and `get_ticker_news` (`hushh_mcp/one_adk/finance_market_tools.py`), which wrap the existing Kai fetchers and send providers the ticker symbol only; spending answers come from the device-computed `financial.derived_v1` summaries the browser places first in the memory packet | `agent.kai.analyze` plus finance PKM gates |
| Wallet specialist | `agent_wallet` | Wallet (payment cards) conversation over client-executed actions (`wallet.list`, `wallet.add`, `wallet.reveal`); an unconditional AgentTool child of One with no server-side tools, no PKM context injection, and no A2A transport. Card secrets live in the reserved `wallet` PKM domain and decrypt only in the owner's browser | `agent.wallet.manage` invocation only; information leaves the vault solely through owner-approved `attr.wallet.summary.*` / `attr.wallet.secrets.*` grants |
| Career (resume reader) | `agent_career` | Not on the roster and not a chat specialist. Agent One itself offers hussh careers in chat through client-executed actions: `careers.list_roles` (open roles from careers.hushh.ai) and `careers.apply` (tap-only confirmation card; applies with the resume saved in the owner's PKM). `agent_career` only parses resumes for the Career page. Both actions and the parse route are off unless `ONE_CAREER_ENABLED` | `cap.career.resume` invocation only; the resume leaves the device only on the owner's tap, to careers.hushh.ai, with a receipt recorded in PKM |
| Consent Center parent | `agent_nav` | Consent, scope review, vault friction, deletion, revocation; parent of Connections | `agent.nav.review` |
| Identity specialist | `agent_kyc` | KYC workflow state, approved disclosure formatter, structured PKM writeback | `agent.kyc.process` and approved optional scopes |
| Location specialist | `agent_location` | Trusted-people Location workflow | Exact location capability and information authority per flow |
| Connections subagent | `agent_connections` | Nav's trusted-connection graph specialist; the Connections UI owns private runtime configuration | Exact specialist and `attr.*` authority per hop; never receives provider credentials |
| Connected systems | `agent_connected_systems` | CRM and connected-system workflow planning | Exact specialist and `attr.*` authority per hop |
| Email specialist | `agent_email` | Owner metadata-only inbox reads behind One's default-off typed-chat lane; existing receipts and reviewed sending remain separate | Exact `cap.email.metadata.read` invocation bound to owner, task, call and expiry; no inherited Mail write authority |
| Documents specialist | `agent_documents` | Owner typed-chat metadata search and supported-file reading through the live Google Drive MCP grant, or answers from the limited selected library; no sharing tool | Exact `cap.documents.read` invocation and current owner token; the live path checks connection generation and Google grant, while the limited path checks selected-file authority |
| Files specialist | `agent_files` | Manifest-authored ADK `task` AgentTool for the private object library, with a dedicated `/one/files` workspace; available only on a dev owner pod with `POD_FILES_ENABLED`, not shared dispatch or external A2A | Owner-bound `files.read` / `files.manage`, current analysis consent and exclusions; revision-checked reversible organization |
| Memory Agent | `agent_personal_information` | Owner memory summaries plus consented information-slice workflows, reachable from One through `ask_memory_agent` | `cap.pkm.marketplace.view` plus exact per-hop information authority; PKM summaries retain the internal `pkm.read` gate |
| Information Marketplace | standalone product surface | Separate consent-first Marketplace routes and APIs remain available; its conversational specialist is the Memory Agent | Admitted to One's typed specialist roster; route-specific marketplace pages remain separate |
| World Model agents | `agent_memory_intent`, `agent_memory_segmentation`, `agent_memory_merge`, `agent_pkm_structure` | Semantic memory shaping | Must stay under vault/PKM consent and redaction boundaries |
| Hermes-local product leaf | Source Library Steward | Query, virtual organization, revision-pinned file management, synchronization, and mounted-target sharing | Exact local `hussh_one_sources` tools only; no terminal, generic filesystem, credentials, vault keys, provider APIs, shared memory, or delegation |

The PKM Structure manifest owns its instructions in both managed and direct-client
execution. New domain/path names may organize user-supplied facts under the
upstream intent/merge contract; they do not authorize fabrication, persistence,
or sharing. Structure response examples use the authored response contract version
1. The existing normalization step separately upgrades the persisted domain
contract to `DYNAMIC_DOMAIN_CONTRACT_VERSION`; these are not competing versions
of the same boundary. Prompt alignment alone does not prove extraction quality or
resolve a provider timeout.

`agent_one` and `agent_orchestrator` are not two product heads. The orchestrator path is a compatibility implementation namespace for One.

`agent_nav` is the Consent Center runtime; `consent.chat.turn` resolves to it
directly. There is no separate `agent_consent` product head or roster entry.
Nav composes its manifest-owned Consent child through AgentTool with scoped
reads and app-rendered revocation cards. A Connections child is supplied only for
One's selected Connections turn after exact task-bound first-party invocation
and database-confirmed owner admission. Every Connections tool rechecks that
owner token. This stricter outage behavior does not change Consent's existing
token-validation policy.

Connections exposes reads and proposals, never its legacy selection executor.
Exact proposal IDs return to One for the existing generated action confirmation;
ambiguous choices remain in One's conversation without mutation-bearing cards.
A consent-review grant does not authorize connection mutations. These branch
changes are not deployment acceptance; live performance failures remain in
[the migration baseline](./agent-chat-migration-baseline.md).

Authenticated Chat's registry-backed ADK MCP toolset now has read-only
credential adapters for curated Drive, Gmail, and Calendar registrations.
The shared public-HTTPS MCP transport bounds each provider response to 4 MiB
before SDK parsing; the separate catalog and model-result limits still apply.
Gmail's admitted schema and result are metadata-only; Calendar uses its
existing owner-specific read grant. Each native call rechecks the current
owner and grant, and application review remains separate from discovery.
An owner-checked `inspect_private_connectors` tool offers the existing in-chat
Connectors action when a private connector has no callable tools yet. It reads
only request-scoped vault configuration labels and setup states; a saved label
does not establish a live connection or execution authority.
The older `discover_workspace_tools` / `read_workspace_tool` entrypoints remain
model-facing compatibility paths until live provider parity is verified; they
are not a second credential authority. Source admission does not establish an
active curated registry row, Google Developer Preview access, or a successful
provider call. Do not report these reads as live solely from this wiring.

Typed Chat also carries the owner's Drive writes over the live (full `drive`)
grant, per the 2026-09-27 founder decision to expose Drive "like any other MCP"
(`hushh_mcp/one_adk/drive_write_tools.py`). `create_drive_file`,
`copy_drive_file`, `move_drive_file` and `comment_on_drive_file` run when called,
but may file only into a folder no one else can see, because filing into a
shared folder would share the file. `propose_drive_file_share` (any email, as
Viewer, Commenter or Editor) and `propose_drive_file_trash` only issue a
one-use `adk_chat` review in `one_action_directive_ledger`; Drive is called only
from `POST /api/one/drive/reviewed-actions/execute`, whose rebuilt terms must
match that review exactly. Every call keeps the transport's owner, grant and
connection-generation fence, and a same-turn Drive read still ends the turn
before any write.

Nav's public handle runs a fresh, bounded ADK session per turn. Nav and its
Consent AgentTool child use supported `chat` roots because ADK 2.9 Runner rejects
`single_turn` roots; this does not introduce shared owner history. One's intro
and search instructions are authored in One's manifest subagent entries.

Managed Private-Pod `One` text keeps ordinary Azure-native search on LOW reasoning and
requests low text verbosity for its answer. In Private-Pod chat (`Private Sandbox`
and `BYOC`), One may explicitly
set `google_search.finish_turn=true` when that isolated child's complete cited
answer fulfills the entire public request unchanged. This is One's semantic
decision, authored in its manifest; the host never classifies intent. Ordinary,
compound, private-information and action requests retain root synthesis.
The explicit short-answer choice uses compact LOW search context on a local
child/model copy. When the administrator policy declares `compact_public_search`,
that copy uses the admitted Azure GPT-5.4 mini deployment with NONE reasoning and
low verbosity. Ordinary/deeper searches keep their existing model and reasoning
budget. A matching required capability qualifies the exact compact
deployment with native citation receipts and synthetic public facts before UAT
promotion; the descriptor participates in policy generation and stale-binding
rejection. Receipt validation and native-call budgets remain unchanged.

The host admits the handoff only for the invocation's sole tool call, with fresh
grounding, current managed owner authority, no preceding answer, no pending
review, and an atomically empty queued-input inbox. Accepted queued input still
gets a model step; later input returns for the next turn. Stop and revocation
prevent publication. A separate One model-content event preserves the exact
answer and grounding in durable history and live AG-UI without duplication.
`one_delegated_search_answer_v1` identifies that event; content-free
`one.search_answer_delegated` telemetry records the saved synthesis call. This
explicit delegation removes a stage; it is never reported as a root model answer.
Task, native, standalone profile-research and non-managed search defaults stay
with their existing contracts. Rollback is the preceding application revision;
no alternate provider or factual-answer cache is introduced.

The separate `one_text_root` administrator descriptor selects only One's managed
chat root model. The original model still supplies the full specialist roster
and ordinary/deep Search. Tool declarations and authored instructions are not
pruned or routed by host keywords. Required qualification exercises the exact
root binding with the production tool inventory, a synthetic clock function
round trip, image/PDF facts, structured output and actual text streaming. Drive,
PWM, intro, task and other specialist model defaults retain their existing scope.
Eligible Search drafts can stream before terminal citation validation; final
publication and history still require the complete validated unchanged answer.
See the streaming guide for queue cutover, draft failure and cancellation rules.

## Wiring Modes

The current tree uses distinct mechanisms for local ADK children, process-local
specialist dispatch, and remote A2A entrypoints. These contracts do not form one
universal dispatch path.

Official A2A v1 Tasks remain a release gate. The contained One invocation preview
and the legacy Kai compatibility server are not advertised as official v1.

### In-process ADK AgentTool children

`one_adk/agent_tree.py` exposes local ADK children through `AgentTool`. One's
finance child is Kai, which composes RIA and Investor; Wallet is an unconditional
AgentTool child. Files is a bounded `task` child only when pod mode and
`POD_FILES_ENABLED` both admit it; its manifest limits availability to dev.
Nav composes its Consent child through AgentTool. These
children execute inside the ADK runtime and are not entries in the external
A2A scope map or `adk_bridge.dispatch` registry.

### Four-Tier ADK Prompt, SkillToolset, and Morphy-One A2UI v1.0

`One` runs a 4-tier progressive ADK 2.15 architecture inside Private Pods (`Private Sandbox` and `BYOC`):
1. **Tier 0 immutable cached root kernel (`~2,200-2,500` tokens):** Holds personal-agent identity, consent boundaries, Core Files harmony (`soul.md`, `identity.md`, `memory.md`, `style.md`), response craft, the abstract Connector Lifecycle Protocol, first-party Morphy-One Google A2UI v1.0 (`hussh.ai:morphy-one/v1` via `hushh_mcp/one_adk/morphy_a2ui_toolset.py` `send_a2ui_json_to_client`), and the L1 Skill menu.
2. **Progressive L2/L3 `OneSkillToolset` (`hushh_mcp/one_adk/skill_toolset.py`):** Loads domain, connector, and voice/app-action playbooks from `consent-protocol/hushh_mcp/agents/one/skills/` on demand without mutating `llm_request.config.tools` mid-turn (pre-attaching only `app-navigation-and-voice-gateway` on Live Audio).
3. **Tier 3 volatile tail:** Injects live Core Files, active route context, mirror facts, and turn clock after the cached Tier 0 prefix, invalidating caches immediately when Core Files change.

### Scope-gated A2A specialists (external entrypoints)

`SPECIALIST_A2A_SCOPE_MAP` validates caller scopes at external A2A boundaries.
It contains five identifiers; it is not a registration table for One's
in-process specialists.

| Agent id | Required scope |
| --- | --- |
| `agent_one` | `cap.one.invoke` |
| `agent_kai` | `agent.kai.analyze` |
| `agent_nav` | `agent.nav.review` |
| `agent_kyc` | `agent.kyc.process` |
| `agent_personal_information` | `cap.pkm.marketplace.view` |

`agent_personal_information` also applies its exact per-hop information authority;
PKM summary reads retain the internal `pkm.read` gate. The scope map establishes
only invocation admission. It does not register a network service or grant
information access by itself.

### In-process dispatch registry

`agent_documents` is also registered through `ask_documents_agent` for typed chat.
It preserves One's conversation and uses the shared external-read tool barrier and
redacted durable receipts. The manifest-owned `agent_documents_interpreter` has no
tools and returns `DocumentAnswer` (answer plus exact source refs). Validators reject
invented citations, oversized information, changed selection/generation, and provider denial;
they do not infer statement coverage. Live two-account selected-file acceptance is
required before promotion. This is implemented source, not deployed UAT evidence.

Live Drive relevance is a declared semantic stage (per
`consent-protocol/docs/reference/backend-semantic-boundary.md`):

| Declaration | Value |
| --- | --- |
| Owning agent | `agent_documents`, gene `agent_documents_live_select` |
| Manifest | `consent-protocol/hushh_mcp/agents/documents/agent.yaml` |
| Output contracts | `CandidateSelection{selected}`: opaque refs `c1`..`cN` into the found files, at most 8, best first. `DocumentAnswer.none_relevant`: an explicit, uncited negative from `agent_documents_interpreter`. |
| Validator rules | The gene sees only ref, title, file type and modified/created day, never file ids or links. Every ref must be one that was offered; duplicates are dropped in the gene's order; more than 8 is rejected. A selector failure or invented ref fails closed to `unavailable` (question lane: released as `drive_query_unavailable`; file-request lane: `preparation_unavailable`), never to the unfiltered list. An empty selection is an honest no-match (`input_required`, or `no_relevant_files` for a file request). `none_relevant` requires no `source_refs`. When the selector is not asked (exact title already resolved, metadata-only listing, file-activity window), the skip is recorded as `selection.stage` in the turn outcome and, for file requests, in the sealed review coverage. |
| Live eval before promotion | `consent-protocol/scripts/eval_drive_candidate_selection.py` (opt-in, `DRIVE_SELECT_EVAL_LIVE=1`, precision and recall only). |

Files the live reader could not read are reported with one allowlisted reason
(`encrypted_document`, `file_too_large`, `unsupported_format`,
`no_extractable_text`, `source_unavailable`). The interpreter receives only
counts by reason (`retrieved_documents.not_read`), never names, because its
answer can reach a connection; a connection's answer adds only the count. The
host names the files and reasons for the owner alone, and the owner-private
file-request suggestions prompt may list them as gaps. The conflicting-values
and per-item rules in the interpreter instruction are model behaviour and need
the live eval before promotion.

The default `adk_bridge/__init__.py` process-local dispatch registration includes `agent_documents`,
`agent_location`, `agent_email`, `agent_nav`, and `agent_personal_information`.
An owner-bound Private Pod additionally registers Connections and Connected Systems
for its own turn; there is no Shared Hub `One` chat runtime (`owner_placement_guard.py`
refuses Hub chat for pod/sandbox/unplaced accounts with `409 AGENT_PRIVATE_RUNTIME_REQUIRED`).
Memory is reached through `ask_memory_agent`; Marketplace pages remain standalone
product surfaces. The same Memory specialist reads recorded commerce metadata
through its authority-selected port: earnings, readiness, and bounded purchase,
sale and transaction pages. One keeps consent actions and usable-access checks
with their existing authorities; consent request lists do not establish payment.
Owner approval, reserved funds, scheduled activation, current access, mature
earnings, transfers and bank payouts remain separate states. Conversation tools
cannot fund, purchase, withdraw, refund or prepare paid exports. Control-plane source changes alone do not update an owner's installed private-pod software.
Email's `ask_email_agent` path admits only owner-authorized
typed-chat metadata reads when the Mail read flag and UAT rollout admission both allow
them. It preserves One's conversation and permits only `list_recent` (the newest
INBOX page, "my last N emails"), `list_needs_reply`, `search_inbox`, and the body
reads `read_message` / `read_thread` (size-capped text seen only by the tool-less
interpreter), each scoped to `inbox`, `sent` or `anywhere` and returning an `unread`
flag. High-level receipt and purchase trends use the aggregate observations in
the supplied Soul.md. New Radar scans save only these observations, never
individual transactions. Receipt lists, spending totals and overdue or due
payments use One's on-device receipt functions; a receipts request that reaches
the Email agent returns `receipt_functions_required` without reading mail, and
One answers with those functions in the same turn. A request to find emails
that mention receipts stays `search_inbox`. See the "Email receipt requests
handed back to One's receipt functions" declaration in
[Backend Semantic Boundary](../../../consent-protocol/docs/reference/backend-semantic-boundary.md).
Reviewed mailbox changes (archive, labels, read state, Trash) go through One's
`propose_gmail_mailbox_change` card, never through this read path. After a read, only exact-call-reviewed MCP tools, One's
`suggest_follow_ups` (which reads and changes nothing), and One's
client-only editable Gmail draft remain callable in the same invocation; the
draft cannot run in the original parallel read batch and cannot send. When the
Email agent hands a receipts request back, the barrier stays and that invocation
also admits only One's device receipt functions and `get_current_time`, never in
the original read batch. Its
interpreter has no tools; durable tool history contains a redacted receipt,
not mailbox metadata or draft fields. Reviewed sending and receipt sync are
not admitted through this lane. Connected Systems remains
authority-ingress-only. Connections is reached through Nav; its separate legacy
mutation adapter retains its full information/action authority gate. There is no
separate Gmail specialist roster entry.

Finance has a dedicated A2A server in `adk_bridge/finance_agent.py`. KYC is manifest/service-backed through One Email KYC and approved disclosure formatting; it is scope-gated but not an in-process dispatch handler today.

The external scope map and in-process dispatch registry intentionally contain
different agents. A listed A2A scope does not prove that the agent is registered
for local dispatch, and a local dispatch handler does not imply an external A2A
endpoint; not every scope-gated specialist is registered in the in-process dispatch table.

### Smart follow-ups

In typed chat One ends an answer that leaves a real choice with one last line,
`[[next: first choice | second choice]]`. `closing_line.py` takes the line out of the
words before they stream or save, and makes the `suggest_follow_ups` call from it. The
model may also make that call itself. `[[connect: gmail]]` works the same way for an account
this turn found missing: it opens that account's Connect card, and no other account's. The tool validates two to four steps and sets ADK
`skip_summarization`, so the turn costs no second model call. It ends the turn only beside
other presentation calls in a response that already carries answer text; otherwise it
returns `ignored` and the model continues as usual. A step is offered only when One can
finish it on the next turn, so it never asks for a link or an account One cannot open.

`calendar_free_slots` builds its own steps from the times it found, each naming only the
guests it settled. One's own choice wins, and a later card that needs the owner's tap clears
them.

The browser shows the steps as buttons under the latest answer only, live and in a
reopened chat. A tap sends the step's words as a normal typed turn, so the approval policy
decides what happens next. Steps never press a card's own button, and a step that names an
email address is dropped.

| Declaration | Value |
| --- | --- |
| Owning agent | `agent_one` (typed-chat instruction added at runtime by `follow_up_instruction`) |
| Manifest | `consent-protocol/hushh_mcp/agents/one/agent.yaml` (tool `suggest_follow_ups`) |
| Output contract | `{"status": "shown", "suggestions": [labels], "nextActions": [{label, prompt, kind}]}`, or `ignored` / `unavailable` with no buttons |
| Validator rules | Single-line labels of at most 80 characters, distinct, first four kept; fewer than two valid is `ignored`. Nothing is rewritten. |
| Live eval before promotion | How often and how well One suggests on `gemini-3.6-flash` is model behaviour; it needs a live sample before it is described as tuned. The one-call contract is proven offline in `consent-protocol/tests/test_one_follow_up_suggestions.py` and `consent-protocol/tests/test_one_closing_line.py`. |

### A Drive file linked in an email

An email One read may link to a Google file while Drive is not connected. The Email agent
returns the links of the emails its answer cites, and `drive_links.py` keeps a link only when
it has the exact address of one Google Doc, Sheet, Slides or Drive file. One then sees
`drive_links_detected` and `drive_connected`, and may end its answer with one short offer and
the ordinary Connect card. The next steps stay beside the card, because the email is already
answered. `drive_offer.py` decides whether the card may appear:

- When the owner asked only about mail, an email with no such link cannot bring the card up.
- Once a chat has shown a Drive card, no later email brings up another. A request for Drive
  still opens one.
- After the owner connects from that card, the same chat reads the offered file, once.

`read_google_drive` allows 20 reads a minute in one chat and 60 for one person, waits at most
8 seconds, runs three at a time and returns at most 80,000 characters. A read that fails says
that the file was not read. Email addresses in file details are hidden, and in the text of a
file that an email linked to. Only file ids are kept, in the chat's private state.

This runs in typed chat on a Private Pod. Folders, forms, redirect links and links that need
a resource key are not offered. Proof: `consent-protocol/tests/services/test_drive_links.py`,
`consent-protocol/tests/test_one_drive_offer.py` and
`consent-protocol/tests/test_one_drive_read_limits.py`.

### One look at the day

"How can you help me today?" is answered by `read_my_day`
(`consent-protocol/hushh_mcp/one_adk/day_brief.py`), one read-only tool on `agent_one`. It
reads every connected calendar, every connected mailbox and the open tasks together, each
with its own time limit and its own owner check. A source that fails is returned as
`not_checked` and one that is absent as `not_connected`, never as empty. Overlaps, declined
invitations and waiting replies are computed facts. The order of urgency is the model's. No
email address is returned, and the tool is not on the background-turn allow-list. Proof:
`consent-protocol/tests/test_one_day_brief.py`.

### Hermes-local bounded product leaf

The Source Library Steward is composed inside `hushh-one-hermes`, below the
local One parent. It is not authored in the Research `AgentManifestV2`
registry, advertised as an A2A service, admitted to hosted MCP, or represented
by an `attr.source_library.*` scope. The parent may delegate a bounded source
task, but the leaf receives only its dedicated toolset and bounded untrusted
source text. Deterministic services, rather than the model, perform an approved mutation
after revision and containment revalidation.

The mounted provider file remains the authoritative blob. Private encrypted PKM
holds semantic/control memory, and profile-scoped SQLite is a rebuildable
mapping and operations plane. Sharing publishes a pinned file or reviewed
knowledge artifact through an owner-bound mounted target; it never shares the
PKM capability boundary or claims provider ACL administration.

## Execution Stack

1. Talk to One submits a bounded transcription to `/api/one/agent-chat/proposals`, where the restricted Location brain assesses commands. Typed Agent Chat uses the text ADK root in `hushh_mcp/one_adk/agent_tree.py`; both receive bounded current app state.
2. The text root selects its declared tools and specialists within the ADK turn. The maintained `/api/one/voice/*` Live adapter has a separate flag and transport contract; the retired `/api/one/adk/*` path does not execute. See [One Voice Runtime Architecture](./one-voice-runtime-architecture.md) for those entrypoints.
3. Local AgentTool children stay within the admitted ADK turn. The existing dispatch adapter builds its compatibility `A2ATask` from governed session state (user id + consent token from the `app_context` frame) and fails closed without it; this envelope does not establish a remote A2A transport.
4. A2A entry points validate the caller token against `SPECIALIST_A2A_SCOPE_MAP`.
5. Tools expose callable surfaces and re-check their own scope.
6. Operons hold business logic. Pure operons avoid side effects; impure operons validate consent before network, LLM, or storage work.
7. Services are the only persistence layer and own encrypted PKM, vault, audit, and external integration storage.

See [One Voice Runtime Architecture](./one-voice-runtime-architecture.md) for the wire protocol, directive channel, and consent boundary details.

## Authority Cascade

One may delegate; it does not widen authority.

1. External MCP agents use explicit consent plus encrypted scoped exports. Hosted MCP returns ciphertext and wrapped export-key metadata, not plaintext user information.
2. The contained external invocation preview uses `X-Consent-Token` scoped `cap.one.invoke`; this is not official A2A v1 and grants no information access.
3. Specialist A2A uses `SPECIALIST_A2A_SCOPE_MAP` and must validate the least-privilege specialist scope.
4. TrustLinks are signed delegation proofs. They are not consent tokens, vault keys, or encrypted exports.
5. First-party compatibility routes may still carry `VAULT_OWNER` to internal specialists, but external, vendor, process, or network specialists should receive attenuated specialist tokens or encrypted scoped exports instead.

## Engineering Subagent Boundary (`.agents/subagents/`)

Repository engineering subagents (`.agents/subagents/*.md`) are read-only evidence lanes, not app runtime agents. They inspect code, docs, tests, and contracts; they do not become `agent_one`, Kai, Nav, KYC, or operons.

Use the repo-scoped subagent budget from [Coding Agent MCP](../../operations/coding-agent-mcp.md): hardware-elastic concurrency scaling with verified host slots (using `max_threads = 6` and `max_warm_specialists = 2` only as constrained-host fallback defaults when host capacity is unverified), `max_depth = 6` under N-level monotonic `Carbon -> Neon -> Hydrogen` lattice decay, one reserved recovery slot, and two read-only evidence lanes as the CLI fallback when host capacity is unverified.

Structural maintenance follows the generated
[Runtime Topology Maintenance](../runtime-topology-maintenance.md)
index and its deterministic coverage profiles. Profiles select existing
engineering evidence lanes for One, finance, privacy/connections, or
information/identity changes; they do not create a persona-triggered runtime
agent, receive user information, or gain action authority.

## Change Contract

When adding or changing a runtime agent, update these surfaces together:

1. Agent manifest and system instruction under `consent-protocol/hushh_mcp/agents`.
2. Registration and authority for the selected execution path: AgentTool, local dispatch, or external A2A. An AgentTool child alone needs neither a dispatch entry nor an A2A scope-map entry.
3. Tool and operon docs if the execution boundary changes.
4. Consent scope catalog and agent delegation boundary if authority changes.
5. Voice/action gateway metadata when One Voice can invoke or mention the specialist.
6. Route, cache, and native surface maps when the specialist changes reachable UI.
7. Focused tests for manifest loading, the selected routing/transport, and privacy boundaries; A2A and dispatch checks apply only when those paths are exposed.

### Card requests between connections

A connected person's profile offers **Request cards**. The requester unlocks
Wallet and confirms **Send request**; this establishes the existing receiving
key and creates a metadata-only, seven-day request. The recipient receives an
independent Feed notification and a Messages entry. Later messages do not fold
away the request.

Opening the request authenticates its participants. The owner chooses a saved
payment card or Agent One Profile, selects a duration, and confirms **Share card**.
The existing grant transaction binds the sole recipient to the requester, sends
the encrypted response, and records fulfillment atomically. Existing verification,
Trusted Circle, expiry, card removal and revoke rules continue to govern access.
Requesting grants no access and exposes no card inventory or credentials.
The owner may decline; the requester may withdraw. Expired or deleted requests
cannot be fulfilled. Retrying the same confirmed response cannot create another
grant. Back closes the review and clears its query before leaving Wallet.

Migration 351 must precede enabling this request flow. Request metadata stays
outside Live Memory and is removed for either participant on account reset or
erasure. Expiration ends eligibility; request history has no scheduled purge.
Rollback deliberately refuses nonempty request history.

## References

- [One Voice Runtime Architecture](./one-voice-runtime-architecture.md)
- [One Voice Kai Compatibility Runtime](./one-voice-kai-compatibility-runtime.md)
- [Agent Delegation Boundary](../identity/agent-delegation-boundary.md)
- [Agent Development](../../../consent-protocol/docs/reference/agent-development.md)
- [Kai Agents](../../../consent-protocol/docs/reference/finance-agents.md)
