# Private Mail synchronization

Status: current source for Overview and Follow-ups in a private agent. Receipts and Recurring keep their
own contracts. Calendar follow-ups keep [their hub contract](calendar-email-followups.md).

The private agent reads the owner's whole mailbox once, then only what changed. It never scans the
mailbox again to find out what is new, and it asks the model only about a conversation that is new or
whose messages changed.

## Where each kind of state lives

| State | Location | Written by | Lifetime |
| --- | --- | --- | --- |
| Message bodies, snippets, headers, attachments | Nowhere. Read into memory for one model call. | none | the call |
| Scan checkpoint and Gmail `historyId` | Sealed object `projections/mail-sync-v1.bin` beside the pod commit log, one entry per mailbox | the pod, with each page it finishes | until the mailbox is disconnected, the owner or model changes, or the pod is erased |
| Assessed-conversation ledger: a signature of the exact messages, the verified findings, an opaque sealed source id and a short verified quote | Same object | the pod | an open action never expires by age; a passing update shows for 14 days; a conversation with nothing open is forgotten oldest first only if the object nears its 24 MiB bound |
| Tasks and Follow-ups obligations | Client-encrypted PKM domain `one_todos` (the canonical Tasks backbone) | the owner's unlocked app, on the owner's action | until the owner removes them |
| Long-term facts from mail | The existing owner-confirmed `propose_pkm_fact` path | the owner | unchanged |

Nothing here is written to PKM and no PKM behaviour changed. A finding becomes a Task only when the
owner acts on it. The sync object is a rebuildable cache: losing it costs one assessment pass and never
an item the owner saved.

The object is sealed with the pod's log key, bound to the owner and the mailbox (credential and Google
account), written with a compare-and-swap, and refused whenever the pod log is fenced or erased. Crypto
erasure closes its slot like the other projections. A disconnect removes only that mailbox's entry.

## How a run goes

1. **Saved picture first.** If anything was saved, the first frame is that picture. Gmail has not been asked.
2. **First scan.** Gmail pages (100 messages, newest first, Spam, Trash, drafts and the promotions, social
   and forums categories left out) are read in order. Each conversation's exact messages come from one
   `threads.get` in `minimal` format, so no body is fetched for a conversation that is already known.
   The checkpoint (page token, the date reached, the `historyId` read just before the listing began) moves
   forward only in the same write that saves the page's findings, so a crash can repeat a page and can
   never skip one.
3. **Bounded requests.** One request works for about 35 seconds, saves, and says `scan.paused`. The app
   asks again at once. Any replica of the pod resumes from the saved place. A page token Gmail stops
   honouring is replaced by a date bound from the oldest message reached.
4. **Changes.** Once the mailbox has been read, a run reads `users.history.list` from the saved
   `historyId` (added, deleted and label changes), looks at the conversations named, and moves the
   position only after every page of it was assessed and saved.
5. **Expired position.** Gmail answers 404 when it no longer holds the position. The run first
   looks again at conversations that carry an open action, then reads mail since the last complete
   point less one day. Saved conversations make that cheap.
6. **Model use.** Conversations are packed into calls of at most 12 messages (the first message and
   the newest seven of a long conversation). The model decides relevance, urgency, commitments and
   whether a request was really answered. Code verifies every quote against the message it names,
   builds the opaque source ids and decides what is saved. A finding that cannot be verified is
   assessed again after six hours, not on every check.

## Invalidation

A saved finding is dropped and assessed again when the assessment version or the Overview output schema
changes, when the owner's model choice changes, or when the mailbox behind the grant is a different
Google account. A selection that changes during a run saves nothing from that run.

## Follow-ups

A tracked promise is checked by reading its thread. The model is asked only when replies from the
promised sender exist (automatic replies, drafts, Spam and Trash are not replies), and the same
unresolved replies are not judged again until another reply, a changed attachment or a different model
choice arrives. A reply completes the obligation only when its quote is found once outside quoted text and
signatures and, for a promised file, the file is attached and, where it can be read, is the promised
document. A file that cannot be read still completes it, marked for the owner to check. The
obligation key and the source stay bound to the mailbox, so another mailbox cannot settle it.

## Dependencies this does not remove

- **Closed-app monitoring.** The sync runs when the owner opens Mail and every two minutes while it is open.
  Running it with the app closed needs the scheduled-capability path: an owner authorization window,
  the durable owner model identity, and a capability like `agent_email.send_followup.v1`. The pod tick
  holds no model credential, so a model is not called from the Gmail doorbell. That is not built here.
- **Context caching and pooled runners.** Every Email gene call builds its own session and runner. A shared
  pool and a prompt cache belong to the ADK runtime that Receipts also uses, so they are not changed here.
  The ledger removes the repeated calls instead.
- **Shared hosting.** No Shared Hub content route exists or is added for these. A shared owner is pointed
  to Hosting settings, which is where the owner moves to a private agent.

Code: `consent-protocol/hushh_mcp/services/private_mail_brief_batches.py` (the run),
`pod_mail_sync_state.py` (the sealed state), `mail_overview.py` (`scan_page`, `thread_states`,
`history_page`), `pod_mail_followups.py` (checks).
