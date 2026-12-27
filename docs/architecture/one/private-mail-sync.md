# Private Mail synchronization

Status: current source for Overview and Follow-ups in a private agent. Receipts and Recurring keep their
own contracts. Calendar follow-ups keep [their hub contract](calendar-email-followups.md).

The private agent reads the last 7 days of a newly connected mailbox once. After that, ordinary
visits check Gmail history for changes. An owner can request older mail separately. A mailbox with an
existing window keeps it across restarts and a verified reconnect to the same account.

## Where each kind of state lives

| State | Location | Written by | Lifetime |
| --- | --- | --- | --- |
| Message bodies, snippets, attachments | Nowhere. Read into memory for one model call, or for the receipt rules. | none | the call |
| Scan checkpoint and Gmail `historyId` | Sealed object `projections/mail-sync-v1.bin` beside the pod commit log, one entry per mailbox | the pod, with each page it finishes | until the mailbox is disconnected, the owner or model changes, or the pod is erased |
| Assessed-conversation ledger: a signature of the exact messages, the verified findings, an opaque sealed source id and a short verified quote | Same object | the pod | an open action never expires by age; a passing update shows for 14 days; a conversation with nothing open is forgotten oldest first only if the object nears its 24 MiB bound |
| What the receipt rules read in each receipt email: shop, sender, subject, amount, time, order numbers and Gmail ids, never body text | Sealed object `projections/mail-receipts-v1.bin`, one entry per mailbox | the pod, as receipts are added up | until the mailbox is disconnected or the pod is erased. The next time receipts are added up, emails older than about 13 months are dropped, and all of it when the rules changed |
| Tasks and Follow-ups obligations | Client-encrypted PKM domain `one_todos` (the canonical Tasks backbone) | the owner's unlocked app, on the owner's action | until the owner removes them |
| Long-term facts from mail | The existing owner-confirmed `propose_pkm_fact` path | the owner | unchanged |

The synchronization worker writes findings only to the sealed projection. The unlocked Tasks
client owns promotion and edits in PKM. A lost projection requires another assessment pass. Saved
Tasks remain in PKM.

The object is sealed with the pod's log key, bound to the owner and the mailbox (credential and Google
account), written with a compare-and-swap, and refused whenever the pod log is fenced or erased. Crypto
erasure closes its slot like the other projections. A disconnect removes only that mailbox's entry.

## How a run goes

1. **Saved picture first.** If anything was saved, the first frame is that picture. Gmail has not been asked.
2. **First scan.** Gmail pages (100 messages, newest first, only mail from the last 7 days, Spam,
   Trash, drafts and the promotions, social and forums categories left out) are read in order. Each
   conversation's exact messages come from one `threads.get` in `minimal` format, so no body is fetched
   for a conversation that is already known. The checkpoint (page token, fixed date bounds, the
   `historyId` read just before the listing began) moves forward only in the same write that saves the
   page's findings, so a crash can repeat a page and can never skip one. A recent reply can include
   context from an older thread. The final page stores `initial_bootstrap_completed` with the history
   position, including for an empty mailbox. A verified older checkpoint already has this status.
3. **Bounded requests.** One request works for about 35 seconds, saves, and says `scan.paused`. The app
   asks again at once. Any replica of the pod resumes from the saved place. A transient failure keeps
   the page token. An explicit rejection of the token replays the same listing from its original
   bounds and baseline, skipping unchanged conversations. A pending page keeps `may_be_partial` true.
4. **Changes.** Once the mailbox has been read, a run reads `users.history.list` from the saved
   `historyId` (added, deleted and label changes), looks at the conversations named, and moves the
   position only after every page of it was assessed and saved.
5. **Expired position.** Gmail answers 404 when it no longer holds the position. The run first looks
   again at everything the owner can see (an open action, a current update, a finding waiting to be
   verified), because a deletion or a label change leaves no new message for a listing to find. It
   then reads from the later of the saved position minus one day and the start of the mailbox's
   current recovery window. Any skipped interval is reported in `coverage.uncovered_gaps` with
   `from` and `to` in UTC epoch seconds. A finished recovery can still have partial coverage.
6. **Ask after the listing.** By default nothing is asked until Gmail has listed the whole window.
   The same mail then goes to three requests made together, one each for what needs the owner,
   reminders and updates (at most 400 messages; the rest waits and is counted as not read). Their
   answers are checked and saved as one, and if one fails none is saved. New mail is read the same
   way in groups. `MAIL_OVERVIEW_AI_REQUESTS=1` asks for all sections in one answer instead. Rules
   do not answer for the model here. Steps 7 and 8 describe the batches used with
   `MAIL_ONE_REQUEST_ENABLED=false`; quotes are verified the same way in both.
7. **Rules first.** Automated mail that plain rules fully understand is settled without the model
   (`mail_rules.py`). Everything else goes to the model. The first scan never lists promotions, social
   and forums mail. Later changes can bring it in, and then it goes to the model only when it holds a
   word that may need the owner, a day still to come, or a language the rules cannot read.
8. **Model use.** Conversations are packed into calls of at most 16 messages (the first message and
   the newest seven of a long conversation). The model decides relevance, urgency, commitments and
   whether a request was really answered. Code verifies every quote against the message it names,
   builds the opaque source ids and decides what is saved. A finding that cannot be verified is
   assessed again after six hours, three times at most, until its conversation changes.
9. **Closing Mail.** Answers that already came back are saved when the screen closes, within ten
   seconds.

## Background updates and older history

The unlocked Mail session requests an owner-scoped, non-streaming `brief` with `summary_only: true`.
It checks the account and current grant and returns the precomputed Overview count, coverage and
last sync time from the sealed projection. This read does not call Gmail or the model. The local
encrypted copy and the live stream can each render without waiting for the summary.

New mailboxes start with 7 days. After setup the owner can change the lookback from Overview.
The private streaming `brief` accepts `history_days` (7, 30, 90, 180 or 365) or a custom
`history_since` in UTC epoch seconds. All Mail sends the choice separately to each readable
connected mailbox. Each grant is checked independently. Narrowing the range stops pending older
reads and preserves previous findings. The new range also bounds recovery after a lost history cursor.
Earlier clients can still use `extend_since` for one backfill without changing the recovery window.

A separate checkpoint holds the older interval and page token. Each continuation checks live
history first and consumes at most one older page. A repeated request skips ranges already covered.
`covered_since` identifies the earliest covered boundary and `extending_since` the pending target.
The sync indicator requires a confirmed check for every displayed mailbox. An unfinished page,
a failed save or a gap prevents `coverage.sync_complete`. An unverified finding keeps
`coverage.may_be_partial` true even when Gmail synchronization has finished.

Confirmed Gmail connections arm a watch for their own account slot. Background notification work
carries only identifiers tied to the current grant. An authorized read can settle IDs it received
after saving the assessment. Renewing after a grant change clears obsolete work and restarts any
unfinished page at the last committed cursor. A failed watch does not suppress other accounts.

## Invalidation and limits

When the assessment version, the Overview output schema or the owner's model (provider, model and
transport, which survive a restart; the pod's in-process selection counter does not) changes, nothing
the owner can see is dropped. Every saved finding stays on screen while the saved window is read again under
the new rules, each conversation replacing its finding as it is assessed. What the owner can see that those
days do not reach is looked at too, so an old open action is assessed again and never dropped; what is
left is forgotten at the end. A different Google account under the same grant starts empty. A
selection that changes during a run saves nothing from that run.

The object is bounded at 24 MiB. Quiet conversations are forgotten oldest first to make it fit. An open
action is never given up: if even the open ones do not fit, the previous object is left as it is, the
run goes on from memory, and the frame says `scan.stored: false`.

## Follow-ups

An unlocked Tasks client may promote a complete Overview result only after
the specialist identifies a high-confidence, important or urgent commitment.
The pod reopens the exact source and validates the quoted text, direction and
counterparty. Existing, completed and dismissed identities prevent replay.
Ambiguous mail, bulk senders, copied recipients and partial assessments stay
off the automatic board. The owner can still track a conversation directly.

A verified prerequisite changes the next actor to the owner. A renewed promise
keeps the item waiting. A completed request with another ask closes the original
and adds the new request in one revision-checked Tasks write. Each transition
keeps its source. The sender, account and grant must still match at delivery.

A tracked promise is checked by reading its thread. The model is asked only when replies from the
promised sender exist (automatic replies, drafts, Spam and Trash are not replies), and the same
unresolved replies are not judged again until another reply, a changed attachment or a different model
choice arrives. A reply completes the obligation only when its quote is found once outside quoted text and
signatures and, for a promised file, the file is attached and is the promised document. A file that
cannot be read here (a type it does not read, too long, no reader reachable) does not complete it. The
check reports it as arrived, the Task stays open in To Do with its reminders, and only the owner's
confirmation after opening the file completes it, cancelling the scheduled email first. A file that was
read and is not the document, a partial reply, an automatic reply and a bounce leave it open. The
obligation key and the source stay bound to the mailbox, so another mailbox cannot settle it.

## Dependencies this does not remove

- **Closed-app monitoring.** The session warms on unlock and rechecks once a minute while Mail is visible.
  Running it with the app closed needs the scheduled-capability path: an owner authorization window,
  the durable owner model identity, and a capability like `agent_email.send_followup.v1`. The pod tick
  holds no model credential, so a model is not called from the Gmail doorbell. That is not built here.
- **Context caching and pooled runners.** Every Email gene call builds its own session and runner. A shared
  pool and a prompt cache belong to the ADK runtime that Receipts also uses, so they are not changed here.
  The ledger removes the repeated calls instead.
- **Shared hosting.** The shared Overview reads a bounded list through its own hub route. Its
  owner may change `history_days` to 7, 30 or 90 for the verified connected account. The connection
  row holds that preference. A listing with more messages stays incomplete. Tracked follow-ups
  still need a private agent.

Code: `consent-protocol/hushh_mcp/services/private_mail_brief_batches.py` (the run),
`pod_mail_sync_state.py` (the sealed state), `mail_overview.py` (`scan_page`, `thread_states`,
`history_page`), `pod_mail_followups.py` (checks).
