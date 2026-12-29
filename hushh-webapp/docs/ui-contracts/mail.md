# Mail Subagent Product UI Contract

Status: Mail workspace revision on dev, December 2026.
Classification: `canonical`. This is the Mail product interaction contract;
executable route, consent, provider, agent, schema and storage owners retain
authority. Values describe source behavior, not measurements of a deployed
account or physical device.

## Current Mail workspace

This section supersedes earlier descriptions of the connected Mail tabs and their
controls. The shared top bar holds the tabs and the account on screen. Each panel immediately
mounts its title using the current unlocked mailbox. Headings use
16px, secondary titles 14px and metadata 12px. Touch controls reserve at least
44px of height. Larger onboarding and standalone KYC page titles keep their own
scale.
Only the Overview has the illustrated banner. It is 96px tall with one art size at a given width and has
three slots: a title, one action and an optional chip. A title wraps to two lines
and then shortens; `mail-hero.layout.spec.ts` measures it.
An X in its corner hides it, remembered on the device. The Overview then keeps
**Review emails** and the history control on one line, and
**Show banner** at the end of the Overview brings it back.
The other tabs say the same things on one plain 44px line: the title, when it was checked, and
**Check for new mail**. Follow-ups says how many wait on someone else.
No tab in the bottom bar is marked in Mail, because Mail has none there.
The page starts 12px below the tabs, so its first line is never cut off; `mail-inbox.layout.spec.ts` checks that. When the notifications notice
shows above Mail, the page starts below it instead; `mail-notice.layout.spec.ts` checks that.

- Overview starts at seven days for new connections. The history control sits on
  the right of the banner. A green dot confirms the mailbox sync. Pending analysis
  has its own status. The shared service offers 7, 30 and 90 days. Private Mail
  also offers 180 days, 365 days and a custom start date. Shortening the window
  preserves existing findings.
- Three tabs in the top bar hold Mail: **Overview**, **Inbox** and **Follow-ups**. There
  is no sidebar. Mail opens on the Overview.
- The title comes first in every tab. Only the Inbox has a row of controls, 12px under
  its title: the list menu, search, **Select** and **Compose**.
  The menu and Select are icons with a name for a screen reader and a tooltip.
  All are 44px tall. On a phone Compose floats 12px above the bottom bars, measured, and a list ends clear of it.
- The list menu shows the open list's icon and offers **Main**, **Receipts**,
  **Sent** and **Drafts**, each with an icon and its name. **Main** is
  everything in the Inbox, and the Inbox tab opens it. The title names any other list.
- The menu counts unread mail and saved drafts. The open list
  has a check, so color is not the only sign, and a screen reader says each count in full.
  Under the lists it has a switch for each mailbox, with several, and **Compact view**. Switches leave it open.
- In private Mail the top bar names the account beside the profile picture on every tab, with one mailbox too
  (**Personal**, **Work, Personal** or **All mailboxes**). With several, it opens the same switches under **Show mail from**, each with its address below the name. Any mix can be
  on and one always is. **Add account** is under them while fewer than three are connected. Mail follows each switch at once and the menu stays open. What was already read
  is not asked for again. A long address is shortened before the @. The Inbox's menu button is blue while one is off.
- A mailbox is called **Personal** at gmail.com or googlemail.com and **Work** anywhere else. A second one alike
  adds its domain, or the part before the @ when the domain is the same too (**Work · example.com**). The owner can
  rename one in **Manage mailboxes**, up to 24 characters. Another mailbox's name is refused, and an empty one goes
  back to the starting name. Names are kept by address in the sealed Tasks domain, beside the Overview's decisions, so
  they follow the owner between devices and stay when a mailbox is connected again. A sealed copy on the
  device shows them at once. Rows show the name. The whole address is beside it in From, Track, sign in, disconnect
  and delete. With one mailbox only the top bar and **Manage mailboxes** use the name.
- The month's total in **Receipts** has **View recurring costs** above **See what’s counted**. Each opens a
  window, so the emails stay right under the total. The total says **Some receipts weren’t read.** when
  that is so. With receipts that are not in the sum the button says **See why 3 aren’t counted**, and they come first
  in its window. A month with only those says **3 receipts, none counted**, never that there is nothing. **No payments**
  is said only when every email of the month and every added cost was read. Until then it says **None counted yet**.
- **Recurring costs** lists payments that repeat at one shop, found by fixed rules in the past year of
  receipts, with no AI call. An arrow and the difference say when a payment went up. The color changes
  above 20% over its usual amount, and those come first. A payment opens its past payments and **Not
  recurring**, which moves it to a **Not recurring** list under the others with **Undo**. One lists the same payments in private
  chat. A next date is an estimate. Nothing is paid or cancelled here.
- **Add a cost** in the same window keeps a payment that sends no receipt. It counts in the total once its day has
  come, on its own line in the window behind the total. A receipt for the same payment is counted instead of it. When only the
  amount matches, **Same payment** or **Count both** is asked, and it is not counted until then. A change or a removal
  leaves earlier months as they were.
- A recurring payment has **Remind me**, one reminder kept with the others on Overview, and **Change date**.
- An opened receipt offers a category, kept for every receipt from that shop, and **File**. Both
  are in the owner's encrypted records and change nothing in Gmail.
- A tab never has a second row of tabs under it. The list menu offers **Snoozed**
  with its count while something is. Sent has
  **Any time**, **Has attachment** and **To**. Drafts has the first two. Results have
  **Any time**, **Has attachment**, **From**, **To** and **Unread**. Overview has none.
  **To** and **From** open above the rows. A person has one row there, with all their
  addresses, and **To** leaves out addresses no one reads.
- A filter is a real search in Gmail, built and checked on the server from named
  values. Time and attachment stay in the address. A name typed into **To** or **From**
  does not. An empty list says which filters are on, and one press clears them.
  **Has attachment** lists exactly the rows with a paperclip. A filter chosen while
  words wait in the search box searches for those words.
- Each place keeps its page, scroll and filters. Opening a place, a list or a filter
  changes nothing in Gmail. Back leaves the email, the search, then the place for the
  Overview, and then Mail.
  Older links (`overview`, `receipts`, `followups`, `sent`,
  `drafts`) still work. `receipts` opens the Overview.
- The Inbox title shows Gmail's own unread count and when it was read. It shows no
  number when Gmail has not given one. An older agent without Receipts says it needs
  an update in that section only.
- The star is always at the left of a row. In choosing mode the check box takes the
  unread dot's place, so no name or star moves.
- The Inbox lists conversations 50 at a time, newest first. **Next** is read ahead
  and pages already seen stay in memory. All mailboxes merges by date and names each
  row's mailbox. A mailbox that fails is named and the others still show. Expanded
  and Compact are remembered on the device.
- An Inbox row shows the newest message that is in the Inbox, so the owner's own
  later reply never moves it out of order. Search shows the newest message of the
  conversation. The count and every action cover the whole conversation in both.
- An invitation in the Inbox is answered on its row, or in the opened email: **Accept**,
  **Decline**, then **You accepted** with **Undo**. The buttons appear only when the
  calendar of that mailbox has the event, within the next 60 days, with the title and
  time the email shows. An email about one changed date of a series has none. What an
  invitation overlaps is named beside the buttons. **Accept** waits while a calendar
  could not be checked. `mail-invitation.test.tsx` and
  `mail-invitations.layout.spec.ts` check this.
- An opened email says its subject once, then who sent it, when, and **To me**. A
  message in a thread names its subject only when it changed. The mailbox name
  shows only in All mailboxes.
- Reply, archive, mark read or unread, delete and star act on a row at once, with
  Undo for the ones that move it. A refused change puts the row back. A lost
  answer says **Check Gmail**, reads the page again and is never repeated. Every
  swipe and hover action is also a button in the opened email.
- A conversation shows an email the way its sender formatted it: colours, tables,
  buttons and pictures, on white paper in both themes. An email that is only words
  keeps the app's own text view. So does one from an older agent, or one over
  500,000 characters.
- A formatted email is untrusted. It sits in a sandboxed frame without scripts, whose
  content policy lets it fetch nothing. Links open outside the app
  view. The markup goes to the owner's screen only, never to a model.
- Pictures load when the email is opened, never while it is only reached for. The
  owner's private agent fetches them, so the sender never sees the owner's address,
  device or cookies. A sender can still learn that a picture was fetched, because
  its address can be unique to one email. Pictures too small to see are removed
  first. One that cannot be fetched shows its description.
- Snooze hides a conversation in One until **Later today**, **Tomorrow**, **Next
  week** or a chosen time. It is one private Task, so it follows the owner to
  other devices and reminds them when it ends. Gmail is not changed and the first
  snooze on a device says so. A new message brings the conversation back early.
  **Snoozed** lists them with **Bring back**. A search still finds them. On
  touch, swipe left snoozes, or deletes where a snooze cannot be saved.
- **Reply** and **Compose** in the Inbox open one mail window in One: a compact window
  on desktop, the full screen on a phone. It has From when several mailboxes are
  connected, To, Cc, Bcc, Subject and the message. A reply starts with To and
  **Re: subject** filled in and an empty message, and stays in its thread. No model is
  asked when it opens. Every email can carry files, with the same limits.
- An email goes out only from a button that says **Confirm and send**. When something
  looks missing, the window says so in words above it; the button keeps its name.
  **Schedule send** is the one for an email that goes out later.
- A draft opens in the same window with its To, Cc, Bcc, Subject, message and files.
  Saving changes that draft and never makes a second one. Sending sends that draft
  once, and it leaves Drafts. **Send later** sends that same draft at the chosen time;
  a draft that changed by then is not sent. A scheduled draft says so when it is open,
  with the time, and says that send stops before it is changed, sent or deleted here.
  Its entry in Scheduled tasks is cancelled first, and nothing else happens if that
  fails. A new time is different: the draft is saved, which already stops the old send,
  the new time is made, and the old entry is cancelled last, so closing the page midway
  never ends the old send silently. An old send due within a minute still ends first.
  Moving to another screen does not stop it, and a failure is said there. The browser
  asks before it closes the page until that is done. If it changed in Gmail after it was scheduled, the window says it will not be
  sent at that time. An older agent does not say whether a draft waits, so **Send later**
  is not offered on one there. A reply draft stays in its thread. Everyone
  on it keeps the name they had. A draft that changed in Gmail is not overwritten: the
  window says so and offers both, **Save mine** or **Open the Gmail version**. A change to the words removes
  formatting the window cannot show; it says so before the first save or send. A
  draft that cannot be kept whole opens read only, with the reason: pictures in the
  text, files that are too large or not allowed, more than 12,000 characters, another
  sender, or parts One cannot show. **Discard changes** leaves the draft in Gmail as
  it was. A draft found by a search opens the same way. **Select** passes over it:
  a group change reaches the whole conversation, so it would take the emails along.
- **Delete draft** is in the window and on each row in Drafts, for one draft at a
  time. A row opens its draft first, so the owner sees which one it is. Gmail has no
  Trash for drafts, so it asks once: "Delete this draft? You can't get it back." When
  the answer is lost, One looks for the draft and says what it found. Deleting a draft
  kept on a card leaves the card without a draft to review.
- To, Cc and Bcc look and work the same: one chip for each person. A typed name offers
  people from mail, each with their address, read only once a name is typed and kept in
  memory only. The owner always chooses the person, also when only one fits, and the
  list says when two share a name. A long subject takes more lines and is never cut off.
- **Reply** on an email opens the same window, empty, wherever its conversation is
  shown: the Inbox, **Why am I seeing this?**, Follow-ups and **Track a conversation**. The
  conversation stays open under it.
- **Draft reply** and **Draft follow-up** on a card are a request for a draft, so the
  window starts writing at once, in that email's own mailbox. A draft kept on the card
  opens as it was left, with its day when it is not from today. **Send** updates the
  card once Gmail confirms. **Keep this open until they reply** leaves it waiting.
  Closing offers to save the draft on the card, in Follow-ups. If their reply arrived
  meanwhile, the window closes and says so.
- **Write it for me** reads the whole conversation for a reply, newest first within a
  limit, always with the message being answered. For a new email it asks what to say.
  The words land in the message and stay editable. **Undo** brings back what the owner
  had typed. It never adds a recipient and never sends.
- **Send** is the owner's confirmation. A double press sends once. An empty subject or
  message is asked about once, in the window. A lost answer says to check Gmail and
  keeps the words. Closing with typed text asks first: save in Gmail Drafts, discard
  or keep writing. A reply is saved in its thread.
- **Send later** sits beside **Send** in the mail window. It sends that exact
  text once at the chosen time through the private agent. It offers the same ready
  times as Snooze or any date and time, and names the time zone. It is absent where the
  agent cannot schedule. It can carry files: the agent keeps them encrypted in the
  owner's own storage until the email goes out or is cancelled. An agent that cannot
  keep files yet does not offer it for an email with files. A
  tracked follow-up is scheduled with its card, and stops if the reply arrives.
- **Compose** opens the mail window. It opens Gmail only for an owner without a mailbox
  on their private agent.
- The Inbox has one search box over all mail. Clearing it returns to the place that
  was open. After a short pause it suggests people from mail already loaded, up to 5 emails, and **All
  results**. Has attachment, Last 7 days, From me and Unread narrow it. Results
  use the same rows, actions and pages. On each page, emails with the words in the
  subject or sender come first, then the rest, each newest first. When nothing is
  found, a known person with a close spelling is offered as **Did you mean**. The people are kept in memory only and
  dropped when the vault locks. What is typed never enters a URL or a log.
- Finding and writing mail are in the Inbox: the Overview has no bar for Sent,
  Drafts, search or Compose. All mailboxes keeps each result tied to its original grant. Unread and
  draft counts appear only when the label reads succeeded. Repeated quotes from
  the same sender and day share one row with links to the individual messages.
- Private Mail offers two thread-based writing suggestions per style when the
  evidence supports them. Owners can also give their own instruction. A proposed
  reply opens for review. Only an explicit send action can deliver it.
- Follow-ups is its own tab: **In progress**, then **Done** folded away, each with its count. Dropping a row on **Done** finishes it, the same as its circle. What the owner has to do is only in **Needs your attention**. A row names the title and time, then the person and what is next, with one button
  and a menu of what applies to it. Every menu change shows at once, offers **Undo** and goes back when it
  cannot be saved. Tracking an email and **View conversation** show the same thread first, then what One
  watches for, who acts next and the reminder. In an unlocked foreground session,
  automatic tracking can run without opening Overview. All mailboxes uses readable
  accounts only. The shared suggestions view never writes Tasks.
- Corners come from three values in `mail-workspace.module.css`: `--mail-radius` for a card,
  `--mail-radius-inner` for a box inside one and `--mail-radius-button` for a button, chip or field. A circle
  is `50%`. `mail-corners.contract.test.ts` fails when a stylesheet in `components/gmail` names its own.
- Mail reads no receipts. See [Receipts are shelved](#receipts-are-shelved).
- Overview can use the sealed pod summary. Task values come from
  their existing owner-scoped snapshots. Empty banner shells preserve layout
  during a cold read. Never infer a completed check from an empty snapshot.

The Chromium layout specs for mail-overview, mail-overview-next, mail-followups,
mail-inbox and mail-review exercise this contract with synthetic mail.

## Visual Context

The [web app visual map](../../README.md#visual-map) owns shared shell context.
The current Mail journey is diagrammed below; the state and action ledger carries
the exact copy and behavior.

## Connect alignment and mounted presentation audit — 24 October 2026

This pass refreshed the earlier 21 October comparison against the current
production mounts. The previous `Start sync` hero and manual provider-page
controls are retained source, not connected Receipts UI. The state and layout
tables in this section and the updated sections below supersede older historical
notes where they conflict. Backend endpoints, payloads, permissions, feature
gates, approved reply/send outcomes, receipt capture/grouping and encrypted
storage authority are unchanged.

- The shared top shell owns the visible **Mail** breadcrumb beside its existing
  Back control. Existing authored Back targets and Profile remain unchanged.
  The body retains one visually hidden accessible H1 and compact account detail.
- Mail and Location use the shared 864px reading frame and responsive page gutters.
- Self-hosted Plus Jakarta Sans remains the family. Effective roles are shared
  header 17/22/600; workspace labels 15/20/550; section 14/22/600; row title
  14/21/550; supporting copy 12/18/400; ordinary action 12/18/550. Inputs retain
  the shared 16px phone floor and 14/22 desktop role. Portals opt into the same
  family and supporting roles directly; their title retains the shared 20/28/600
  dialog role rather than inheriting the page's section scale.
- Ordinary actions reuse Morphy's target/ripple and Connect's transparent wrapper
  plus 44px neutral-surface pill, accent label and 32% accent/neutral border mix.
  Meaningful destructive actions keep shared destructive confirmation controls.
  Labels stay stable while pending; disabled/aria-busy/tint or existing progress
  communicates work, and success remains tied to the existing real result.
- SegmentedTabs and SwipeViews remain the single selection, keyboard and swipe
  owners. Selected surfaces use the existing neutral card token. Inactive panes
  keep their prior inert/voice semantics. No row refresh adds an entrance animation.
- KYC intake hints and request display reads use the existing `useStaleResource` coordinator and memory
  CacheService, scoped by owner/account/credential generation. Fresh valid snapshots
  render synchronously on remount; stale snapshots remain during background reads.
  Duplicate consumers join the same request. A completed invalidation burst queues
  at most one shared follow-up; mutation versions fence older results. Passive
  refresh does not disable current actions or replace empty states with skeletons.
- Vault epoch changes synchronously purge protected display entries, and sign-out
  purges their owner prefix. Credential renewal fences old responses without
  remounting the same owner's draft, selection or focus. Owner/account/vault-key
  changes retire that local workspace. The intake display hint also renders
  synchronously from session memory instead of hiding the child behind a new check. Draft text, selected scopes, action IDs and
  sender tokens never enter the display cache; cache contents never authorize send.
- Whole-operation budgets cover KYC display reads (30 seconds), KYC scans/actions
  (120 seconds), receipt detail/intake checks (30 seconds), and receipt scan passes
  (five minutes). Token waits count toward the same budget. Timeout retains safe
  content and ends pending state; it never retries a send. Navigation cancellation
  retains the existing interrupted-scan recovery, while timeout stays terminal
  until explicit retry. Existing encrypted receipt snapshots remain unchanged.

Owners: [Mail scope](../../components/gmail/mail-workspace.module.css),
[action primitive](../../components/gmail/mail-action-button.tsx),
[display resource](../../lib/gmail/use-mail-kyc-display.ts),
[request workspace](../../components/gmail/gmail-information-requests-section.tsx),
[shared resource](../../lib/cache/use-stale-resource.ts),
[Back hierarchy](../../lib/navigation/back-navigation-graph.ts), and
[source-coupled rendered fixture](../../e2e/mail-overview.layout.spec.ts).

The source-coupled mounted fixture compiles Tailwind and local CSS, minifies the
result with Lightning CSS, and loads the shipped Plus Jakarta Sans binaries.
WebKit light/dark screenshots and computed assertions cover Overview/Follow-ups/Receipts and the KYC screen,
setup body and OAuth cancellation recovery at 360, 393, 430, 768,
1024 and 1440 CSS pixels, plus frame edges at 350/351, 620/621 and 767/768,
device scale 1. KYC queue/review, monitoring confirmation, receipt detail and
updates dialog are exercised at 393/1024; OAuth waiting status is exercised at
393/1024; long synthetic account and receipt values are checked at 360/1024.
This is fixture-based rendered proof with synthetic identity, a saved
receipt snapshot and provider boundaries. It does not claim authenticated
Gmail/OAuth acceptance, physical-device keyboard/Dynamic Type or native frame
pacing certification. The receipt fixture supplies five paid saved rows and a
stable resource snapshot; its screenshots do not certify pagination, earlier
history, failed restore, partial scan, provider refresh or uncertain delivery.
Those states retain the existing source owners and focused behavior contracts
below. Cloud setup's shared OAuth return keeps its prior presentation outside
the Mail scoped callback roles.

### Mounted page, state, text and action ledger

The rows below route the current mount. The detailed literal inventories and
wire bodies remain in the matching sections of this contract; app-owned dynamic
values appear in braces. A local action has no request until its named
destination mounts and performs its own read.

| Mount/state | App text, action and next state | Request/authority |
| --- | --- | --- |
| Setup prerequisite/loading | Vault create/unlock keeps the shared private-vault flow. **Preparing Mail setup…** and **Opening setup…** preserve their current recovery routes; setup skeleton exposes accessible progress. | Vault and setup owners; no Mail typography applied to shared vault credentials. |
| Disconnected setup | Status card gives source-owned title/detail/helper and **Connect Gmail** or **Reconnect Gmail**; optional **Retry Mail status** rechecks status. Footer **Skip Mail setup** and its explanatory copy are separate from a verified connection. | Status GET/reconcile as selected by caller; Connect starts consent, Retry only rechecks, Skip settles setup without claiming a grant. |
| Connected setup | Status/header **Sync receipts**, **Syncing receipts…** or **Sync unavailable**, shared **Disconnect** confirmation, footer **Finish Mail setup**. Busy/disabled states retain caller guards. | Existing receipt resource and connector service; Finish verifies readiness then writes setup completion, Disconnect alone calls connector disconnect. |
| Google popup/native/callback | Waiting, cancellation, blocked popup, timeout, verified/unverified success and failed return keep their exact [OAuth outcome table](#oauth-each-affirmative-negative-and-uncertain-outcome). The return route owns its genuine full-page title and loader; provider/OS captions belong to Google/OS. | Attempt/source/origin/owner correlation, native server code and status verification. Opening a provider window is not completion. |
| Connected workspace shell | Shared Back + **Mail** breadcrumb/avatar; connected account/email, **Manage**, and the three Mail tabs. A hidden H1 preserves document semantics. Places stay mounted and hidden while another is open. | Place selection local; connection status comes from shared connector store. |
| Manage menu | **Reconnect** opens a deliberate new authorization. **Disconnect** opens **Disconnect Gmail?**; **Keep connected** cancels; confirm disconnect closes reads, aborts scan and calls the service. Escape/outside restores Manage focus; nested confirmation takes focus when selected. | Reconnect OAuth or connector disconnect only after the explicit action. Existing success/failure copy and retained encrypted snapshot distinctions are in [Overview](#overview-and-connection-management). |
| Overview | **Needs your attention**, **Follow-ups**, **Reminders** and **Recent updates**, in that order, and on a shared connection one **Compose** action. The **Recent mail** list, the **Search mail** field with **Search**, **View more**, and the **Updated {time}** and **Refresh** line were removed from the Overview on purpose (see [Overview simplification](#overview-simplification)). See [Overview and connection management](#overview-and-connection-management). | The brief and its saved findings. Compose/Reply open One's reviewed draft card. Nothing is sent or changed by reading or opening. |
| KYC intake check/vault | **KYC requests / Getting your KYC workspace ready.** skeleton; locked state **Set up KYC**, vault explanation and **Open private vault**. | Existing intake display read and vault unlock; no disclosed profile in skeleton. |
| KYC profile | **Build your KYC profile**, supporting copy and decorative Name/Address/Employment preview; **Paste details** opens the controlled dialog. The preview is not editable information. | Opening is local. |
| Paste dialog | **Paste your profile details**, explanation, **KYC details** textarea/placeholder, **Copy AI prompt**→**Copied**, **Save profile**, **Skip for now**, privacy footnote, Close/Escape/outside. Closing returns focus to Paste details while it remains mounted. | Copy writes clipboard; Save explicitly authorizes encrypted PKM intake and proceeds optimistically with success/failure toast; Skip defers locally. Neither closing nor copying sends mail. |
| KYC monitoring off/on | Source-owned **KYC requests** empty/status content; **Start monitoring**→**Start monitoring?** / **Not now** / confirmation; enabled status and **Check now** / **Turn off**→**Turn off monitoring?** / cancel / **Turn off and delete activity**. Busy and alert states retain exact [KYC inventory](#monitoring-active-requests-and-activity-every-control). | Preference GET/PATCH and explicit inbox scan only; no automatic send. Confirmations, not opening them, mutate preference. |
| KYC queue/review | Request and activity cards show requested fields/time/status, **Open mail** external handoff, **Review**, **Draft with One**, **Ignore** and local pagination. Fullscreen phone/desktop modal **Review request** contains selected scope pills, editable private reply, prepare/review/send and negative outcomes. | List/scan/prepare/send/ignore use the exact [wire table](#kyc-request-wire-and-streaming); local scope choice/draft edits do not disclose. Final Send needs explicit reviewed approval; unknown outcome never retries automatically. |
| Receipts entry | Restore encrypted current-account snapshot before stale automatic update. Toolbar **Saved receipts** or **Your receipts** and the exact opening/checking/checked/saving/updated/error text above. Header Sync remains a distinct manual action; failed restore has a separate recovery. | Device snapshot/resource, then consented Gmail read only when eligible; five-minute freshness owner, signed continuation and owner/vault fences remain. |
| Receipt updates dialog | Conditional **View details** opens **Receipt updates** with disabled/migration description and earlier-history note. **Manage Mail** opens Profile connector settings with focus handoff; **Got it**, Back, Escape and outside close without a request. | Local dialog/navigation. No consent or sync on acknowledgement. |
| Receipts header | Underlined **All receipts** and **Recurring** tabs are the only row in **Receipts**. **Activity** (**History** on Recurring) sits at the right of the same row. The **Saved receipts** status offers **Try again** on failure. The earlier Overview and Categories cards are no longer mounted. | Local view state; Activity and History open a sheet of recorded decisions. |
| All receipts | One noticed card (**See all**, one action such as **Review plans**), **Search receipts**, **All dates**, **All types** (no Due), month cards with payment count and net amount **After refunds**, tappable rows (merchant, date, type, amount, status) and local Previous/Next. | Search, filters and paging are local over the saved rows; a month's count and net come from its listed rows, per currency, with failed, cancelled and unpaid receipts excluded and unknown amounts left out. Only a receipt a source states was paid counts as a payment; one whose payment status is not known is listed with its amount but is left out of the count and the net, and the card says **N not confirmed paid**. A row that joins an amount-less invoice and a payment receipt of one transaction shows the verified amount that was paid, with its own currency, from the source it was read from. |
| Receipt detail | Phone adaptive sheet/desktop 520px modal, **Receipt details**, loading/**Try again**, conditional saved fallback, Amount/Status/Attention/Category/Document/Recurrence/identifiers, optional dates/sender/subject, Activity/excerpt/Source evidence, conditional **Visit merchant**. Close/Back/Escape/outside restore row focus as supported by surface. | Live detail GET only when usable; encrypted saved fallback stays available without fabricating original email evidence. Visit merchant opens verified external URL, not Gmail or payment. |
| Earlier saved history | Separate **Earlier saved receipts** with opening/retry/unverified-origin copy; same grouped list/detail owner without current-account overview. No original Mail account attribution, live email excerpt or current-account count. | Existing owner-authorized encrypted history read. It is never merged by a matching label. |
| One and compatibility | `/one/email` connection/handoff and the editable One Mail draft keep their separate send/review owner. `/one/setup/email` is the legacy platform-mailbox preference route. Inline Chat/Nudges and old receipt hero remain source-only at this mount. | Opening chat/draft does not send; only the final approved delivery path can. |

### Presentation decisions and action classification

| Surface/control | Classification | Verified presentation boundary |
| --- | --- | --- |
| Shared header, Back, avatar, Manage menu | Already aligned | Header 17/22/600, tabs 15/20/550, existing 44px MailActionButton and focus/keyboard/swipe owners are reused. No duplicate shell or button primitive. |
| Mail root/skeleton/return | Changed | Mail role variables now reach skeleton/return mounts; callback title uses the full-flow rung. The shared setup intro/footer retain their own full-primary owner. |
| Disconnected connection status | Changed | Narrow Gmail source eyebrow, support copy and full-width inner pill now match the scoped roles while status/badge/scope logic stays in the connector owner. |
| Paste/monitor/review | Changed | Paste title, form label/input, Copy/Skip utilities, KYC row/status text, selected scope contrast, quiet Open mail, full-width actions and Task portal description inherit the intended role. The ref-forwarding MailActionButton remains the trigger, and paste close returns focus. |
| Receipts toolbar/collection/list/detail | Changed | Toolbar Manage Mail uses the utility role; collection headings obey 14/22/600; month heading is 12/18/600 without mono uppercase; detail portal title/description, source blocks, values, retry and local pagination use their matching roles. The saved-first state machine is untouched. |
| Disconnect/grant/vault confirmations | Justified shared exception | Destructive confirmation, grant-replacement consent and vault credentials retain shared security primitives/copy. They are not normalized into ordinary Mail pills; portals receive scope only where Mail owns the surface. |
| Saved-count metric, badges, tabular amounts, filter labels, decorative preview, provider/OS captions | Justified role/authority exception | Preserve the matching metric, count, control or external owner; no global descendant font/button reset. |

## Visual Map

```mermaid
flowchart TD
  roster["One: Mail"] --> lock["Create or unlock private vault"]
  lock --> connect["Connect Mail: Google approval"]
  connect --> finish["Verified connection: Finish Mail setup"]
  connect --> skip["Skip Mail setup"]
  finish --> hub["Setup hub"]
  skip --> hub
  roster --> mail["Mail workspace"]
  mail --> overview["Overview"]
  overview --> followups["Follow-ups, a section of it"]
  mail --> receipts["Receipts"]
  overview --> one["Compose or Reply in One's reviewed draft card"]
  roster --> kyc["KYC screen (/one/kyc), not a Mail tab"]
  kyc --> profile["Paste details or Skip for now"]
  profile --> monitor["Explicit monitoring opt-in"]
  monitor --> request["Request card"]
  request --> review["Review: adaptive detail"]
  review --> ignore["Ignore request"]
  review --> direct["Select scopes, private draft, Review send"]
  direct --> send
  request -->|Draft with One| one
  receipts --> restore["Open encrypted saved receipts"]
  restore --> scan["Automatic stale update or explicit retry/header Sync"]
  scan --> list["Search, filters, receipt and source detail"]
  scan --> saved["Encrypted device snapshot"]
  saved --> memory["Assessed aggregate observations in private memory"]
  one --> draft["Editable Mail draft"]
  draft --> send["Final reviewed Send"]
  send --> activity["Sent / failed / unknown activity"]
```

## Contract navigation

- [Entry routes and tabs](#entry-routes-tab-selection-and-shared-chrome)
- [Authority, snapshots and private memory](#authority-reads-and-persistence)
- [Overview and management](#overview-and-connection-management)
- [Receipts: every row, field and control](#receipts-tab-scan-rows-filters-and-detail)
- [Mail onboarding, Google approval and status copy](#mail-onboarding-google-authorization-and-status-copy)
- [KYC intake, monitoring and every review decision](#kyc-screen-profile-intake-monitoring-and-requests)
- [One editor, formatting, Send and recovery](#one-handoff-mail-editor-and-delivery-activity)
- [Mailbox changes, follow-ups and voice](#mailbox-changes-follow-ups-and-voice-mail-surfaces)
- [HTTP methods, bodies, authentication and response fields](#api-and-field-provenance-ledger)
- [Phone/desktop dimensions, layers, keyboard and font schema](#phonedesktop-canvas-sizing-scroll-and-typography)
- [Compatibility and unmounted source](#compatibility-screens-and-deliberately-unmounted-implementations)
- [Known gaps and verification](#known-gaps-verification-and-change-ownership)

## Coverage and how to read this contract

The completeness unit is a path: entry → rendered row/control → local state
or read → affirmative/negative choice → acknowledgement → destination or
recovery. **No API call** means that control itself is local; the newly mounted
destination can perform its own reads. A list endpoint serves many rows; rows
do not invent individual reads unless detail is opened. Braces such as
`{merchant}`, `{count}`, `{date}` and `{email}` denote dynamic projections.
Provider dialogs, OS permission text, server errors and model-written messages
are not finite app-owned English copy.

| Product boundary | Current truth |
| --- | --- |
| Mail capability | `gmail`, title **Mail**, specialist `agent_email`, description **Receipt sync and purchase-memory review.**, preview **Receipt & purchase memory**. It requires the private vault. |
| Places in Mail | Tabs **Overview**, **Inbox** and **Follow-ups**; under Inbox a menu with **Main**, **Receipts**, **Sent** and **Drafts**; values `overview`, `inbox`, `followups`, `sent`, `drafts`. The phone app's own bar shows the same three tabs. KYC is not a place in Mail: it is its own screen at `/one/kyc`. There is no current Chat or Nudges tab. |
| Personal Gmail | Current connection and provider approval are owned by `GmailReceiptsService`; the stored connection is `kai_gmail_connections`. Personal Gmail KYC requests use the person's inbox. |
| One | The private agent owns conversation. Overview **Compose** and **Reply** hand an explicit Mail intent to One and open its existing reviewed draft card directly. Entering it starts no model turn and sends nothing. |
| KYC screen | `/one/kyc` (`ROUTES.ONE_KYC`) is the KYC request-and-review screen: the setup tile, the Feed, To-dos, Memory and chat open it. It runs on the one Mail connection and shows the same connect, reconnect and vault states, but none of Mail's tabs, brief or receipts. It has no native presentation of its own; the web screen shows. |
| Compatibility Email | `/one/email` is a connection/handoff page. `/one/setup/email` is the distinct legacy platform-mailbox preference page. Neither is a Mail tab. |
| Unmounted components | `GmailChatPanel` and `GmailNudgesSection` have source/tests but no current production caller. Their controls are not current Mail workspace controls. |
| Send | A chat reply, connection, receipt scan, profile paste or monitoring toggle does not send personal mail. Sending has its own reviewed snapshot and explicit final action. |

Sources: [capability registry](../../lib/onboarding/one-capabilities.ts),
[workspace navigation](../../components/gmail/gmail-workspace-navigation.tsx),
[mounted workspace](../../components/gmail/gmail-receipts-page.tsx),
[Email handoff](../../app/one/email/email-agent-page-client.tsx),
[owner-approved Mail architecture](../../../docs/architecture/one/gmail-owner-approved-email.md).

## Entry routes, tab selection and shared chrome

| Entry/state | Owner and result |
| --- | --- |
| `/one/gmail` | `OneGmailPageClient` checks enabled capability, then `CapabilityVaultPrerequisite`, then `GmailReceiptsPage`. Disabled capability replaces route with `/one`; **Opening One…** is the interim state. |
| `/one/setup/gmail` | The same connector workspace; finish/skip return through setup authority. This route has no tab rail. |
| `?workspace=kyc` / `?workspace=followups` / `?workspace=receipts` | Explicit deep link takes precedence over remembered view. Only the place, time and attachment belong in the URL. Sensitive prefills travel in memory. `kyc` is not a Mail tab: the Mail page forwards it, replacing its own history entry, to the KYC screen (`/one/kyc`), so every existing link still lands on the KYC requests and Back does not return to the forwarding link. Memory's older offer link uses it. |
| Default/invalid query | `gmailDeepLinkWorkspace` accepts only `kyc`, `followups` or `receipts`; otherwise the page uses remembered owner/path workspace, then `overview`. A literal `workspace=overview` is not an explicit force override. |
| Choosing a place | A tab, or the menu under Inbox, sets the place and the owner/path-scoped session key `hushh.gmail.workspace.v1:{userId}:{pathname}`. The address is replaced, with no new history entry. Arrow keys move between tabs and through the menu. |
| Inactive pane | Retained pager pane is inert and `aria-hidden`; it cannot publish active voice controls. The KYC requests are not part of any Mail pane; their owner mounts only on the KYC screen. |
| `/one/email` | **Mail Agent**; skeleton while connection resolves; disconnected **Connect Gmail** routes to `/one/gmail`; connected **Ask One about Mail** opens One. |
| Compatibility redirects | `/gmail`, `/one/profile/gmail`, `/one/profile/gmail/connection`, `/one/profile/gmail/actions`, and old receipt entries resolve through existing route owners to canonical Mail. Profile connector details remain the connection/recovery owner described in [Connectors](./profile-connectors.md). |
| OAuth return | `/one/profile/gmail/oauth/return`, shared implementation under `app/profile/gmail/oauth/return`; signed provider state and current owner determine setup versus Mail continuation. |
| Shell | Profile avatar, authored Back, Chat/One/Connect/Feed bottom controls and any shared account/vault actions use [Navigation](./navigation.md). Opening Mail does not create new shell actions. |

Sources: [Mail route](../../app/one/gmail/gmail-page-client.tsx),
[route builders](../../lib/navigation/routes.ts),
[tab session](../../lib/profile/gmail-workspace-session.ts),
[route layout and Back declarations](../../lib/navigation/app-route-layout.contract.json),
[tab pager](../../components/gmail/gmail-workspace-navigation.tsx).

## Authority, reads and persistence

Use `F` below for a Firebase ID-token bearer; `V` for the same owner's current
`VAULT_OWNER` token in `X-Hushh-Consent`. Connector metadata/OAuth uses `F`.
Protected personal-mail reads and delivery use the combination specified by
their route, normally `F + V`. They are distinct grants. A remembered tab,
connected badge, Firebase session or provider scope is not vault authority.

### Private vault prerequisite

| State/control | Content, call and outcome |
| --- | --- |
| Authentication unresolved | **Redirecting to sign in…**; missing user replaces with `/login?redirect={encoded routeKey}`. No protected workspace mounts. |
| Presence checking | Safe workspace skeleton or **Preparing Mail…**. Existing in-memory owner token immediately admits content; otherwise `VaultService.checkVault(userId)` determines create/unlock. |
| No vault / existing locked vault | Automatically opens shared `VaultUnlockDialog` once with title **Create your vault** / **Unlock your vault**, description **Continue Mail setup once your vault is unlocked.** The dialog owns passphrase/generated-lock/biometric recovery; Mail does not reimplement these credential controls. |
| Check failed → **Try again** | **We couldn't confirm your vault yet.** Resets automatic-presentation guard and repeats presence check. No Gmail or receipt read. |
| Shared dialog closes | No Mail write or connection. Underlying capability remains inert until owner authority arrives; the wrapper does not itself grant authority on close. |
| Successful lock setup/unlock | **Opening Mail…** until memory-only token publication settles. Success callback alone does not mount protected content before that authority exists. |
| Workspace **Set up vault** | Opens dialog **Set up your private vault** / **Set up your private vault to view synced receipt records.** Info toast **Set up or open your private vault to view synced receipts.** Success **Private vault is ready.** |
| Lock/account change | Receipt snapshots, caches, detail requests and in-flight persistence use owner/session fences. Old completions must not populate another owner's visible state. Underlying credential values never belong in this contract. |

Sources: [prerequisite](../../components/vault/capability-vault-prerequisite.tsx),
[credential dialog owner](../../components/vault/vault-unlock-dialog.tsx),
[vault service](../../lib/services/vault-service.ts),
[workspace](../../components/gmail/gmail-receipts-page.tsx).

### Receipt snapshot and private-memory boundary

| Resource/effect | Exact current contract |
| --- | --- |
| Current device snapshot | `mail_receipts.v1:{account_binding}`, where binding is SHA-256 of the namespaced account identity. `ReceiptStoreSession` requires user ID, vault key, owner token and current-session guard. This read/write is encrypted IndexedDB through `SecureDurableResourceService`; it has **no snapshot HTTP endpoint**. |
| Snapshot fields | `schema:"mail_receipt_snapshot.v1",account_binding,freshness,coverage,rows`. Coverage: `partial,truncated,source_count,window_from,window_to,source`. A scan/window is not all purchases. |
| Stored row projection | `ref,display_id,primary_event_ref,merchant,category,display_kind,brand,amount,currency,transaction_date,identifiers,status,recurrence,attention_state,attention_reason,attention_is_prediction,attention_date,document_kind,confidence,events`. |
| Stored event projection | `ref,locator,document_kind,status,kind,date,amount,currency`. `locator` is an opaque durable source reference, not the email body. Snapshot excludes raw message text, subject/body snippets, provider tokens, credentials and arbitrary DTO fields. |
| Schema/capacity | Reject unknown nested fields, invalid bindings and duplicate refs; maximum 2 MiB, 10,000 rows, 300 events/row and 30 identifiers/row. These are storage bounds, not a promised UI result count. Exact decimal, dates, enum and reference validation stays in the schema owner. |
| Commit | Expected `{generation,revision}` compare-and-swap; stage encrypted candidate, read it back, decrypt/validate, then atomically commit. Old snapshot is retained on validation, capacity, readback, conflict or authority failure. An account reset changes generation. |
| Disconnected saved view | Without selected account, load owner's latest snapshot by freshness. Do not merge different account snapshots into one analytics result. Snapshot rows restore existing groups, not rerun provider inference. Disconnect and deletion cleanup must be assessed against their actual owners below. |
| Hidden automatic memory save | `GmailReceiptMemorySave` renders **no control**. After a finished owner-started workspace sync, it saves once per completion; setup has `autoSave=false`. It does not save on mount or an unfinished list. Empty completion requires verified generation/revision. |
| What reaches private memory | Bounded aggregate observations about up to three represented merchants/categories, with sample count, verified/undated range and partial/completed caveat. Memory agents assess exact-source statements for Soul.md. Individual transactions stay in Receipt Radar; no new shopping transaction index is written to PKM. |
| Memory acknowledgement/failure | Verify account/generation/revision again around assessment and staging. Unresolved source blocks/fallback previews preserve existing memory. Automatic failures retry quietly after 2s and 6s, then toast **We couldn't update your private receipt memory. It will retry after your next sync.** New completion/unmount ends old retries. |
| Memory API boundary | Receipt snapshot remains local encrypted storage. Aggregate assessment and `stageMarkdownMemoryFacts` use the existing [Memory contract](./profile-memory.md) and its service owners; they are not a new Mail persistence authority. |

Sources: [snapshot schema/projection](../../lib/mail/receipt-snapshot.ts),
[receipt store](../../lib/mail/receipt-store.ts),
[durable encrypted resource](../../lib/services/secure-durable-resource-service.ts),
[automatic save](../../components/gmail/gmail-receipt-memory-save.tsx),
[aggregate assessment and memory staging](../../lib/profile/gmail-receipt-memory-save.ts).

## Overview and connection management

### Overview simplification

The Overview shows only **Needs your attention**, **Follow-ups**, **Reminders** and **Recent updates**, in that order. The **Recent mail** list, the **Search mail** field and **Search** button, and the **Updated {time}** and **Refresh** line were removed by an approved product decision. This differs on purpose from the searchable mail stream described in [#9920](https://github.com/hushh-labs/hushh-research/issues/9920): the underlying authorized readers, search and source opening are unchanged and still used by evidence, replies and **Track a conversation**; only their visible list on the Overview is gone. Findings are saved and shown at once, and synchronization runs in the background, so there is no manual refresh.


| Rendered control/content | Effect and every branch |
| --- | --- |
| Mail header | **Mail** and the owner's initial. The top bar names the mailboxes on screen and opens the menu; the Inbox has the same switches in its list menu. Without an active connection but with stored records: **Saved receipts are still available here.** |
| Mailbox menu (**{google_email}**) | Opens end-aligned dropdown with **Reconnect** and **Disconnect**; busy status/action disables trigger and items. Opening/closing/outside/Escape makes no API call and returns focus to the trigger. |
| **Reconnect** | Starts deliberate Google authorization; no confirmation dialog before opening provider. It preserves existing modify permission where applicable. Provider cancellation does not equal disconnect. |
| **Disconnect** menu item | Opens **Disconnect Gmail?** confirmation. Focus restoration from menu is suppressed so confirmation owns focus. No disconnect call yet. |
| Confirmation body | **Stops Mail access and receipt sync, and deletes Mail receipts and summaries from Hussh. Information saved to private memory stays.** |
| **Keep connected** | Closes confirmation without disconnect API. Buttons disable during disconnect; the root open-state callback itself is not a universal busy dismissal guard. |
| Confirm **Disconnect** | Immediately closes local receipt-read admission, aborts scanning, invalidates read sequence, then calls connector disconnect. Requires response with `connected:false`; otherwise **Mail could not be disconnected.** Success closes dialog, empties live collection/page/cursors, and releases busy. Failure reopens local read admission and releases busy; no successful-disconnect claim. |
| Disconnect feedback | **Disconnecting Gmail...**; if encrypted snapshot revision exists: **Gmail disconnected. Saved receipts remain available; reconnect to open their original emails.** Otherwise **Gmail disconnected and Mail receipt information was deleted.** Failure fallback **We couldn't disconnect Gmail right now. Please try again in a moment.** |
| **Needs your attention** | One card per conversation from `POST /api/one/mail/overview/brief` for the connected mailbox, nearest promised or needed-by date first; the first four are shown initially, with **Show all N** using the real count. The items are rows of one card at every width, in the same family as **Reminders** and **Recent updates**. A row has the sender's picture, one line with the sender's name, a title of up to two lines and one metadata line that is never cut short. It has two controls: **Draft reply** or **Draft follow-up**, and **…**. They sit on the right, centred on the row, or beside the metadata line on a phone. **…** holds **Snooze**, **View conversation**, **Why am I seeing this?**, **Track**, **Delete email** and **Dismiss**. On a private mailbox the title opens the conversation; the rest of the row opens the detail. **Dismiss** hides the card at once, lowers every count with it and offers **Undo**; it never marks the request done or touches the email, and the card returns when a new message arrives. Opening the card reveals the full sender, title, summary, due date, amount in the summary, checklist, and badge in a bottom sheet on a phone or a centered dialog on larger screens. The draft action also opens directly from the card. Where additional actions are available, **…** in the detail opens **Snooze**, **View conversation**, **Dismiss** and, for a dated item, **Remind me about the due date**. One small grey badge in the detail shows the strongest signal: **Urgent**, **Important** (both the product's own judgement, each with its reason in **Why am I seeing this?**), then what the mailbox itself says, **Starred**, **Marked important**, **{name} reacted {emoji}**, in that order. **Important** and **Marked important** appear individually, by precedence. Tapping the badge opens **Why am I seeing this?**, which names every fact behind it, including the ones the badge did not need. A mark only ranks and explains the card, and never sends, changes or completes anything. The shared and private Overview use the same badge and card component as shared Follow-ups. A conversation with several independent requests is still one card: its detail lists each request with its own due date and **Done** state, **Why am I seeing this?** shows the proof behind the ones still open, and settling one request never removes the others (a request counts as settled only when a later message that really does the thing is quoted). Each card shows who it is with (the message header's sender, or **{context} · Follow-up**/**Reply** when the mail names an organization), a short task title, the date the email states (**Promised 20 November**, **Needed by 28 November**) or the term it states exactly (**30 to 45 days**), and one action. Below the title in the detail, the summary includes who asked, the amount and the date the email states (**Asked by Acme Billing · Rs. 8,400 · Due 15 December**); a mail that states no amount or date says so (**Asked by Sharuk · No amount or date stated**) instead of hiding it. The model may write that line, but it is kept only when it is grounded in the mail and names the sender, each stated amount and the stated date; otherwise it is written from what the mail proved. **Why am I seeing this?** opens with who asked whom, then one labelled row each: **Owed**, **Due** (counted from the day it is opened: **Needed by 9 December. That was yesterday.**), **Urgent** or **Important** with its reason, and **Mailbox** for a star, an important mark or a reaction, so a sentence saved with a card never goes stale. Nothing on a card comes from the model's own words except the title, the summary and one reason line; people, dates, ids and targets are read from the messages. |
| **Repeated asks** | The same ask arriving more than once is one card, not several: a resend in the same conversation, a copy in another conversation (a reply that broke its thread, a new compose) or a forwarded copy shows one card with **Repeated {n} times** in its detail. The card drafts against the newest message, keeps the strongest priority and the oldest card's identity (so a snooze or dismissal the owner already made still holds), and lists the proof from each copy, newest first. Two different asks that only share a subject (a different date, a different kind of request, different words, a different mailbox) stay two cards, a card that lists several requests is never merged, and when in doubt nothing is merged. Both tabs and both the shared and the private mailbox read the same cards; the saved findings are never rewritten, so a conversation that changes later is still read on its own. |
| Brief verification | The `agent_email_overview_brief` gene proposes items from a bounded window of received and sent mail (the owner's own choice of 1, 7, 30 or 90 days, 21 days for a mailbox that was scanned before the choice existed); the service keeps an item only when its message refs, thread, exact quotes, dates and numbers are in that mail. A reply need must be unanswered; a follow-up must still be unresolved; a date must be stated in the quote and agree with its ISO day; a number in an update must appear in its quotes; an approval needs the owner's own earlier message and the other person's words. Anything else is discarded, never softened. The packet carries aliases, never Gmail ids; message text is hidden-instruction-stripped and untrusted. |
| **Why am I seeing this?** | Opens a sheet with the reason, the labelled rows and each supporting message: who, the date and time it was sent (the date alone when the agent sent no time), and the exact quote. On a private mailbox **View conversation** opens the whole thread in the same sheet, with the message One used marked and **Back** to the list. The shared mailbox offers **View email**, which reads that one message fresh from the connected mailbox through its owner- and account-bound `ms1.` id (`POST /api/one/mail/overview/open`) and shows it as text with the quoted words marked, **Back** to the list. A link in the email is one short blue link (the site and page, such as `pehchaan-dr.hdfc.bank.in/kycengine/ekyc`, never the long tracking address) that opens the full address in a new tab, and it wraps after a slash, never letter by letter; only web and mail addresses become links, and the email is still never rendered as markup. A message that is gone says **That email can't be opened. It may have been deleted or moved.**; a different account is refused, never shown. Reading marks nothing read and changes nothing. |
| **Review follow-up** / **Draft reply** | `POST /api/one/mail/overview/reply-source` for the message the card rests on, then the existing reviewed draft card opens on that thread: recipient and subject verified and read-only, body editable. A suggested first draft, when the service verified it (no links, addresses or numbers new to the thread), arrives as editable text; otherwise the body is empty. Nothing sends: **Send** stays the explicit reviewed step, **Decline** closes the card, and neither marks anything completed. While preparing the button says **Preparing…**; a failure says why on the card and leaves it retryable. The reply reference is prepared as the owner reaches for the button (a mouse over it, keyboard focus or the start of a tap, at most two at a time), kept in memory for at most 5 minutes for that owner and mailbox, never reused past the server's own margin, and dropped when the vault session changes; preparing it sends and writes nothing, and a click that arrives first simply waits for the same preparation. On a tracked Task in a private mailbox, the mailbox check and the writer run together: the draft is cancelled and the board says **The requested reply arrived.** when the check finds the reply already there. |
| **Show all N** | Shown when more than four items need the owner. **N** is the number in the banner, the header badge and the dashboard tile for Mail. The rest open in place, and **Show fewer** folds them again. |
| **Recent updates** | Verified changes since an earlier message in the same thread (**Proposal approved**, **Scope and ₹2.4 lakh budget confirmed.**), newest first and kept for 14 days after the message behind them. The icon says what kind it is: a green tick only for a real yes from a person, an orange warning for something urgent such as a locked account, two blue arrows for a changed date or time, a grey document for everything else (a payment, booking, order, decision or result reported by the message is told as the message tells it, with who said it, and never as money that arrived unless the right party says so), plus saved price rises from One's mailbox check in Receipts (**Renewal increases by ₹600**, **You paid ₹1,200. The 26 Nov renewal is ₹1,800.**; the rise is the difference of two validated amounts and the date is the provider's). Each update is a row of the same size as a reminder: icon, title, who it is from, the time or date it was sent, and **Dismiss**. On a private mailbox the title opens the conversation. Tapping the rest of the row opens its sentence, **Repeated N times**, the mailbox in All mailboxes, **View conversation**, **Thank {name}** and its badge. Five rows from the last 7 days show first; **Show more** adds ten at a time from the whole list and **Show fewer** returns to five. **Clear all** clears the whole list, and every dismissal offers **Undo**; it hides the update in One and never touches the email. The first load never moves what is already on screen. Whatever the first answer holds shows at once. While that first check runs, each list has the space of a full one (four cards, five rows): what is found next takes a free place at the end, what finds none only raises the list's own count (**Show all N**, **Showing 5 of N**), and the unused space says **Still looking** and, after a check that covered everything, **Nothing else needs you.** An ordinary first load ends without a button. **N new** beside a heading is only for something that must not go unseen and found no free place (a card that is urgent, overdue or due within two days, an urgent update, a reminder due today), and for what a later check finds. **N new**, **Show more** and **Show all N** put the list in its right order. Every later visit draws the saved lists whole and in order, without spare space; it gives saved receipts one second to open first. The banner and **Show all N** always count them all. Reading saved findings starts no mailbox check and no model call. |
| **Thank {first name}** | Only on an approval or confirmation. Prepares a reply on the approving message with an editable starting text, exactly as **Draft reply** does. |
| **Open in Receipts** | Opens the **Receipts** tab and that exact finding's review (its facts and the emails behind it). A finding the owner already answered is not listed on Overview. |
| **Reminders** | One card of two-line rows between **Needs your attention** and **Recent updates**: the title, then what the date is and its day (**Deadline Thu, Dec 10**, **Expires**, **Event**, **Expected**, **Delivery**, or **Your reminder** for one the owner wrote). Only **Dismiss** is always in sight; a time already set shows beside the date with a bell. **Add reminder** brings up two icons on each row, a calendar and a bell, and a first row **Write your own**; **Done** puts them away. The calendar opens **Add to calendar**: Calendar's own form with the title, the day and 9:00 filled in, no guests, **Review** and then **Add to calendar**. Nothing is created before that, no model is asked, and a time that overlaps another event is refused. Without a connected calendar it offers **Connect Calendar**. Tapping the row opens its reason, where a date moved from, the suggested or chosen time, the mailbox in All mailboxes and **View conversation**. The bell of a row with a time opens **Change reminder** (**Suggested**, the later times and **Choose date and time**; a reminder that was already delivered says **Reminded** and offers the same choices). **Dismiss** acts at once and offers **Undo**. Rows are ordered by when the owner is reminded, then by the event's date; the first five show, and the card ends like **Recent updates** with **Showing 5 of N**, **Show more** and **Show fewer**. The heading has **Add reminder**, then **Show all N** at the far right, in line with **Clear all**. **Payments coming up** follow the reminders in the same card: at most three, in the next 30 days, from the open mailbox's receipts and the owner's own choices in Receipts (**Example Music**, **About $11, around Jan 4**, **Estimated**). A payment is estimated only from three regular payments, or two when both emails say it recurs, and only while the rhythm holds: once a payment is more than a week late the estimate goes. A date an email states is used instead of a guess and carries no **Estimated** mark. A bill the owner stopped, hid, skipped or asked to cancel, or that its provider confirmed as cancelled, never shows. The price is exact when the last payments agree and says **about** when they differ; amounts and currencies are never added together. Payments from receipts take the free rows of the first check like everything else. A payment that comes after that waits behind **2 payments coming** beside the **Reminders** heading (**2 payments** on a phone, where **Add reminder** reads **Add**), so nothing moves; tapping it adds them, and they are simply there the next time the Overview opens. Reminders found later wait the same way behind **N new**. One the owner wrote always shows at once. Tapping a payment opens that bill in **Receipts**. A reminder is a dated fact the mail itself states (a document that expires, an offer that needs an answer, a vendor's promised document, a delivery that moved to a new date); an updated date replaces the earlier reminder for the same thing, and no date is ever invented. The date of the event and the time of the reminder are different: the bell offers **Suggested**, **Later today**, **Tomorrow** and **Next week** in the owner's time zone (never after the event, never already past) and **Choose date and time**; nothing is saved until one is picked. A saved reminder is the existing Tasks reminder of the owner's vault (no Mail-only reminder engine; a Calendar event only when the owner adds one), survives refresh, other devices and switching mailbox, and does not expire with **Recent updates**. It is delivered in One while the vault is unlocked in the app, on whichever page the owner is on; one that came due while the vault was locked is delivered once when it is unlocked, as a single notice however many came due, and is never delivered twice; nothing is promised for a closed app. A due reminder starts no mailbox read and no model call. |
| Related mail | One conversation can change what another one said, and the Overview shows the result, not both. A later email that moves a date (a delivery from 10 Dec to 15 Dec) revises the existing reminder, which says **Moved from {day} by a later email.** and lists the **Original email** and the **Later email** as its evidence; no second reminder is made. A later email that settles a request in another conversation (the signed document was sent, the payment was received) turns that request **Done**; one that withdraws or replaces it (the request is dropped, called off or superseded) turns it **Withdrawn**, and either keeps the reason as a source on **Why am I seeing this?** beside the original. Nothing is closed or moved unless both emails are real conversations of the same mailbox, the later one is not older, they share a reference, document name or the thing asked for, and the quote exists in the email; the same sender or a similar topic is never enough, and when the evidence is partial the request stays open. In All mailboxes an email only ever relates to mail of its own mailbox. It costs no extra model call: the check is part of the batch that reads the changed conversation, an unchanged conversation is not read again, and a conversation read before its related email arrives is updated when either is read again. Mail is not always read in the order it was written (a first read of a mailbox goes newest first): an email that says something was done or called off, read before the request it settles, is kept as a quoted statement that is never shown, and is offered with the request when the request is read, under the same proof. A statement is forgotten after 120 days and with its conversation. |
| Reminder **...** menu | Opens a dialog in the middle of the screen with **Change time**, **Snooze**, **Dismiss** and **Open email**. **Dismiss** hides the reminder and never marks anything done. **Add reminder** takes a title, a date and a time that is still in the future and saves a manual reminder; it is never tied to an email unless the owner opened it from one. |
| Due reminder prompt | When a reminder the owner set comes due (on the Overview, or on a follow-up they track), one prompt appears at the top of the screen, on every One screen, with **Reminder**, the title, **Open**, **Snooze** and **Dismiss**. It stays until the owner chooses one: it does not close by itself, and it is still there after the tab is hidden and shown again. Several that came due together are one prompt with one row each. **Open** goes to Tasks. **Snooze** lists **Later today**, **Tomorrow** and **Next week** with the time each means and saves the new time; a time that did not save keeps the prompt and says **That did not save. Try again.** **Dismiss** closes that row only and writes nothing. A reminder is claimed once across devices, so it is never shown twice, and a reminder the owner already changed elsewhere leaves the prompt. It goes when the vault locks. A push notification when One is closed is not part of this prompt. |
| Card **Snooze** and **Dismiss** | **Snooze** offers **Later today**, **Tomorrow**, **Next week** and **Choose date and time**, with the time each means. The card leaves the list and the header count until then, comes back by itself, and comes back earlier if the conversation changes. **Dismiss** hides it without completing it and is remembered privately so a similar card from the same person ranks lower later; it is not a send, a label or a completion. Both are saved in the owner's vault and can be changed from Tasks. |
| What matters most | The model reads each conversation in its context (what is asked, what waiting costs, who is asking, the owner's own marks) and says how much it matters: **Urgent**, **Important**, routine or low, with one plain sentence of why. Code checks the claim (a level above routine needs a reason in plain words, and a number in it must be in the quotes; otherwise it is shown as routine) and orders by level first, then what is due now or soon (an overdue request up to two weeks old counts), then what is due later, then what has no date, then what is overdue by more than two weeks, then the owner's star, then the newest. A date alone never lifts an old low-stakes request above one that matters now, and a request that is overdue and critical still leads. **Urgent** and **Important** show as a small mark on the card (and with its reason on an update); the reason is repeated in **Why am I seeing this?**. No job title, relationship or example is built into the product. The same single model call that finds the actions gives the level, so it adds no call. |
| Stars and reactions | A starred or important conversation shows **Starred** or **Marked important** in the card's single badge (and only when the product's own **Urgent** or **Important** is not already there to say it); adding or removing the star is read by the next incremental sync and only that conversation is looked at again, including a mail older than the scan window. A Gmail emoji reaction shows as **{name} reacted {emoji}** and only adds context to the conversation it belongs to; it is never an approval or a completion and never creates a reminder alone. A provider with no reactions simply shows none. |
| First scan window | A newly connected mailbox goes straight to the board and is read over the last **7 days**, with no question and no setting on the screen. The window is saved with the mailbox before anything is read, resumes after an interruption and is never replaced by a wider scan. A mailbox that already has a window keeps it (an earlier pick of 24 hours, 30 days or 90 days, or the 21 days of a mailbox read before there was a window). Reconnecting a mailbox never asks, resets the window or starts a second first scan, and a second mailbox added later starts at 7 days on its own. |
| Shared Overview look-back | A shared-hub mailbox is read over the window kept on the owner's own Gmail connection, per Google account: an earlier pick (24 hours, 7, 30 or 90 days) or the 21 days of a mailbox connected before there was a choice, else 7 days. An unset range is saved before the first read. It follows the owner to another device and goes when they delete their account; it is never kept in a pod. Connecting a different Google account starts at 7 days. |
| Brief states | Each section says what happened: **One is looking over your mail** while One checks, with how many conversations it has read during a first scan; on the shared Overview and Follow-ups the first wait names its step (**Checking recent mail…**, **Reading your recent mail…**, **Working out what needs you across N messages…**) and shows no count it does not have; **No action found.** only after the whole mailbox was read and found nothing (it never counts messages or days); **No recent mail to check yet.** for an empty window; **No changes to report.**; a failed or slow check says **One couldn't check your mail just now. Try again.** or **Couldn't refresh. Showing what One found earlier.** (last on the page, so it moves nothing) with **Try again**, **Reconnect** or **Unlock** as the cause requires, and is never worded as an empty brief. |
| Brief isolation | Brief items stay in memory, scoped to the owner, Google account and vault session. After a full restart, Overview waits for a verified read. Encrypted Tasks and receipt snapshots can restore independently. Each Overview section retains the timestamp of its own last successful read. An answer for another account than the one shown is dropped; a late answer from a superseded read cannot land. One brief per owner runs at a time; the server caches a verified brief for five minutes by content. |
| Private Overview | A newly connected mailbox goes straight to the board and is read over its last 7 days with no question first; that window is saved with the mailbox's private sync state before anything is read, never widens by itself, and a mailbox that already has one (an earlier pick, or the 21 days of a mailbox read before there was a window) keeps it, so nothing resets. The mailbox is read for exactly that window, newest first, and nothing older: after that it is old. The first run pages through Gmail in short requests. Each one saves its place and what it found in the private agent, and the app asks again at once until that window is read, so a cut connection, a restart or a closed tab loses nothing. During that first read the sections say **Checking… N conversations read** (never a total for the whole mailbox, because only the recent window is read) and never **No action found.**. A conversation the model did not decide about, or whose findings could not be checked against the mail, is asked about once more at once (only that conversation) and, if it still cannot be settled, is kept as not verified and never recorded as having nothing for the owner; what was verified in the same conversation is kept. It is then looked at again after about 10 minutes, then 1 hour, then 6 hours (a conversation that needs mail from before the scanned window waits the longest), three tries in all. The owner is never shown a failure for it: no **Some updates could not be verified.**, no **Some actions could not be verified.** and no **Checking some … again.** line. Only what was verified is drawn, and an empty section never says **No changes to report.** or **No action found.** while something is still unsettled. The second ask carries the rules the first answer broke (a number or date that its quote does not carry, an empty title), and a change with no earlier value in its quote is kept as a plain update instead of being thrown away. Only the reason's code is logged, never the mail's words. Later runs ask Gmail only what changed since the saved position and look at only those conversations, whatever their age; a conversation whose messages did not change is not sent to the model again, and an action that is open stays until its conversation changes, however old it is. What was found is shown at once from the private agent's saved picture, on any device, before Gmail is asked. While Mail is on screen and visible, One checks again on its own a minute after the last check (polled every 15 seconds). Away from Mail it checks once after unlock and then leaves the private agent alone; opening Mail checks at once when the last check is over a minute old. A model call that drops is retried before the scan gives up, and a scan that fails is run again quietly (about 2, 6 and 14 seconds later) while the sections keep saying they are checking; **Try again** appears only after those tries, and an open screen then asks by itself after 1, 2, 5 and then every 15 minutes. **Recent updates** is not drawn until its list is ready, and says **Not checked yet.** with **Try again** if the scan stopped early; it is never blank. **Recent mail** sits under the three sections with its own **Search mail** field and loads by itself: no toggle to open. Recent and Search each return up to 12 results in the private mailbox. Follow-ups counts the selected grant’s tracked Tasks. |
| Private Mail reader | An email opens from its own text, read through the account-bound private read endpoint, so it never waits for or depends on the model. A **Summary** from the owner’s configured AI is requested beside it and appears above the **Email** when it arrives (**Summarising…** while it runs); if it cannot be made, the email is shown alone and nothing is worded as an error. A shortened source says **Showing the available portion of this email.** On the Overview the title of an item opens its conversation instead, read when it is opened. Draft reply opens a review dialog on Overview. The reply is written from the whole conversation (a long one is read from its start, its newest messages and everything the owner already said), today's date in the owner's time zone, and what One already worked out about it, as the person actually writing: the sign-off is a closing phrase plus the mailbox's verified display name: the name Gmail itself holds for that sending address (read once per mailbox from Gmail's send-as settings with the existing read access, and remembered, whatever the One account is), then the owner's One account name when the mailbox is that account's own address, then a name the mailbox's own sent mail shows, and with none of these there is no sign-off at all; a name is never taken from an address, from anyone else in the thread, or from the model, and is never a number. The text is short, never has a gap to fill in such as square brackets, and never promises, approves or states a figure the conversation does not hold; a draft that breaks those rules is sent back once and otherwise refused. One reply covers every request still open in the conversation. The dialog shows **To** and **From**, with a compact **Cc Bcc** control at the top right of the **To** line. It opens **Add Cc** and **Add Bcc** (and **Reply all**, shown only when the email had other people), and stays open once anyone is on Cc or Bcc, so everyone a reply goes to is on screen before it is approved. **Reply all** adds exactly the people already on that email, read from the email each time it is sent. **Add Cc** and **Add Bcc** take only addresses the owner types; nothing is inferred and no model chooses a recipient. There is no helper text under the draft. When a decision is truly missing, **Before you send:** says what, beside a draft that is still the most useful One could write. A draft already saved for that email opens at once and is never rewritten behind the owner's back: an edited draft stays as left, an older one says when it was written and offers **Write a new draft**, and only an old undated machine draft that still has a gap in it is written again. An old undated draft that was saved as one unbroken line is shown as paragraphs (greeting, body, sign-off) with every word unchanged, so the text in the box is exactly the text that **Confirm and send** sends. While the draft is read, the promise it is for is taken from the card's own verified finding (no model call), so **Save for review** only writes the Task: it attaches the draft to the open Task for that exact email, or creates one if there is none, and never creates a second Task for the same email. **Confirm and send** sends exactly that reviewed text at once through the pod's own authorized send (prepare, then confirm): there is no schedule and no waiting period, the button says **Sending…** while it works, and a second tap is ignored. The card moves only after Gmail confirms the email; a refused send keeps the draft and says nothing was sent; an answer that never arrived is settled against the owner's sent mail before anything is sent again, and is never sent over. **Sent.** appears as a notification at the top of the screen. Recording the sent reply on its card is built from the same verified finding, retried quietly, and never shown as an error; if it cannot be saved, the next **Confirm and send** finds the delivered email instead of sending it again. Under the message, **Attach** (a paperclip) opens the device's file picker for one or more files, and files dropped on the message are attached too. Each file is a compact row with its name, kind and size, **Attaching…** with a progress line while it travels, **Preview** where the browser can show it (a PDF, an image or plain text) and **Remove**. A file the reply cannot carry (a type Gmail refuses such as an executable, an empty file, one over 3 MB, more than 10 files, or more than 3 MB in all) is named with the reason and is never skipped silently. The file goes to the owner's own pod and is held there in memory only until the email is sent, removed or six hours pass (the files of a scheduled email are the one exception, below): never in Drive, the sealed log or a prompt. **Confirm and send** and **Save for review** wait until every file has arrived. The reviewed email lists each file by name, size and SHA-256; a prepared email that differs, or a file that expired or changed, is refused with nothing sent (**Remove it, attach it again and send. Nothing was sent.**). When the private agent was restarted and lost the files, **Confirm and send** first puts back the files this tab still holds, once, and only when each comes back with the same SHA-256, then prepares and sends the same reply; with any file no longer on this device the refusal above stands and nothing is sent. **Save for review** keeps the files named on the draft, and leaving a draft unsaved lets them go. A scheduled send carries its files too: when it is scheduled the private agent seals them in the owner's own storage, and deletes them once the email was sent, cancelled or can no longer go out. If they cannot be read back unchanged at that time, nothing is sent. Where the private agent is too old to keep files, scheduling is unavailable while a file is attached and says so. A send whose answer never arrived is remembered by its words and its files and is settled against sent mail that carries the same file names and sizes, so the same words with other files are a different email and the same email is never sent twice. A private agent that does not know files says so and attaches nothing. **Add Cc**, **Add Bcc** and **Reply all** are the owner's explicit choices, shown with **To** and **From** before sending. **Suggested replies** (two or three short ready replies, only when the email asks the owner a question or for a decision, written in the same call as the draft) fill the message when tapped, with no second model call and nothing sent; the default draft commits the owner to nothing they have not chosen, and tapping a suggestion over the owner's own edits asks first. A scheduled send (**Send one follow-up** then **Approve and schedule**) is unchanged. On Follow-ups, an approved send is followed on its card: **Sends <time>** while a scheduled send waits and **Waiting on them since <time>** once an email has gone out, both under In progress with **View send** or **View sent**; a send that did not go through returns to Needs you with its draft and says **Send did not go through**; **Confirm and send** is offered again, tells the owner to check Sent mail first, and stops the earlier send before the new approval replaces it. A follow-up that already has a send on record for the same promise is linked to that send, never doubled, and says **A follow-up is already on record for this.** When the pod refuses a send, the owner reads one short sentence (never a code): the pod’s own refusal is read from its answer. When a promised file arrives that the private agent cannot read (a type it does not read, too long, or no reader reachable), the follow-up is not completed. It stays open in Needs you as **A file arrived. Check it is the right one.** with **Review docs**; its reminders keep working and the watch stops reading it. The document dialog asks the owner to open the file and confirm, and only that confirmation completes the follow-up (cancelling its scheduled email first). A file that is read and is not the promised document does not complete the follow-up either, and the check never fails over an unreadable file. After unlock and confirmation of mailbox read access, Overview restores the last verified brief from the encrypted owner UI cache while the private agent refreshes it. The cache binds each brief to its mailbox and credential. Grant removal invalidates that replica. Recent mail rows stay in the unlocked session. |
| Shared hosting | Identical screens to a private mailbox wherever the hub can serve them: the same tabs, **Recent mail** on the Overview without a tap, and the Follow-ups list with no buttons around it. Nothing is added for a shared owner. Tracked conversations need the private agent, so a shared owner keeps the Follow-ups list. |
| Brief authority | Hub content routes (`CONTENT`), Shared owners, `gmail.readonly`, owner-authorized Mail reads. The model call is a tool-free, schema-only Email child (kill switch `KAI_MAIL_OVERVIEW_BRIEF_ENABLED`). Mail text never triggers a tool, a send, a label or a navigation. |
| Secondary tools | Retired from the Overview. The Overview is **Needs your attention**, **Reminders** and **Recent updates** only. There is no **Search mail** field, **Search** button, **Recent mail** list, **View more**, **Updated {time}** line or **Refresh**. The readers behind them stay: `POST /api/one/mail/overview/recent` and `search`, source opening and the reader sheet still serve a card's **Why am I seeing this?**, **Reply**, and **Track a conversation**; the brief stays current by background synchronization and shows saved findings first. **Compose** remains on a shared connection. There is no **Browse mail** toggle and no **Write with One**. |
| **View more** | Appears only when the provider reported more mail than the page. It re-reads up to 25 rows. At 25 the note **Showing the newest 25 in your Inbox. Search to find older mail.** replaces it; there is no continuation, total or **All mail** claim. |
| Open a row | `POST /api/one/mail/overview/open` with the row's `source_id`. The row opens in place with **Back** to the same list and row. The body is readable text from the same extractor One's mail reads use, rendered as a text node: no markup, remote images or links. Reading is `gmail.readonly` GET only, so it does not mark read, label, archive, delete or complete anything. |
| `source_id` | `ms1.` plus an authenticated, opaque encryption of the Google account and message, bound to the owner. Deterministic and non-expiring: a row keeps its identity across refreshes, reorders and searches. It is an identity, not an authority: every use needs the vault owner, an unrevoked grant and the same Google account, and re-reads the message. The browser never holds a Gmail id or a list position. |
| **Reply** | `POST /api/one/mail/overview/reply-source` mints a fresh 15-minute `rs1.` reply reference through the existing reply service (the same one One's reply tools and `/email/send` use), then hands off to the reviewed card with the server-derived recipient and subject, an empty body and the reference. Replies are refused for mail the owner sent, Trash, Spam and drafts, with the service's own words shown. Gated by the same two switches as sending. No attachment or reply-all. |
| Reply that outlasts its reference | The handoff also carries the stable `ms1.` source id and the Google account, so the 15-minute reference is renewed from the same original email (`POST /api/one/mail/overview/reply-source` again) about two minutes before it expires while the card is open, and when the tab becomes visible after being away. Renewal reads the original email only: it never touches the text being written and never sends. A renewal that would change the recipient or subject is held, not swapped in. If a reference still expires before **Send** (a closed laptop, an offline tab), the server refuses it before anything is sent, Mail renews it from the same source and the failed attempt reads **Your reply was refreshed from the original email. Nothing was sent. Review it, then send it.**, with **Review again** returning the same text on the same message. A renewal refused for another reason (original deleted, account changed, Mail reconnect needed, replying switched off) says so and also states that nothing was sent. |
| **Compose** / **Write with One** | **Compose** (inside the reader) hand One an explicit `mailCompose` intent (owner, Google account) and open the existing draft card empty. The card keeps recipient review, the editable body, the explicit **Send**, the connect/allow-sending gap and send-status recovery (`sending`, `sent`, `failed`, `outcome_unknown` are existing delivery states). It never sends on its own, and an opened, edited or declined draft completes nothing. |
| States | **Loading your mail...**; **No mail in your Inbox.** (verified empty only); **No matching emails.**; refresh failure with rows kept **Couldn't refresh your mail. Showing what we loaded earlier.** plus **Try again**; no rows **Couldn't load your mail. Try again.**; lost access **Your mail connection needs attention. Reconnect to continue.** with **Reconnect**; a different account **Your mail account changed...**; an unavailable email **That email can't be opened. It may have been deleted or moved.** A failed read is never worded as an empty Inbox or **up to date**. |
| Isolation | Rows are kept in memory only, keyed by owner, Google account and vault epoch, and purged on sign-out, disconnect, vault change and account change. A response for another account than the one shown is dropped, and so is a late response from a superseded request. Rows survive only an ordinary refresh failure for the same account; lost access, a different account or withdrawn reads clear them. The submitted search and open email are remembered for returning from a reply. |
| Hosting and gates | Hub content routes (`CONTENT`) for Shared owners; a privately hosted owner gets `409 AGENT_PRIVATE_RUNTIME_REQUIRED`. Reads use owner-authorized Mail reads (`gmail_chat_reads`). Responses are `Cache-Control: private, no-store`; logs carry codes only, never mail or the query. |
| Receipt state on Overview | The Overview reads no receipt list and no scan. It reads only the price rises One's mailbox check already saved in Receipts (device-local, encrypted, no network); receipt loading never gates or delays it, and the mailbox check itself runs only while Receipts is open. |

Sources: [Overview brief](../../components/gmail/mail-brief.tsx),
[Reminders](../../components/gmail/mail-reminders.tsx),
[card menu](../../components/gmail/mail-card-menu.tsx),
[reminder model](../../lib/mail/mail-reminder-model.ts),
[Mail header and mailbox menu](../../components/gmail/mail-header.tsx),
[message list](../../components/gmail/mail-message-list.tsx),
[opened message](../../components/gmail/mail-thread.tsx),
[Overview state](../../lib/mail/use-mail-overview.ts),
[Overview client](../../lib/mail/mail-overview-client.ts),
[Compose/Reply handoff](../../lib/mail/mail-compose-handoff.ts),
[Reply renewal](../../lib/mail/mail-reply-binding.ts),
[Renewal timer](../../lib/mail/use-mail-reply-renewal.ts),
[Overview service](../../../consent-protocol/hushh_mcp/services/mail_overview.py),
[Overview routes](../../../consent-protocol/api/routes/one/mail_overview.py),
[connect/disconnect owners](../../components/gmail/gmail-receipts-page.tsx),
[connection service](../../lib/services/gmail-receipts-service.ts),
[shared connector store](../../lib/profile/gmail-connector-store.ts).

## All mailboxes

With two or more readable mailboxes, Mail opens as **All mailboxes** unless the owner switched one off before. One mailbox is never All mailboxes.

| Rendered control/content | Effect and every branch |
| --- | --- |
| Mailbox menu | A switch for each mailbox, with what needs the owner, or in the Inbox what is unread. Any mix can be on; the last one on cannot be switched off. Mail shows the mix at once, and the menu stays open. A mailbox already read costs no Gmail read; while a new one is read, what is on screen stays. The choice is remembered per owner on the device. With every one on, a mailbox connected later is shown too. |
| Needs your attention, Reminders, Recent updates | Every readable mailbox's items in one list, in the order one mailbox uses (how much it matters, what is due, the owner's star, newest). The attention card face gives the sender its own line. Open the card to see its mailbox name and full address under **Mailbox**. The card's controls also announce that name to assistive technology. Updates and reminders keep a visible mailbox line. The same email in two mailboxes is two items. |
| Mailbox status | Only a mailbox that **Could not check** is named, with **Try again**. It never hides or delays the others. Choosing it opens that mailbox alone. |
| First scan | Each newly connected mailbox starts at seven days. A mailbox with a saved range keeps it, including through reauthorization. |
| Decisions | A snooze, dismissal or reminder on an item is saved for the mailbox that item came from, never for the one open. **Add reminder** has no mailbox of its own and is kept with the working mailbox. |
| Opening an email, drafting | An email is read from its own mailbox. **Draft reply** and **Reply** open the mail window for that mailbox, without leaving All mailboxes. |
| Receipts | Works in one mailbox at a time and shows no list of mailboxes: that mailbox is the default one, and the header menu changes it. There is no **Receipts for** picker. |
| Cost | Opening All mailboxes asks no model question. Each mailbox is read with its own cached check; a mailbox with nothing new costs one cheap read. |

An intentional horizontal swipe on a phone advances one attention card and settles at the card's leading edge. Short incidental movement returns to the current card. Vertical scrolling stays with the page.

The two attention card portraits match the received message's sender address and the connected mailbox address separately. The address-to-photo match uses active Hussh Connections and the viewer's verified account addresses. The join happens in the browser and uses the exact address attached to the card's source message. Initials cover older evidence without an address, unmatched people, and unavailable images. Viewing cards adds no Gmail reads.

Sources: [All mailboxes model](../../lib/mail/mail-all-mail.ts),
[session lanes](../../lib/mail/private-mail-session.tsx),
[private Overview](../../components/gmail/private-mail-overview.tsx),
[mailbox status](../../components/gmail/mail-mailbox-status.tsx),
[mailbox tag](../../components/gmail/mail-origin-tag.tsx),
[header](../../components/gmail/mail-header.tsx).

## Follow-ups section

| Rendered control/content | Effect and every branch |
| --- | --- |
| **Follow-ups** | Everything that waits on someone else, from the same read as **Needs your attention** (no second request): the emails One found, then the conversations it tracks. The first two are shown, with **Show all N**. A shared connection lists only the emails. |
| States | **Nothing is waiting on someone else.** only after a read that found nothing; a failed check shows its cause with **Try again**, **Reconnect** or **Unlock** and never reads as empty; items stay on screen when only a refresh fails. |
| A later email changes a watched follow-up | A follow-up that is being watched is also settled by a later email in another conversation, under the same proof as Overview's related mail. If the sender withdrew the request or it was done elsewhere, the card moves to **Done** with **A later email withdrew the request.** or **A later email settled it.**, **View later email** in its menu opens that email, and the follow-up's reminder is cancelled. If a later email moved the date, the same card takes the new day, once, and stays where it is with its reminder; nothing is made twice. Nothing here sends mail or asks the model: it reads findings already saved for the mailbox. A follow-up that is not being watched is never changed. |
| Follow-up menu | Only what applies to the row: **View conversation**, **View reply** or **View sent email** (finished rows that have one), **Why am I seeing this?**, **Plan follow-up**, **Move to in progress** or **Move to needs you**, **Snooze** (asks until when, and never offers the same time twice), **Mark done**, **Dismiss**. A saved change is one revision; **Undo** restores the row only while nothing else has changed it since. |
| Links in an opened email | **View email** and **View reply** open the message with each link as the same short blue link to the full address (see **Why am I seeing this?** on the Overview), in a new tab with no referrer. The sender's text is otherwise shown unchanged. |
| KYC requests | Not listed here and not linked from here. Requests for the owner's personal details have their own screen (`/one/kyc`); Follow-ups lists only the mail that needs a reply or a follow-up. |
| Changes outside this section | Receipts is unchanged except that it opens a named finding on request (`reviewRequest`, once per request); Follow-ups reads no Calendar follow-up monitor, and Mail Overview works with Mail connected on its own. |

Sources: [Follow-ups](../../components/gmail/mail-followups-screen.tsx),
[tracked rows](../../components/gmail/mail-followups-board.tsx),
[conversation](../../components/gmail/mail-thread.tsx),
[attention card and sections](../../components/gmail/mail-brief.tsx),
[Why am I seeing this? sheet](../../components/gmail/mail-brief-why.tsx),
[email links](../../components/gmail/mail-linked-text.tsx),
[link labels](../../lib/mail/email-links.ts),
[brief and Receipts panel](../../components/gmail/mail-brief-panel.tsx),
[header](../../components/gmail/mail-header.tsx),
[brief client](../../lib/mail/mail-brief-client.ts),
[brief state](../../lib/mail/use-mail-brief.ts),
[price-rise wording](../../lib/mail/receipt-price-update.ts),
[brief service](../../../consent-protocol/hushh_mcp/services/mail_overview_brief.py).

## Receipts tab: scan, rows, filters and detail

### Scan and collection states

| State/control | Exact content and result |
| --- | --- |
| No connection | Shared connection card and Connect/Reconnect actions. Saved encrypted receipts can still render after disconnect when authority and snapshot exist. |
| Connected entry | `ReceiptSyncToolbar` shows **Saved receipts** when a verified device snapshot exists, otherwise **Your receipts**. Open the encrypted saved snapshot first. An eligible connected, unlocked workspace automatically refreshes a stale snapshot after successful restore; online/visibility/lifecycle wakes use the existing resource freshness gate. A failed restore stays unknown and never starts a scan. |
| Toolbar status | **Opening saved receipts…** during restore/opening, **Checking Mail for receipts…** before progress, **{checked} mail message(s) checked · {found} receipt(s) found** while reading, **Saving {N} receipt(s)…** while saving, **Some Mail remains unchecked · Updated {date/time}** for partial saved coverage, **Updated {date/time}** for complete saved coverage, **New receipt updates aren’t available with this setup yet.** when disabled, **Ready to check for receipts.** when idle without a saved snapshot. Resource error takes precedence over idle/updated text. Progress counts describe the scan, not a durable saved-collection count. |
| Toolbar **Try again** | Present only with a recovery callback. `onRestore` takes precedence over `onRefresh`: restore failure retries device hydration; update failure retries the provider update. Disabled/busy during refresh or restore. No new polling owner or automatic retry after failed hydration. |
| **View details** | Present only for migration or disabled updates. Opens **Receipt updates** dialog. Disabled description: **New receipt updates aren’t supported by your current setup yet. You can still open saved receipts found on this device.** Other migration description: **Your receipt sync continues while private receipt processing is prepared. New Mail is checked automatically when you return.** Shared note: **Earlier saved history is kept separately when its original Mail account can’t be verified.** **Manage Mail** closes and opens the Profile connector destination with focus handoff; **Got it**, outside, Escape or Back closes without a request. Inactive tab closes it. |
| **Recent receipts** | Section renders when Receipts is active and connected or saved rows exist. Missing authority shows **Set up or open your private vault to view synced receipts.** / **Set up vault**. |
| Cold loading | Busy/live skeleton **Loading receipts** with screen-reader sentence **Loading your receipts. Mail remains available while the list is prepared.** Eight placeholder rows; placeholders are not records. |
| In progress | **Looking through your recent purchases…**. Percentage is clamped to 5–95 while active from `(page−1)/maxPages`; it is not provider-wide completion. |
| No current saved account | **No current-account receipts are saved on this device yet.** after successful empty restore with no verified scan. |
| Completed empty | **No receipts were found in the Mail checked.** after a verified empty scan. The source-owned partial/limit and still-finishing notices qualify scan coverage without fabricating an empty purchase history. |
| Failed scan | **Couldn’t finish scanning your receipts.** / **Try again** retries recorded failed page; keep existing records when available. No unconditional reset of saved receipts. |
| Lost provider authorization | **Mail needs to be reconnected before it can sync your receipts.** / **Reconnect Gmail**; another ordinary read is not offered as the repair. |
| More provider pages | **Load older receipts** / **Check older Mail** JSX remains for compatibility, but current `hasMore` stays false and the resource owns signed-cursor continuation. The manual provider-page control is unmounted at this baseline. |
| Unavailable scan | **Receipt sync is not available for this account right now.** or **Open your private vault before scanning Mail receipts.** |
| Setup sync action | **Sync receipts**, **Syncing receipts…**, and **Sync unavailable** are shown in setup as applicable. The Mail workspace refreshes automatically and offers contextual recovery when needed. Disconnect is available in **Manage mailboxes** on every tab. |

`handleSyncNow` admits only current owner, connected inbox, unlocked owner token
and open receipt-read admission. An abort-controller ref closes the double-click
window before React renders busy. Scan is bounded to 50 pages; each service call
is at most six messages. Active-scan and retryable page errors each have two
bounded retries with 750ms waits. A valid continuation cursor, account identity,
current token, vault epoch and load sequence fence every completion. Leaving,
disconnecting or authority change aborts/suppresses stale work. Do not reinterpret
partial coverage as a complete inbox or purchase history.

Sources: [scan orchestration and collection states](../../components/gmail/gmail-receipts-page.tsx),
[scan protocol validation](../../lib/services/gmail-receipts-service.ts),
[toolbar](../../components/gmail/receipt-sync-toolbar.tsx),
[saved resource](../../lib/services/mail-receipt-resource-service.ts).

### Every table control and row projection

| Control/row | Provenance, logic and click result |
| --- | --- |
| Search | Placeholder **Search receipts**, accessible **Search table**. Trim/lowercase match against projected `searchText`; local only, reset display page. It searches loaded/saved receipts, not the entire provider inbox. |
| Filter **All** | All current rows. No request. |
| **Paid** | `status === paid`; local. |
| **Due** | Currently always returns no rows: backend has no general payment-due lifecycle. It does not infer Due from renewal, attention or absent amount. This visible limitation is intentional source truth. |
| **Overdue** | `status === overdue`; local. |
| **Upcoming** | `status === renewal_due` or `trial`; local. |
| **Cancelled** | `status === cancelled` or `refunded`; local. |
| Month group | Receipt date descending, localized month/year (or **DATE UNAVAILABLE** for invalid/missing date); source label is preserved, with 12/18/600 source-group typography rather than old uppercase/monospace decoration. Group only the current display page. |
| Merchant title/logo | `buildRecentReceiptRows`/saved row projection: verified merchant identity, brand/category/generic fallback. Logo failure falls back locally. An arbitrary merchant label does not become a trusted external domain. |
| Row status/secondary | Projected `status,category,recurrence,attentionState,attentionReason,attentionIsPrediction,receiptDate`. Exact status/document/identifier vocabulary comes from [presentation owner](../../lib/profile/gmail-receipt-presentation.ts). |
| Amount | Projected `currency,amount`; missing **—**, and the row says **Amount not found** (not on a cancellation, which has none to find). A payment whose amount is known but not its currency, such as a bare **$**, says **Currency not stated**. Both stay out of the month's total, which says **N not counted**. Zero must remain an amount rather than disappear. |
| Receipt row | Selects stable group and primary source key, stores actual opener; opens adaptive detail. A row already carrying validated `source_evidence` reuses it with **no detail API call**. |
| **Previous** / **Next** | Local pagination, ten grouped rows/page, accessible **Receipt pagination**, live `{currentPage} / {pageCount}`. Hidden for one page; disabled at first/last. No provider scan, API or persistence. Page clamps after filtering. |
| Detail **Try again** | Increments attempt to retry selected detail; not a send, rescan or new receipt. |
| Detail close / X / Back / Escape | Shared adaptive surface dismissal closes selection, aborts its detail effect and restores recorded row focus. No receipt mutation. Bounded surfaces can also expose outside dismissal; available mechanisms depend on presentation, not every mechanism on every device. |
| **Visit merchant** | Only for verified `homepageUrl`; `openExternalUrl` delegates to browser/OS. No Mail mutation. Failure **We couldn’t open the merchant website. Please try again.** |

### Detail content: every field and optional block

Title/eyebrow: **Receipt details**, merchant display name or **Receipt**;
description amount or **Not available**. Status **Loading receipt details…**;
failure displays safe returned/fallback error and **Try again**. Fields with
blank values are omitted; they are not editable form rows.

| Label/block | Response/projection |
| --- | --- |
| **Amount** | Detail `currency,amount`; unavailable **Not available**. |
| **Status** | Group status first, then detail status → shared status label. |
| **Attention** | Group/detail attention state, reason and prediction flag → attention label; prediction is visibly qualified. |
| **Category** | Detail category; `Other` → **Uncategorized**. |
| **Document** | Group/detail `document_kind` → document label. |
| **Recurrence** | Group/detail recurring → **Recurring**, one_time → **One-time**, unknown omitted. |
| Identifier row | Group identifiers first, detail identifiers next; payment → **Payment reference**, other kinds use shared identifier labels. Fallback `identifier_kind,identifier_value,order_id`. |
| **Details** | `short_detail`, omitted if identical to displayed excerpt text. |
| **Date** | Explicit `transaction_date`; if undefined, formatted receipt/Gmail/created date fallback. |
| **Due / renewal** | Group attention date first, then detail attention date. |
| **Received** | Formatted `gmail_internal_date \|\| created_at`. |
| **Confidence** | `classification_confidence × 100`, rounded percent; missing omitted. |
| **Sender** | Unique nonblank `from_name,from_email` joined ** · **. |
| **Subject** | Detail `subject`. |
| **Activity** | Only multiple timeline events: document label or **Purchase update**, **Fulfilment update**, **Refund**, **Cancellation**, **Receipt update**; formatted date and optional bounded passage. Timeline rows do not have individual action handlers. |
| Email excerpt | Returned `email_excerpt.label,text`, formatted whitespace-preserving passage. It is provider-derived content, not app-owned static prose. |
| **Source evidence** | `source_evidence[]`, each kind underscores converted to spaces and capitalized, ** · **, extracted text. No source-evidence click endpoint. |

Saved receipt detail without locator, live connection or network returns local
fields and **Saved receipt details are available. Reconnect Mail or sync again
to load the original email and source evidence.** A failed live detail for an
existing saved row falls back to that same message. Live response must match
requested source; otherwise **Mail returned details for a different receipt.**
Missing authority: **Open your private vault to view this receipt.** Old owner,
account, token, epoch or aborted request cancels detail publication.

Sources: [table, filters and detail](../../components/gmail/gmail-recent-receipts.tsx),
[detail loader](../../components/gmail/gmail-receipts-page.tsx),
[merchant identity registry](../../lib/mail/receipt-merchant-registry.ts),
[presentation and grouping](../../lib/profile/gmail-receipt-presentation.ts).

### Receipt vocabulary and remaining exact copy

| Placement | Literal values |
| --- | --- |
| Retained unmounted sync hero | **Your receipts**, **Start sync**, **Scanning** and the decorative category examples remain in `GmailReceiptOnboardingHero` source, but the connected Receipts mount renders `ReceiptSyncToolbar`. They are not current first-visit controls or progress. |
| Mounted toolbar/status | **Saved receipts** / **Your receipts** with the state-specific status, **Try again**, and conditional **View details** above. `profile.gmail.restore_saved_receipts` and `profile.gmail.sync_now` remain distinct voice actions. |
| Successful acknowledgement | Inline **Receipts updated.**; toast **Receipts updated**. |
| Device persistence failure | **Receipts are visible for this session, but couldn't be saved on this device. Sync again before reloading.** No automatic provider rescan. |
| Table empty/filter accessibility | **No receipts match this view.**; tablist **Receipt status filters**, list **{selectedFilterLabel} receipts**. |
| Status | **Paid**, **Overdue**, **Refunded**, **Cancelled**, **Trial**, **Delivered**, **Payment failed**, **Service suspended**, **Renewal due**. |
| Attention | **Overdue**, **Payment failed**, **Service suspended**, **Renewal due**, **Needs review**, **Needs attention**, **Coming up**; append ** · Predicted** when applicable. |
| Document | **Invoice**, **Receipt**, **Payment confirmation**, **Order confirmation**, **Booking**, **Fulfillment update**. |
| Identifier | **Order**, **Invoice**, **Receipt**, **PNR**, fallback **Identifier**; payment array entry **Payment reference**. |
| Detail fallback | **We couldn't load this receipt right now.**; excerpt label **Email preview**. |

Ordinary connected Receipts restores memory/device state first. After successful
restore, a connected and unlocked stale resource refreshes automatically. Fresh
entries do not rescan; wake/return uses the five-minute resource gate. A running
scan can continue across Mail tabs. `receiptSyncAvailable` is derived from
connected + unlocked owner-token + account + `receipt_sync_available !== false`;
do not equate displayed rows with a durable write or a completed provider pass.

## Mail onboarding, Google authorization and status copy

### Setup and completion

| Step/control | Content and result |
| --- | --- |
| Opening | Setup opens on the connection, with no introduction before it: **Gmail not connected**, what Mail shows, **Lets One read, organize and send mail from the account you pick.**, **Connect Gmail** and **Skip Mail setup**. |
| Preparing | **Preparing Mail setup…**; disabled-capability recovery **Opening setup…** replaces to `/one/setup`. |
| Connected setup | Header sync action and **Disconnect** confirmation; footer **Finish Mail setup**. Footer disabled during connector action and busy during coordinator settlement. |
| Disconnected setup | **Skip Mail setup**; **You can connect Gmail from setup whenever you are ready.** Skipping does not record verified Gmail completion or disconnect an existing grant. |
| Finish | Revalidate current setup journey/version, verify connector readiness, settle `gmail` completed and mark explored. Root onboarding returns `/one/setup`; independent post-onboarding entry can return `/one`. |
| Skip | Root journey settles callback state `none` without completed Gmail; independent setup records declined capability. No Gmail send or new provider consent. |
| Setup conflicts/failures | **This setup could not be prepared. Please try again.**; **Setup could not be saved. Please try again.**; **Setup changed in another session. Please try again.** |
| Local action guards | **Sign in to continue setup.**; **This setup is already being settled.**; **This setup is still saving. Wait for it to finish.**; **Complete the required gmail step before finishing setup.**; **A different setup is active. Returning to setup.** |
| Connect action guards | **Open Mail setup before connecting Gmail.**; **Gmail connection is already being prepared.**; **Use the Connect Gmail button to open the secure Gmail connection window.**; **Gmail connection is open in its secure window. Finish setup after it verifies.** These are local/voice action summaries, not additional rendered buttons. |

Sources: [Gmail setup route](../../app/one/setup/gmail/gmail-onboarding-setup-client.tsx),
[setup copy](../../lib/onboarding/capability-setup-copy.ts),
[setup coordinator](../../components/onboarding/setup/setup-capability-coordinator.tsx),
[completion footer](../../components/onboarding/setup/setup-completion-footer.tsx).

### OAuth: each affirmative, negative and uncertain outcome

| Step | Actual request/effect and recovery |
| --- | --- |
| Connect/Reconnect click | `handleConnectGmail` defaults purpose `send`. The initial grant asks `gmail.readonly` and `gmail.send`; it does not authorize automatic sending. Compose/modify scopes remain deliberate separate upgrades. |
| Web popup | Create safe attempt and open window synchronously from click, then start OAuth. With blocked popup, persist safe attempt and use full-page redirect. If correlation cannot be safely stored, **Mail sign-in could not be started safely. Please allow popups or try again.** No unsafe completion fallback. |
| OAuth start inputs | Current owner, Google-provider email as optional login hint, `include_granted_scopes` true for send or Google sign-in; validated environment-derived redirect ending `/one/profile/gmail/oauth/return`. |
| Setup provider departure | Bootstrap only onboarding, verify active unresolved Gmail capability, version-write external-connector journey and callback-attempt ID before persisting browser intent. Provider opening is not setup completion. |
| Native | Start → `HushhAuth.connectGmail({serverClientId,purpose,preserveModify})` → server-auth-code completion → force-refresh status. Retain already granted modify permission. Missing config/code: **Mail OAuth is not configured for this environment.** / **Google did not return a Mail authorization code.** |
| Native success/failure | **Gmail connected. You can read and send after reviewing each email.**; fallback **We couldn't connect Gmail right now. Please try again in a moment.** |
| Web start failure | Close popup, clear correlation/busy; sanitized fallback **We couldn't start Gmail connection right now. Please try again in a moment.** |
| Popup callback | Accept settlement only from same origin, exact popup and attempt. Storage fallback is attempt-bound too. Send-purpose success additionally requires `send_permission_granted:true`, not just Google returning successfully. |
| Verified popup success | **Gmail connected. You can finish setup when ready.** |
| Google success, unverified connection | **Google authorization finished, but Mail is still connecting. Check again in a moment.** |
| Provider cancellation/failure | **Gmail connection was cancelled.** / **Gmail connection could not be completed.**; no disconnect or completed-setup claim. Provider-owned captions are not authored Yes/No buttons. |
| Popup manually closed | Force-check actual connection and reconcile setup attempt before settling. If still unverified: **The Mail window closed. You can try again whenever you are ready.** |
| Popup two-minute timeout | Close popup, reconcile: **Mail is taking longer than expected. Check your connection and try again.** |
| Callback pending | **Connecting your Gmail…**; after routing **Opening Gmail…**. BYOC callback displays **Setting up your cloud. This can take a few minutes…**. Missing authenticated owner goes to login; mismatched popup owner closes. |
| Callback missing code/state | **Missing OAuth code or state. Start Connect Gmail again from Mail.** |
| Explicit provider error | **Gmail connection needs attention**; provider `error_description` or `error`, fallback **Google OAuth authorization was denied.** Access denied is cancellation. |
| Direct callback completion | Exchange can continue after immediate Mail navigation. At 35s timeout reconcile status up to five times, two seconds apart. Recoverable replay/used-code errors check actual status before another claim. Reload/cold callback does not preserve memory-only unlocked vault authority. |
| Completion validation | **Mail authorization did not grant sending permission.** / **Mail authorization did not create an active connection.**; generic **Gmail connection could not be completed.**; store fallback **Gmail connection could not be completed. Try again from Mail.** |
| Callback recovery | **Back to setup** for correlated setup, else **Back to Mail**; route replace only. Starting another OAuth attempt requires a fresh Connect click. |

Sources: [connect and popup lifecycle](../../components/gmail/gmail-receipts-page.tsx),
[popup ownership](../../lib/profile/gmail-oauth-popup.ts),
[callback implementation](../../app/profile/gmail/oauth/return/page-client.tsx),
[OAuth service and scopes](../../../consent-protocol/hushh_mcp/services/gmail_receipts_service.py).

### Shared status-card literal inventory

This card is visible in disconnected panes and setup. Connected Overview has
the smaller account card. Status is shared; each title/helper is a projection
of the same connector status, not another endpoint.

| State | Title / detail / helper |
| --- | --- |
| Loading | Eyebrow **Gmail**; **Checking your Gmail status**; **Your Gmail connection details will appear here when ready.** Busy accessible label **Checking your Gmail status**. |
| OAuth pending | **Finishing Gmail connection**; **Your Gmail connection is being verified.** |
| Unconfigured | **Mail isn't available here**; **Receipt sync is not enabled for this workspace.** |
| Needs reauthorization | **Reconnect Gmail**; **Refresh access to keep receipts syncing.**; optional last-updated helper. |
| Backfill | **Loading older receipts**; **Recent receipts are ready.** |
| Bootstrap/active sync | **Syncing receipts**; **Fetching your latest purchases…** |
| Failed connected sync | **Sync failed**; sanitized error or **Please try again in a moment.** |
| Settled connected | **Receipts are up to date** when timestamp exists, else **Gmail connected**. Helper **Last updated {relative}.**, **Last updated {absolute}.**, or **Sync when you want the latest receipts.** Connected-address detail is suppressed here when page header already shows it. |
| Status error | **Couldn't check Mail**; fallback **We couldn't check your Gmail connection right now. Please try again in a moment.** |
| Disconnected | **Gmail not connected**; **Syncs receipts to build your private shopping memory.** |
| Optional count | **{n} receipt** / **{n} receipts**, only current connected owner/account projection. |
| Scan helper | **Scanning Mail for receipts. Your list will refresh here when it finishes.** |
| Stale helper | **Mail is still running in the background. This status may lag behind for a bit.** |
| Recovery controls | **Connect Gmail**, **Reconnect Gmail**, **Retry Mail status**. Retry only with status error; force-refreshes metadata without Google consent. Busy/loading disables applicable controls. |

Timestamp precedence is run `completed_at`, `started_at`, `requested_at`, then
status `last_sync_at`. Auth-like errors map to **Reconnect Mail to continue
syncing your receipts.** Empty/technical/over-180-character errors use safe
fallback; short safe server messages can remain dynamic. Recoverable interrupted
old syncs retain saved receipts rather than implying lost authorization.

Sources: [status card](../../components/gmail/mail-kyc-connect-entry.tsx),
[status presenter and sanitation](../../lib/profile/mail-flow.ts).

## KYC screen: profile intake, monitoring and requests

### Profile intake and exact pasted-profile content

| State/control | Exact English, operation and branch |
| --- | --- |
| Checking intake | Busy **Checking KYC setup**; **KYC requests** / **Getting your KYC workspace ready.** `hasCompletedIntake` reads private memory and legacy completion signal; read failure permits queue access because unreadable does not prove incomplete. |
| No vault | **Set up KYC**; **Open your private vault before importing details for future KYC replies.**; **Open private vault** invokes existing Mail vault dialog. |
| Intro card | **Build your KYC profile**; **Paste your profile details to automate future KYC responses.**; decorative, aria-hidden **Name**, **Address**, **Employment**. |
| **Paste details** | Opens ordinary Dialog; no API call. |
| Dialog title/description | **Paste your profile details**; screen-reader **Paste your profile details so One can prepare future KYC replies.**; visible **Provide your information so One can securely parse and automate your KYC documents.** |
| Textarea | Placeholder **Paste your profile details here…**, accessible **KYC details**; memory-only draft, disabled saving. |
| **Copy AI prompt** | Accessible **Copy prompt to clipboard**; local clipboard operation. Success **Prompt copied.**, label **Copied** for two seconds; failure **Couldn't copy the prompt. Try again.** No automatic external-AI request. |
| Clipboard helper | **· Optional**; **Use in your AI app. Then paste the reply here.** |
| **Save profile** / **Saving…** | Requires owner/key/token, nonblank trimmed details, and no save-started ref. `saveProfile({profile:{aboutMe},...owner authority})`. Immediately marks ready, closes dialog and clears draft, before background write settles. |
| Save feedback | **Saving your KYC details privately in the background…**; success returned message or **KYC details saved privately.**; failure returned message or **We couldn't save your KYC details to Memory. Nothing new was added.** |
| **Skip for now** | Disabled saving; closes and sets in-memory deferred flag. Shows request workspace without profile save. |
| X / Escape / outside / close | Shared ordinary Dialog close, accessible **Close**. Closes without save/defer; typed draft remains in component memory. |
| Footer | **Encrypted with 256-bit AES · Stored in your private vault**. This is authored text; it does not prove that the optimistic background write has completed. |

The exact copied prompt is:

> Summarize my personal and KYC details as simple Markdown bullet points under Facts, Preferences, and Commitments. Note anything uncertain or missing. Do not include passwords, PINs, security codes, or authentication keys.

Intake save uses the existing Soul.md memory path: guard current owner, load
memory, protect credentials, prepare bounded source suggestions with
`POST /api/pkm/memory/proposals`, body
`{user_id,message,current_domains,current_manifests,memory_profile}` and owner
bearer. Optional ingestion/chunk headers bind multi-chunk preparation. It then
stages `completeKycIntake:true` with shared encrypted checkpoint/sync and
`POST /api/pkm/store-domain`; exact encrypted payload/CAS and cache reads remain
in the [Memory contract](./profile-memory.md). Legacy identity completion is
read-only compatibility, not a second write target.

Returned service messages include **Date of birth must be a real past date.**,
**Identity details need an unlocked vault before they can be saved.**,
**Private memory unavailable.**, **Private memory is still syncing.**,
**The full summary couldn't be processed. Nothing new was added; retry the import.**,
**No private details could be recognized. Edit the summary and try again.**,
**Your details are available in memory.md and syncing privately.**, and
**Your details could not be added to memory.md.** A rejected/incomplete semantic
preparation does not become a successful encrypted save.

Sources: [intake wrapper](../../components/gmail/gmail-verification-onboarding.tsx),
[profile hero](../../components/gmail/kyc-profile-hero.tsx),
[paste dialog](../../components/gmail/kyc-paste-details-dialog.tsx),
[intake service](../../lib/services/kyc-identity-profile-pkm-service.ts),
[proposal wire](../../lib/agent/agent-pkm-memory.ts),
[memory staging](../../lib/pkm/markdown-memory.ts).

### Monitoring, active requests and activity: every control

| Rendered state/control | Copy, read provenance and effect |
| --- | --- |
| Heading and description | **KYC requests**; disabled **One checks emails for KYC requests. You approve before sending.**; turned off for the owner after a mailbox grant reset (`needs_restart`) **We turned KYC monitoring off because we couldn’t confirm it was for this Gmail account. Start it again to keep checking.**; enabled **Review requests and approve every reply before it sends.**; badge **On**. |
| **Start monitoring** | Opens confirmation only. Helper **Stop anytime.** Locked label **Unlock to start** invokes vault and records explicit missing-authority error without preference PATCH. |
| Enable confirmation | **Start monitoring?** / **We’ll look through recent Gmail emails for KYC requests. Nothing is shared or sent without your approval.** |
| **Not now** | Closes, no PATCH or scan; disabled while updating. |
| Confirm **Start monitoring** / **Starting…** | PATCH preference enabled; prevent primitive auto-close until handler settles, then closes in `finally` even on failure. Does not wait for scan. Automatic scan is a subsequent effect. |
| **Check now** / **Unlock to check** | Stream scan or vault prerequisite; busy **Looking…**, disabled loading/scanning. Checks recent messages, does not send. |
| Enabled status | **Gmail monitoring is on** / **We’ll show you new requests here when they arrive.** |
| Scan live status | **Scanning emails: {N}** / **New KYC requests appear here as we find them.** Completed metrics **Emails checked**, **KYC requests found**. Failure/retry counters are not separately rendered. |
| Enabled but locked | **Unlock your private vault to view KYC requests, check Gmail, or prepare a draft.** / **Unlock private vault**. |
| **Turn off** | Opens disable confirmation, disabled while updating/loading/scanning. |
| Disable confirmation | **Turn off monitoring?** / **This stops checking new Gmail emails and clears the requests shown here. Your Gmail emails are not deleted.** |
| **Keep monitoring on** | Close without PATCH. |
| **Turn off and delete activity** / **Turning off…** | PATCH false; transactionally clears request/scan-state records and disables future checks. Closes on success; failure leaves confirmation open. It does not delete Gmail messages. |
| Internal views | Accessible **KYC request views**; **Active requests** / **Activity**, append ** ({count})** when supplied. Local selected view, not another route or business mutation. |
| Active panel | Accessible **KYC requests**; **Showing {loaded} of {visibleCount} requests**; **Load more** / **Loading…** appends next list page; empty **No KYC requests found yet.** |
| Activity panel | Accessible **KYC activity**; **Showing {loaded} of {total} past decisions**; **Load more activity** / **Loading activity…**; empty **No KYC activity yet. Sent messages remain available in Gmail.** |
| Loading | **Loading KYC workspace**; busy status **Loading KYC requests** / **Loading KYC activity**; screen-reader **Loading {label}. Gmail remains available.** Two skeleton rows. |
| Request card | **Information requested**; first three `requested_field_labels`, normalized underscores/hyphens/whitespace/capitalization, fallback **Personal information**. **Received {localized date}** or **New request**; optional ** · Attachment included**. |
| **Draft with One** | In-memory workflow reference/labels/candidate scopes/attachment flag, then `/`; no body/private values in URL. Creates new chat with prompt **Reply to the selected Gmail email with appropriate details from my memory.** Missing auth opens sign-in/vault. |
| **Review** | Opens selected workflow detail using loaded workflow fields; no new detail GET merely to open. |
| Activity card | `sent` → **Reply sent**, `ignored` → **Request ignored**, `blocked` → **Request blocked**, fallback **Needs attention**. Timestamp updated→received→created. Optional **Open Mail** delegates to provider thread. |
| **Enable Mail sending** | Only recognized send-permission error plus callback; deliberate send-purpose OAuth upgrade. Does not send the failed reply automatically. |

Request source fields are
`workflow_id,status,gmail_thread_id,received_at,classification_confidence,requested_field_labels,candidate_scopes,attachment_review_required,created_at,updated_at`.
Candidate fields are `scope,domain,label,segment_ids,canonical_field_ids`.
These are metadata, not decrypted values. Activity and active lists share the
same endpoint with different `view`; pagination is not a request per row.

### Review request: selection, private draft, approval and send

| Control/state | Exact copy and positive/negative outcome |
| --- | --- |
| Detail header | Eyebrow **KYC request**, title **Review request**, description **Choose the exact private details to include, then review the reply before sending.** |
| Source summary | **Information requested**, normalized labels and optional **Received {date}**. Attachment warning **This mail has attachments. Review them in Mail; attachments are not read automatically.** |
| Candidate toggle | **Available: {scope.label}** / **Selected: {scope.label}**, `aria-pressed`. None selected initially. Select/unselect is local and clears this workflow's draft and send approval. |
| Empty candidates | **No matching private information is available for an automatic draft.** |
| **Open mail** | `https://mail.google.com/mail/#all/{encoded thread ID}` through external URL helper. No mark-read or share mutation by the app handler. Provider behavior is separate. |
| **Ignore** | Immediate detected→ignored POST, no confirmation. Disabled while this workflow busy. Repeated ignore can404; it is not universally idempotent. |
| **Prepare private draft** / **Preparing…** | Requires selected exact scopes and not busy. Force-refresh selected domain segments, decrypt client-side, project only exact approved paths, dedupe up to eight scalar values per candidate. No wildcard or broad-domain draft. No send. |
| Draft template | **Hello,**; **Thank you for your email.**; optional **My name is \*\*{value}\*\*.**, **I am currently a \*\*{value}\*\*.**, **I am pursuing {programme} in {department} at {institution}.** (only supplied parts), **I completed my schooling in \*\*{value}\*\*.**, fallback **My \*\*{label}\*\* is \*\*{value}\*\*.**; closing **Please let me know if you need any other details.** Markdown escaping is owned by the draft helper. |
| Draft field | Accessible **Private information reply draft**; editable even during busy. Any edit keeps only new body and clears action/sender/preview so another Review send is required. |
| **Review send** / **Preparing…** | Requires nonblank body and not busy. POST common prepare with `source_workflow_id`, new UUID idempotency key and current body. Response populates **To:**, optional **Cc:**, **Subject:**. Backend re-derives source envelope; no raw client recipient authority. |
| Before approval helper | **Review the recipient and subject before the final send approval.** |
| **Confirm and send** / **Sending…** | Reuses action/sender binding and exact body; final common send API. Success only matching action ID + state sent + not unknown. No automatic send from prepare. |
| After approval helper | **Confirm this exact recipient and subject before sending.** |
| Close / X / Escape / Back | Closes detail selection; scope/draft state stays in component memory. Bounded desktop dialog also has outside dismissal; fullscreen phone Drawer has no ordinary exposed outside area. No request ignore/send or workflow-level busy dismissal guard is supplied. |
| Failed preparation/send | Safe error in main section, which may sit behind an open detail/modal. Edit/review primary action is recovery; no separate reset/draft-cancel/retry button exists. Direct section discards preparation expiry, so backend still owns expiry rejection. |

The direct review uses
`prepareScopedGmailInformationRequestDraft` →
`PkmDomainResourceService.getStaleFirst({domain,segmentIds,forceRefresh:true,backgroundRefresh:false,...authority})`.
Web domain read uses `GET /api/pkm/domain-data/{uid}/{domain}` with repeated
`segment_ids`, encrypted response, then exact-path client projection. Returned
`unavailableLabels` is not displayed by this section; only no-body is an error.

### Exact KYC errors, lifecycle and stored state

| Failure | Literal fallback |
| --- | --- |
| Load | **Personal information-request monitoring is unavailable right now.** |
| Scan | **We couldn’t check Gmail right now. Try again.** |
| Locked preference change | **Open your private vault before changing KYC monitoring. This keeps request history and any future drafts owner-controlled.** |
| Preference | **We could not update KYC monitoring.** |
| Active pagination | **We could not load more information requests.** |
| Activity | **We could not load KYC activity.** |
| No approved facts | **No approved private details were available for these fields.** |
| Private draft | **We could not prepare your private reply draft.** |
| Send grant | **Enable Mail sending before you review this reply for delivery.** |
| Delivery prepare | **We could not prepare this reply for sending. Review the original mail and try again.** |
| Unverified delivery | **Mail did not confirm delivery. Check Sent Mail before trying again.** |
| Send exception | **We could not send this reply. Check Sent Mail before trying again.** |
| Ignore | **We could not ignore this information request.** |

Load/scan/preference/draft can display returned `Error.message` instead of
fallback. Send-permission recovery recognizes `GMAIL_SEND_PERMISSION_REQUIRED`
and `GMAIL_SEND_DISABLED`. It is not shown for every mail error.

Initial active list loads up to100; continuation25. Active connected/unlocked
preference/list refresh is60s. Automatic scan is once per owner-token session;
abort on leaving KYC allows retry on returning. Inactive pane closes review and
confirmations, aborts scan and stops polling while preserving warm state. Scan
events upsert by workflow ID; list-generation guard prevents old initial read
overwriting progressive results. Active pagination has no general dedupe/ref
guard; activity has its own in-flight ref. Do not describe every direct-section
request as owner/epoch-fenced: parent keyed remount supplies important isolation.

Preference persists in `gmail_personal_information_request_preferences`; enabling
locks current preference and establishes baseline/generation. Disabling deletes
owner request and scan state within its transaction. Queue is metadata in
`gmail_personal_information_requests`, active detected versus activity
ignored/blocked/sent. Terminal activity older30 days can be purged; active
requests are not covered by that cleanup. Source preview/reply re-fetches Gmail
and verifies thread/HMAC; body is transient. Workflow becomes sent only after
matching durable sent ledger evidence. Optimistic activity prepend does not
increment every displayed total; server refresh remains authoritative.

Alert confirmations have no X. Radix AlertDialog blocks outside-pointer
dismissal; this feature does not prevent Escape/Back even while buttons are
disabled. Review uses adaptive desktop modal/mobile fullscreen Drawer. These
are source/primitive conclusions, not a new browser/device acceptance result.

Sources: [request UI and state owner](../../components/gmail/gmail-information-requests-section.tsx),
[request wire](../../lib/services/gmail-information-requests-service.ts),
[scoped private draft](../../lib/services/gmail-information-request-draft-service.ts),
[request backend](../../../consent-protocol/api/routes/one/gmail_information_requests.py),
[monitor/queue service](../../../consent-protocol/hushh_mcp/services/gmail_personal_information_request_service.py),
[personal request architecture](../../../docs/architecture/personal-gmail-information-requests.md).

## One handoff, Mail editor and delivery activity

### `/one/email` and request source attachment

| Surface/control | Complete literal copy and action |
| --- | --- |
| Handoff page | **Mail Agent**; **Use Mail context to classify receipts and inbox activity, then draft mail with One. Every mail message stays editable and needs your final Send click.** |
| Loading | Busy **Loading Gmail connection**, skeleton, no CTA. |
| Connected | **Gmail connected**; **One can use your Gmail connection for receipt and inbox context, and help draft a mail message. Review each draft, then click Send when you are ready.**; **Ask One about Mail** opens empty One composer. |
| Disconnected | **Connect Gmail**; **Connect Gmail once to classify receipts and inbox context, and to prepare approval-gated mail drafts. One will never send from a chat reply.**; **Connect Gmail** routes to `/one/gmail`. |
| Selected KYC mail in One | Inline toggle **Mail Selected Gmail message View** / **Mail Selected Gmail message Hide**, `aria-expanded`. Open explicitly fetches source preview; closed does not. |
| Source loading/content | **Loading Gmail message…**; conditional **From**, **Subject**; fallback **This email has no readable text.** |
| Source error | **Couldn’t load this Gmail message. Please try again.** Retry is collapse→open; no separate retry button. |
| Source collapse/unmount | Clears preview/error/loading, increments generation so late results are ignored. No send/ignore/mark-read call. No inline modal/outside/Escape handler. |

One's source request carries opaque workflow reference in memory, not private
body in URL or persisted handoff state. Source preview requires current owner
authority; failure **Vault access expired.** is hidden behind attachment's safe
error. The backend re-fetches original mail; opening this preview does not
approve sharing or a reply.

Sources: [handoff](../../app/one/email/email-agent-page-client.tsx),
[One workspace, source attachment and handlers](../../components/agent/agent-chat-workspace.tsx),
[in-memory session](../../lib/agent/one-conversation-session.ts),
[navigation helper directory](../../lib/navigation) (`navigateToAgentChat` in
`agent-navigation.ts`).

### Shared `EmailDraftCard`: every field and CTA

This is an **inline One card**, not a new Mail-tab sheet. One opens it from
`open_gmail_email_draft` with nonblank request; the globally mounted voice bridge
reuses the same card. Initial event projection caps recipient strings2048,
subject512, body12000 and Drive ID256 JavaScript string units. Those are event
projection bounds, not editor/server validation limits.

| Element/control | Exact copy, reads, action and branches |
| --- | --- |
| Section/header | Accessible **Mail draft**; normal **Review Mail Draft** / **Verify recipients and content before sending**; source-bound **Review reply** / **Goes in the original thread when you tap Send reply**. |
| Header X | Accessible **Dismiss draft**; calls caller dismiss, no send. |
| Sender | Optional **From {reviewed sender label}**; not editable From input. |
| To | Label/accessibility **To**, placeholder **Select connection or type mail...**; editable ordinary compose. |
| **+ CC / BCC** | Local one-way reveal, automatically revealed for existing values; no hide control. |
| Cc/Bcc | Labels/accessibility **Cc**, **Bcc**, placeholder **Optional connection or mail...**. |
| Subject | Label/accessibility/placeholder **Subject**. |
| Bound To/Subject | Read-only **Verified recipient** / **Verified subject**; fallback **Recipient verified when you send** / **Reply in original thread**. Server derives real routing again at prepare/send. |
| Recipient suggestions | Focus/change uses last comma-delimited token, case-insensitive name/address match, first six connections. Header **Connections**, fallback **Connected User**, missing address **No mail on file (non-selectable)**. Choosing replaces last token and closes. Outside mousedown closes; no authored arrow/Escape navigation in this component. |
| Recipient read | Ordinary editable mode calls `ConnectionsService.listConnections`; failure permits typing. Bound replies do not load connections. No per-suggestion API. |
| Generation | `autoDraft` once per mount → draft API; busy status **Drafting your mail.** / **One is preparing your mail draft...**; editor replaced by skeleton. Existing recipient/subject and explicit edits survive gap fill. |
| Missing fields | **One still needs: {labels joined comma-space}.** This warning alone does not disable Send. |
| Named recipients | Only an app that sends `forwardedProps.emailDraftContract: 2` (admitted per turn as `temp:hussh:email_draft_envelope` by the hub and owner-pod ingress) gets names resolved; an older installed build gets an address-first rule, One looks the address up with `list_my_connections`, and names are refused with `recipient_address_required`. With the contract, One passes a person named without an address as `recipient_names`/`cc_names`; the server matches the owner's active connections and returns the resolved `envelope`, which prefills To/Cc/Bcc. It addresses the draft only when exactly one connection matches and the name as said is that connection's whole name or whole words of it; a display name that is an email address never counts as a name. A partial or misspelled match, several matches, connections sharing one name, an unknown name or a connection without an address opens no card: One asks the one question the result names (which person, whether they meant the closest match, or for an email address). When two to four connections match a To name, the question also carries `choices` (`{ref, name}`, never an address): for "both", "all" or several of them, One calls again with the name to get the choices and then with the chosen refs in `recipient_choices`. Refs address To only (a Cc or Bcc name keeps its address question), never single out one of several connections sharing a name, are owner-bound, checked against the owner's current connections and never stored, and an older build refuses refs like names. Masked or guessed addresses are never filled. The model sees resolved addresses for that turn; durable history empties the tool's inputs and results, and those stored placeholders never reach a later model request, but the request text and any Drive file ID stay in the stored pending directive. |
| Send readiness | `EmailDraftGmailNotice` above Send: **Connect Gmail to send this.** + **Connect Gmail** for a mailbox never connected, **Reconnect Gmail to send this.** + **Reconnect Gmail** for live `needs_reauth` or `gmail_send: reconnect_required`, or **Allow One to send from Gmail.** + **Allow sending**; busy **Waiting for Google…**. A gap the live connector status shows wins. Its all-clear counts only once a status is read after the card opened, so a cached status never hides a gap the server's draft-time `gmail_send` hint reported. The hint covers a switched-off send until a connect from the card is confirmed; a cancelled or denied consent keeps it. Status is re-read once on open when Send looks blocked and again when the connect attempt ends. Unknown shows nothing; the server still checks every Send. |
| Generation error | **Try drafting again** only ordinary `autoDraft` mode; repeats generation, never sends. |
| First-connect recovery | **Connect Gmail** opens existing connections drawer when callback provided, otherwise `/one/gmail`. |
| Send-grant recovery | **Reconnect Gmail** links `/one/gmail`; connection itself does not retry Send. |
| Body | Rich textbox **Message**, formatting controls below. Edits clear missing-detail state, saved flag and attachment review, invalidate reviewed send synchronously. |
| **Save to Gmail Drafts** | Ordinary compose only, hidden for source-bound or Drive-attached draft. **Saving…** → **Saved in Gmail Drafts**. Does not close editor or send mail. Known permission/400 rejection allows retry; unknown result blocks another save until edit. **Gmail may have saved this draft. Check Gmail Drafts before trying again.** |
| Drive attachment preparation | One optional supplied Drive ID, no generic upload/file-picker/remove-attachment widget in this card. **Review attachment** prepares exact envelope/file before showing review; no send yet. Status **Checking the selected Drive file…**. |
| Attachment review | **Review before sending**; **To: {to}**, optional **Cc: {cc}**, **Bcc: {bcc}**; filename, **{mimeType} · {ceil(bytes/1024)} KB · {sourceAccountLabel}**; **This file is attached only after you press Send email.** |
| **Send email** | Second explicit attachment click, uses matching nonexpired action/token/filename/type/account/size. Any edit invalidates review and requires fresh review. |
| Normal **Send** / bound **Send reply** | While a send-readiness gap shows, Send starts the in-place Gmail connect instead and keeps the draft open; it stays disabled while Google's window is open. Ordinary compose then runs a local recipient check that keeps the editor open with **Add a recipient before sending.** or **Use a full email address in {To/Cc/Bcc}.** Otherwise: snapshot exact reviewed fields; `onSendStarted` immediately closes One editor and adds sending activity before I/O. Prepare then send, or use already reviewed exact action. Ref suppresses duplicate click. Busy/autoDraft-no-body/sendUnavailable/stale review disables; expired review also refuses in handler. |
| Footer **Decline** | Same dismiss callback as X; during generation caption **Close draft**. Dismissing KYC reply does not Ignore its server workflow. |
| Busy dismissal | Fields/formatting/Save/primary disable during draft/attachment/save busy. X/Decline remain enabled. Card itself does not cancel in-flight async work. No standalone Yes/No, outside-click dismissal or `useBackLayer` is authored here; caller owns surrounding navigation. |

Ordinary recipient/subject fields are plain text inputs without HTML maxLength
or required attributes. Send's local recipient check mirrors the server's
normalizer and is never stricter; the server stays the authority and requires
valid headers, ≤50 total normalized recipients, subject≤256, body/HTML≤50000. Do
not interpret the looser event projection or absence of HTML bounds as send
policy.

Source-bound KYC replies suppress recipient editing, Cc/Bcc, connections read,
Save to Gmail Drafts, generic retry and Drive review. One adapter strips HTML
to plain companion, retains safe HTML alternative, and sends opaque workflow
binding. Empty-body adapter diagnostic is mapped before display to
**Mail could not be prepared. Review it and try again.** Missing
auth invokes vault and **Unlock your vault and try again.**

### Rich-text toolbar, links and paste

| Control | Exact accessible/visible content and local effect |
| --- | --- |
| Editor | **Message**, multiline textbox, contentEditable unless disabled; emits HTML on input/blur. |
| Toolbar | **Text formatting**. |
| Formatting buttons | **Bold**, **Italic**, **Underline**, **Heading**, **Bullet list**, **Numbered list**, **Quote**, **Align left**, **Center text**, **Align right**. Apply to editor selection; no API. |
| Link field | Accessible **Link URL**, placeholder **https://…**. |
| Link button | Accessible **Add link**, visible **Link**. Accept http/https/mailto with no newline; disabled invalid/busy, no error dialog. Adds safe link then clears URL. |
| Paste | Sanitizes HTML or inserts plain text. Allowed P/BR/H1/H2/H3/STRONG/B/EM/I/U/UL/OL/LI/BLOCKQUOTE/A/SPAN; scripts/styles/meta/link removed, unsupported wrappers flattened, only safe anchor attributes retained. |

There is no current edit/preview toggle: `showPreviewOnFirstContent` remains a
declared but unconsumed prop. History uses a separate read-only preview.

Sources: [draft card and all action handlers](../../components/agent/email-draft-card.tsx),
[rich-text owner](../../components/agent/email-rich-text.tsx),
[delivery service](../../lib/services/email-delivery-service.ts),
[One mounting/callbacks](../../components/agent/agent-chat-workspace.tsx),
[recipient read service](../../lib/services/connections-service.ts).

### Delivery acknowledgement, activity and recovery

| State/control | Exact English and result |
| --- | --- |
| Collapsed activity | Native `<details>` initially closed. Summary **Mail sending** while in flight, otherwise **Mail activity**. Expansion/collapse local only. |
| Status | **Sending in the background…**, **Mail sent**, unknown fallback **Gmail delivery is not confirmed**, failure fallback **Mail could not be sent.** |
| Expanded content | **Your request**, **To**, **Subject**, optional **Cc**, **Bcc**, **Message**; blanks **—**. Bound reply replaces ordinary envelope display with **Delivery** / **Original Mail thread**. |
| Unknown warning | **We cannot confirm whether Gmail sent it. Check Sent Mail before sending again.** |
| **Check status** / **Checking…** | Sending/unknown with action ID; POST same action status, no provider resend. Confirmed sent→sent; failed/expired/cancelled→failure **Mail was not sent.**; unresolved **Check Gmail Sent Mail before sending again.**; read failure **Could not check Mail right now.** |
| **Edit and retry** | Only definite failed item with retained in-memory draft. Reopens exact draft/instruction/binding at original turn; no immediate send. Unknown/restored-only cannot retry this way. |
| **Connect Gmail** / **Reconnect Gmail** / **Waiting for Google…** | **Connect Gmail** for a never-connected mailbox (`GMAIL_NOT_CONNECTED`); **Reconnect Gmail** for a send-permission, switched-off send or revoked/expired grant failure. In-place Google connect or upgrade; **Cancel sign-in** cancels waiting. Verified connect reopens review; still needs Send. |
| Restored sent | **Gmail confirmed this earlier send. Draft details are not saved here.** |
| Restored failed | **Gmail did not send this email. Draft details are not saved here.** |
| Restored unknown | **This earlier send attempt has no draft saved here. Check Gmail Sent Mail before sending it again.** |

Lost response after attempted send is unknown, not a safe automatic retry.
Strict matching action/status acknowledgement can resolve sent. Prepared action
is10 minutes; same envelope/idempotency can reuse it, mismatched envelope409.
Atomic prepared→sending prevents a second provider send. Five-minute stale
immediate sending can reconcile to unknown without resending. Gmail timeout,
5xx, absent message ID, wrong reply thread or terminal persistence ambiguity
remain unknown. Source-bound recipients, subject and routing headers are
re-read on prepare and send.

Draft/request/activity contents remain React memory. Only opaque pending action
IDs, created time and chat/voice surface enter owner-keyed session storage
`one-email-pending-send-actions:v1:{ownerId}`:24h TTL, at most8, raw4096 bound.
Restored rows have no draft to resend. Status publication fences owner/vault
epoch. Related chat-response retry is blocked while draft save or delivery is
saving/in-flight/unknown.

Sources: [delivery activity](../../components/agent/email-delivery-history-card.tsx),
[One status/retry ownership](../../components/agent/agent-chat-workspace.tsx),
[pending IDs and safe response validation](../../lib/services/email-delivery-service.ts),
[atomic delivery ledger](../../../consent-protocol/hushh_mcp/services/gmail_delivery_service.py),
[source-bound route bridge](../../../consent-protocol/api/routes/one/gmail_delivery.py).

### All shared delivery-service safe error messages

These are app-owned mappings; provider diagnostics are not echoed. A KYC-specific
code without a mapping falls through to the ordinary safe fallback.

| Condition/code family | Exact mapped copy |
| --- | --- |
| Send permission required | **Reconnect Gmail to grant mail sending permission.** |
| Send disabled, or Google grant revoked/expired (`GMAIL_REAUTH_REQUIRED`) | **Reconnect Gmail to continue. Your draft is still here.** Activity offers **Reconnect Gmail**. |
| Compose permission required | **Enable Gmail drafts in Connectors, then review this draft again.** |
| Not connected | **Connect Gmail to continue. Your draft is still here.** |
| Missing recipient | **Add a recipient before sending.** |
| Invalid recipients | **Use a full email address for each recipient.** |
| Draft invalid | **One could not make a usable draft. Try drafting again or edit it yourself.** |
| Draft/delivery unavailable or504 | **One could not finish the draft right now. Please try again.** |
| Action expired | **This mail review expired. Review the unchanged draft again.** |
| Already used | **This mail action was already used. Check Sent Mail before trying again.** |
| Outcome unknown | **We could not confirm delivery. Check Sent Mail before trying again.** |
| Drive changed/unavailable or idempotency mismatch | **The selected Drive file or connection changed. Review the attachment again.** |
| Modify permission | **Allow Gmail changes, then ask One to prepare this change again.** |
| Mailbox proposal unavailable | **That mailbox change expired or was already used. Ask One to prepare it again.** |
| Mailbox account/source changed | **Your mail changed since this review. Ask One to prepare the change again.** |
| Mailbox unavailable | **Gmail's response was interrupted. Check the mailbox before making this change again.** |
| Reply source/account changed | **The original email or your Gmail connection changed. Ask One to prepare the reply again.** |
| Reply reference expired/invalid | **This reply expired. Ask One to prepare it again.** |
| Reply unavailable source | **The original email can't be found now, so this reply wasn't sent.** |
| Reply target/header/recipient invalid | **This email can't be replied to from here. Write a new email instead.** |
| Reply transient source read | **Mail couldn't check the original email just now. Nothing was sent. Try again.** |
| Reply disabled | **Replying from One is switched off right now. Nothing was sent.** |
| Reply read permission | **Reconnect Gmail to continue. Nothing was sent.** |
| Reply attachment | **A reply can't include an attachment. Nothing was sent.** |
| Gmail auth | **Reconnect Gmail to continue.** |
| Other401/403 | **Unlock your vault and try again.** |
| Default | **Mail could not be completed. Please review the draft and try again.** |
| Save with Drive hint | **Gmail draft attachments are not available yet.** |
| Both source bindings supplied | **A reply can have only one original email.** |
| Partial mailbox change | Optional **Gmail confirmed {confirmed} of {reviewed} changes.** then **The remaining result is uncertain. Check Gmail before making this change again.** |
| Invalid mailbox success response | **Gmail may have applied this change. Check Gmail before making it again.** |
| Local generation failure | **One could not prepare a mail draft.** |
| Invalid/failed attachment review | **Drive file could not be reviewed. Try again.** |
| Preparation missing action ID | **Mail could not be prepared for sending.** |
| Reviewed snapshot changed during auth | **Review this draft again before sending.** |
| Same-action reconciliation confirms failure | **Mail was not sent. Review the draft before trying again.** |
| Voice reply prepare missing action ID | **The reply could not be prepared for sending.** |

Source: [safe errors and acknowledgement parsing](../../lib/services/email-delivery-service.ts).

## Mailbox changes, follow-ups and voice Mail surfaces

### One's explicit mailbox-change/follow-up review

`SpecialistDirectiveCard` is a mounted inline confirmation, not a Mail workspace
tab or modal. Summary and confirm label are model/proposal content; default
confirm **Continue**, busy **Working…** or **Waiting for Google…**, negative
**Cancel**. Message review shows up to25 lines
**{sender or Unknown sender} · {subject or (no subject)}**. Cancel is disabled
while execution is busy except cancellable provider sign-in waiting.

| Confirmed proposal | Effect and exact feedback |
| --- | --- |
| `gmail.connect` | Explicit modify-scope Google upgrade; unsupported native path **Allow Gmail changes from One on the web for now.** No mailbox modification merely from opening consent. |
| `gmail.execute_mailbox_proposal` | Current owner+Firebase+vault required, execute only opaque stored proposal ID. Exact targets/action/account were server-reviewed; client cannot replace IDs/labels at execution. Duplicate operation key suppressed. |
| Archive | **Archiving…** → **Archived {n} email(s).** |
| Add label | **Adding label…** → **Added the label “{label}” to {n} email(s).** |
| Remove label | **Removing label…** → **Removed the label “{label}” from {n} email(s).** |
| Mark read | **Marking as read…** → **Marked {n} email(s) as read.** |
| Mark unread | **Marking as unread…** → **Marked {n} email(s) as unread.** |
| Trash | **Moving to Trash…** → **Moved {n} email(s) to Trash.** This is not permanent-delete UI. |
| Generic mailbox progress/failure | **Updating Gmail…**, **Gmail updated.**, **The Gmail change could not be completed.**; malformed **Mailbox confirmation is invalid.** |
| `gmail.create_todos` | Save exact1–10 supplied title/item IDs through existing encrypted To-do writer. Proposal/item IDs and titles≤240; IDs must be unique and proposal-prefixed. Google message IDs remain server-side. Sequential item saves can partly complete before later failure; do not claim transaction-wide atomicity. |
| Follow-up feedback | **Adding to your To-do list…**, **Added to your To-do list.**, **The item couldn’t be added to your To-do list.**; result **Added the email follow-up to your To-do list.** or **Added {n} email follow-ups to your To-do list.**; invalid **That Gmail follow-up is no longer available.**; item failure **The item couldn’t be saved. Try again.** |
| Missing/obsolete authority | **Vault access expired. Unlock again to continue.**; unknown directive **That Gmail action is no longer available.** |
| **Cancel** | Cancels waiting OAuth if present and clears pending card; toast **Gmail change cancelled. Nothing was changed.** No mailbox execute or To-do write starts from Cancel. No X/outside/Escape handler belongs to this inline card. |

Mailbox execution atomically consumes stored review, rechecks account/modify
grant and does not replay ambiguous provider writes. Follow-ups call
`createTodo`→existing `PkmWriteCoordinator` domain writer; they are not a Gmail
send/modify request. They store title and opaque proposal item provenance in
encrypted To-do records, with shared PKM read/store endpoints below.

Sources: [One confirmation mounting](../../components/agent/agent-chat-workspace.tsx),
[directive card](../../components/agent/specialist-directive-card.tsx),
[mailbox action copies](../../lib/agent/gmail-mailbox-directive-runtime.ts),
[follow-up validation](../../lib/agent/gmail-todo-directive-runtime.ts),
[To-do writer](../../lib/services/todo-list-pkm-service.ts),
[mailbox proposal service](../../../consent-protocol/hushh_mcp/services/gmail_mailbox_actions.py).

### Voice list, message/draft opening and in-place close

These controls are reached through One Voice tool results, not a fourth Mail
tab. List/search/classification is model-mediated; there is no per-row request
just to render results. Returned order, source ref, ordinal, conversation ID
and offer revision are server authority. Open APIs resolve offered ordinals,
not caller-supplied Gmail message IDs.

| Surface/control | Content, operation and negative result |
| --- | --- |
| Mail/draft list | Accessible **Mail** / **Drafts**, unread marker **Unread**, subject fallback **No subject**. Subject/sender or draft recipients, receive/update time, gist/snippet and analysis are response projections. |
| Analysis headings | **Personal-information requests**, **Action items**, **Meetings in Mail**; counts from server, **unavailable** or **—**. |
| **Open email** / **Open draft** | Requires resolver + current offer revision/conversation/source position; POST offered-open API. Busy **Opening**. Row remains in place; one open row per card. |
| Opened mail | Subject/sender/plain text; no raw HTML, remote-image rendering or implicit unread mutation. Truncated **Shortened to fit. Open it in Gmail for the full text.** |
| Opened draft | Subject, **To {addresses}** or **No recipient yet**, optional **Cc {addresses}**, **Bcc {addresses}**, body and truncation. Bcc is screen-only. |
| **Close** | Clears selected private body/loading/error/active-mail publication, increments request ticket. Late response cannot reopen. New offer/unmount also clears. No mutation/API; no row-level outside/Escape/Back handler is authored. |
| Reply context | Only successfully visible opened Mail publishes active ordinal for spoken “reply to this”; loading/failed/closed/draft rows do not. No row Reply/Trash/Archive/Schedule button here. |
| Coverage | Server-derived **{n} conversation(s)/message(s) that may need a reply**, **{assessed} checked**, **{assessed} of {returned} message texts checked**, **{returned} of {assessed} checked**, **newest {returned} …**, **full text**, **headers only**, **more beyond this page**, **some left out to fit**, **some text shortened**, joined ** · **. Draft **{n} draft(s)**, optional **more in Gmail**. |

| Open failure | Exact safe copy |
| --- | --- |
| Missing auth | `Unlock your vault to open your mail.` (copy-sensitive runtime string) |
| Disabled | **Opening mail isn't available right now.** |
| Unauthorized | **Mail didn't allow that.** |
| Superseded | **This list has been replaced. Ask again to see the current one.** |
| Expired/unresolved offer | **That one isn't on offer anymore. Ask again for a fresh list.** |
| Missing message | **That message isn't there anymore.** |
| Missing draft | **That draft isn't in Gmail anymore.** |
| Reconnect | **Mail needs reconnecting. Reconnect Gmail, then try again.** |
| Rate limited | **Too many requests just now. Try again in a moment.** |
| Network | **Couldn't reach your mail. Check your connection.** |
| Other/invalid | **I couldn't open that one.** |

### Voice draft review, scheduling and cancellation

| Surface/control | Source-backed contract |
| --- | --- |
| Draft bridge | Accessible region **Mail draft for {recipientName}**; same editor/Send/Decline/X as above. In-memory body portal, not a modal outside-click dismissal surface. Previous focus restored on dismissal. |
| Voice edit acknowledgement | First edit synchronously invalidates reviewed approval; coalesce revision report after250ms, one in flight. Current ref/revision/snapshot and expiry gate Send. Backgrounding invalidates review while retaining displayed draft; lock/account change clears private draft/delivery state. |
| Voice draft limits | Unicode code points: subject256, body4000, each recipient field16000; oversize stays editable: **Shorten the draft to continue. The subject allows 256 characters and the message allows 4,000.** |
| Review recovery | **Reconnect to voice to review these changes.**; **Review again**; optional **Connect Gmail** / **Reconnect Gmail** using existing connection path. |
| Delivery states | **Sending reply…** / **Sending mail…**; **Reply sent in the original thread.** / **Mail sent.**; **Mail cancelled.**; **Delivery could not be confirmed. Check Sent Mail before trying again.**; fallback **The reply could not be sent.** / **Mail could not be sent.** |
| Voice recovery controls | Definite failed draft without reviewed binding **Review draft**, including source-bound reply when that condition holds; sending/unknown **Check status** / **Checking…**; X **Dismiss mail status**. Restored status X **Dismiss earlier mail status**. No restored draft content. |
| Restored voice feedback | **Earlier mail sent. Message details are not saved here.**; **Earlier mail was not sent. Message details are not saved here.**; **Earlier mail delivery is unconfirmed. Check Sent Mail before sending again.** |
| Voice vault dialog | **Unlock vault to send mail**; **Unlock your vault, then review the draft and tap Send again.** or **Unlock your vault, then ask One to draft the mail again.** No vault creation in this flow. |
| Schedule entry | Spoken/model `schedule_mail`, not an EmailDraftCard schedule selector. Requires reviewed recipient/time/sender and Firebase actor proof at confirmation. |
| Scheduled list | Accessible **Scheduled emails**, server order/ordinal, subject or **No subject**, **{to} · {send_at_label}**. Empty **No scheduled emails** only ok/empty response. No row edit/open/cancel CTA. |
| Generic pending review | **Say yes, or tap Confirm** or tap-only **Tap Confirm to continue**; **Cancel**, **Confirm**, **Expires in**, **Expired**. Summary/time/recipient are tool content, not invented frontend text. |
| Yes/Confirm | Execute only current reviewed pending action; schedule success requires committed `status:scheduled`. Backend rechecks owner, timezone, recipient, sender and originally reviewed instant. |
| No/Cancel before schedule | Dismiss pending review; no schedule created. This differs from cancelling an already persisted schedule. |
| Cancel existing scheduled mail | Spoken `cancel_scheduled_mail` ordinal against fresh server offered list, separately reviewed. CAS competes with send drain; outcomes cancelled/already-cancelled/already-sent/already-sending/not-sent/unconfirmed are distinct. |
| Generic terminal captions | **Done**, **Didn't go through**, **Cancelled**, **Expired**, **No longer waiting**, **No change**. No-effect cancellation must not become Done; `schedule_unconfirmed` remains neutral. |

Voice review recovery has distinct visible messages from the generic delivery
service mapper:

| Condition | Exact visible copy |
| --- | --- |
| Send disabled | **Reconnect Gmail to continue. Your draft is still here.** |
| Never connected | **Connect Gmail to send this email. Your draft is still here.** |
| Send permission/reconnect | **Reconnect Gmail and allow sending, then review this draft again.** |
| Sender changed | **The sending account changed. Review this draft again.** |
| Recipient lookup | **Recipients could not be checked. Nothing was sent. Review this draft again.** |
| Default needs input | **Check the recipients, subject, and message to continue.** |
| Approval superseded | **Review the current email again. Nothing was sent.** |

Scheduling permits owner-local ISO wall-clock or2–43200 minutes, more than60s
ahead and within30 days. Subject≤256, dictated message1–4000. Duration is pinned
to reviewed instant. New schedules require schedule/read/drain admission;
list/cancel can remain available with schedule or drain enabled. Scheduled
envelope is sealed owner/action-bound with HMAC idempotency; listing reads only
display columns. Cancellation clears sealed body/subject. Due work expires after
its24h execution window rather than sending days late. No live scheduler or
provider acceptance was exercised for this document.

Sources: [voice tool-result UI](../../components/one-voice/tool-result-card.tsx),
[offered-open service](../../lib/one-voice/mail-open.ts),
[voice draft bridge](../../components/one-voice/one-voice-mail-draft-bridge.tsx),
[generic pending action card](../../components/one-voice/pending-action-card.tsx),
[voice Mail tools/specs](../../../consent-protocol/hushh_mcp/one_voice/tools/mail.py),
[voice HTTP twins](../../../consent-protocol/api/routes/one/voice.py),
[scheduled persistence](../../../consent-protocol/hushh_mcp/services/gmail_delivery_service.py).

## API and field provenance ledger

This ledger is joined to the CTA tables above. `F` is Firebase bearer; `V` is
current same-owner vault authority. Dual-auth requests use `Authorization:
Bearer <Firebase>` plus `X-Hushh-Consent: Bearer <owner token>`; values are never
documented or persisted here. Offered-open uses owner bearer instead. Declared
service methods without mounted callers are explicitly compatibility-only.

Web [Kai proxy](../../app/api/kai/[...path]/route.ts) forwards `/api/kai/*`
to the matching Python prefix. [One proxy](../../app/api/one/[...path]/route.ts)
forwards method/query/body/auth/consent and chat/voice headers to `/api/one/*`,
private no-store; SSE is streamed without JSON buffering. Default Kai Gmail15s,
status/sync/reconcile/nudges30s, legacy receipt/memory45s, live scan/detail75s;
web complete30s with45s development floor. One default45s, draft/save75s,
JSON information scan90s, streaming285s. A timeout is not proof that a provider
mutation did not happen.

### Connector and receipt wire

| CTA/read | Method/path; auth; request | Response feeding UI/effect |
| --- | --- | --- |
| Status / Retry / handoff page | GET `/api/kai/gmail/status/{uid}`; F; path owner | Shared connector fields below; service hot cache1min, force bypass. Not a request per title/badge. |
| Connect/Reconnect/Enable sending | POST `/api/kai/gmail/connect/start`; F; `{user_id,login_hint,include_granted_scopes,purpose,redirect_uri}` | `configured,authorize_url,state,redirect_uri,expires_at` → provider. Purpose read/send/compose/modify at schema; Mail page defaults send. |
| Provider complete | POST `/api/kai/gmail/connect/complete`; F; `{user_id,code,state,redirect_uri}` | Validated connected status; caller requires actual connected and required send grant. State10min, bound owner/redirect. |
| Native start | POST `/api/kai/gmail/connect/native/start`; F; `{purpose}` | `configured,server_client_id,purpose` → native SDK. No provider token exposed. |
| Native complete | POST `/api/kai/gmail/connect/native/complete`; F; `{user_id,server_auth_code}` | Validated connected status and send scope when requested. |
| Confirm Disconnect | POST `/api/kai/gmail/disconnect`; F; `{user_id}` | Require `connected:false`, advance cache generation and clear live receipt cache. Backend disables connection/grants, clears encrypted token columns, cancels active runs and deletes provider cache/sync artifacts; device snapshot/private memory are different owners. |
| Start/continue/retry scan | POST `/api/kai/gmail/receipts/scan`; F+V; `{user_id,page,per_page:6,cursor?}` | `items,page,per_page,returned_count,has_more,next_cursor,coverage`. Loaded item count, continuation and limit state drive list; no server-wide total claim. |
| Receipt detail read | POST `/api/kai/gmail/receipts/detail`; F+V; `{user_id,source_id}` | `item,email_excerpt,source_evidence`; exact field-to-row mapping above. Often bypassed for already extracted row or saved/offline fallback. |
| One noticed check | POST `/api/kai/gmail/receipts/notice`; F+V; `{user_id,account_key,receipt_keys,prior}` | `findings,resolved,coverage,generated_at`. Runs only when the saved receipts changed or the last good check is a day old; saved findings show first. A failed check keeps them and says so; it is never shown as a fresh check. |
| Finding email | POST `/api/kai/gmail/receipts/notice/source`; F+V; `{user_id,account_key,open_key}` | `subject,from_name,received_at,excerpt`. The quoted passage is highlighted in the provider's own email. |
| Legacy cache list, not current scan CTA | GET `/api/kai/gmail/receipts/{uid}?page={p}&per_page={n}`; F+V | `items,page,per_page,total,has_more`; read-only old server cache. Bounds page1–1000/per_page1–100. |
| Legacy background Sync, not mounted Receipts update | POST `/api/kai/gmail/sync`; F; `{user_id}` | During current storage cutover200 `accepted:false,reason:"receipt_storage_migration",message,run:null`; not current saved-first resource failure. |
| Forced connection reconcile | POST `/api/kai/gmail/reconcile`, F, `{user_id}` | Mounted native connection success and other store forced refreshes default to reconcile, with GET-status fallback. Retry Mail status explicitly sets `reconcile:false`. This is distinct from a receipt resource update. |
| Conditional legacy run polling | GET `/api/kai/gmail/sync/{runId}?user_id={uid}`; F → `{run}` | Connector store can poll a reported active legacy run. Missing owner run404. The mounted Receipts resource does not enqueue that legacy mechanism. |
| Feed-used nudges read, no Mail tab | GET `/api/kai/gmail/nudges/{uid}?limit=10`; F+V | `user_id,account_email,nudges[]`; mounted Feed briefing uses this endpoint. Only Mail's standalone nudges component is unmounted. Limit1–50 applies to separate reply/meeting derivations, not guaranteed global combined count. |
| Compatibility memory preview/artifact | POST `/api/kai/gmail/receipts-memory/preview`, `{user_id,force_refresh:false}`; GET `/api/kai/gmail/receipts-memory/artifacts/{artifactId}?user_id={uid}`; F+V | Existing artifact contract; no current device-snapshot or hidden-memory-save CTA calls this simply because its service exists. |

Status declares
`configured,connected,status,connection_state,sync_state,bootstrap_state,watch_status,watch_expires_at,status_refreshed_at,needs_reauth,receipt_counts,receipt_storage_mode,receipt_sync_available,receipt_storage_message,google_email,google_sub,scope_csv,compose_permission_granted,modify_permission_granted,send_permission_granted,last_sync_at,last_sync_status,last_sync_error,auto_sync_enabled,revoked,connected_at,disconnected_at,latest_run`.
Nullable/optional shape and enums remain in the
[wire types](../../lib/services/gmail-receipts-service.ts). UI consumes fields
by the status/CTA rules above; declared fields do not imply visible rows.

Live receipt item projection includes
`id,source_id,receipt_key,source_kind,durable_source_ref,gmail_message_id,gmail_thread_id,gmail_internal_date,from_name,from_email,sender_domain,subject,preview,snippet,merchant_name,merchant_domain,order_id,amount,amount_decimal,currency,receipt_date,category,category_confidence,classification_confidence,classification_source,event_type,status,recurrence,attention_state,attention_reason,attention_is_prediction,attention_date,identifier_kind,identifier_value,short_detail,cleaned_preview,transaction_date,document_kind,identifiers,source_evidence`.
Raw response is validated before display, then projected separately into the
restricted durable snapshot; do not persist this whole DTO.

Coverage fields:
`source,listed_count,candidate_count,matched_count,pages_scanned,max_messages,max_pages,reached_limit,query_scope,rejection_counts,evidence_counts`.
Rejection counts: `missing_receipt_signal,extractor_not_receipt`; a message
whose cited receipt evidence doesn't verify against it
(`GMAIL_RECEIPT_EXTRACTION_UNVERIFIED`) is asked once more, then counted with
`extractor_not_receipt`, and no longer fails its page; evidence:
`gmail_category,subject_signal,body_signal,verified_merchant,order_candidate,total_candidate`.
Strict scan parser validates page identity/counters/continuation consistency.
Scan schema forbids extra fields; page1–50, per_page1–6, cursor≤8192;
source selector1–340, owner1–128. Backend rechecks Firebase/consent/requested
owner and current provider account before publishing.

Receipt retry classifications are exact:409
`GMAIL_RECEIPT_SCAN_IN_PROGRESS` bounded retry; retryable page codes
`GMAIL_CONNECTION_CHANGED,GMAIL_PROVIDER_UNAVAILABLE,GMAIL_RECEIPT_SCAN_TIMEOUT,GMAIL_RECEIPT_EXTRACTION_TIMEOUT,GMAIL_RECEIPT_EXTRACTION_UNAVAILABLE`;
`GMAIL_RECEIPT_CURSOR_EXPIRED` clears cursor and restart page1;
`GMAIL_REAUTH_REQUIRED,GMAIL_NOT_CONNECTED,GMAIL_READ_PERMISSION_REQUIRED` force
status/reconnect. Invalid response, authority failure and permanent continuation
errors are not blindly retried. Browser abort cancels scan; server499
`GMAIL_RECEIPT_SCAN_CANCELLED` is not ordinary empty success.

Sources: [client contracts/parsers](../../lib/services/gmail-receipts-service.ts),
[receipt API schemas/routes](../../../consent-protocol/api/routes/finance/gmail.py),
[provider connection/cache service](../../../consent-protocol/hushh_mcp/services/gmail_receipts_service.py),
[live reading service](../../../consent-protocol/hushh_mcp/services/gmail_live_receipts_service.py).

### KYC request wire and streaming

Prefix `I=/api/one/email/information-requests` below is notation only.

| Caller | Method and exact request | Returned projection |
| --- | --- | --- |
| Preference read | GET `I/preference?user_id={uid}`; F only | `user_id,monitoring_enabled,retention:"metadata_only",disclosure,monitoring_enabled_at,last_scan_completed_at,updated_at`; UI uses enabled, not server disclosure prose. |
| Enable/disable | PATCH `I/preference`; F+V; `{user_id,enabled}` | Authoritative preference before visible enabled state settles. |
| Active/activity | GET `I?limit=100` / `I?limit=100&view=activity`; continuation `limit=25&offset={next_offset}`, matching view; F+V | `workflows,limit,offset,next_offset,total_count,view`; workflow/candidate fields above. |
| Check/automatic scan | POST `I/scan/stream`; F+V; `{max_results:30,include_recent_inbox:false}` | SSE progress/request/complete/error; no mutation to Gmail. JSON `/scan` exists as service/backend alternative, not another rendered Check control. |
| Explicit selected source preview | GET `I/{workflowId}/source-preview`; F+V | `from,reply_to,subject,body`; transient owner-bound source, used only after View or bound reply envelope resolution. |
| Ignore | POST `I/{workflowId}/ignore`; F+V; no body | `{workflow_id,status:"ignored"}`. Otherwise404 if not detected/current owner. |
| Exact candidate refresh | POST `I/{workflowId}/refresh-candidates`; F+V; no body | `{workflow_id,candidate_scopes}`; capability/service use, no separate direct-section button. |
| PKM reply authorization | POST `I/{workflowId}/pkm-reply-authorization`; F+V; no body | Existing `KycReplyAuthorizationV1` for this open request; not another direct-section control. |
| Review send | POST common `/api/one/email/prepare`; F+V; `{body,html_body:null,idempotency_key,source_workflow_id}` | `action_id,expires_at,sender_token,preview:{to,cc,bcc,subject,gmail_thread_id}` → local approval/preview. |
| Send approved | POST common `/api/one/email/send`; F+V; `{action_id,sender_token,body,html_body:null,source_workflow_id}` | Require matching action/state sent/not unknown. Dedicated backend prepare-reply/send-reply compatibility routes are not current section calls. |

SSE named event must match JSON `event`; progress clamps count; request requires
minimal detected-workflow shape; complete requires accepted true and numeric
counts. Malformed frames are ignored; error or absent final completion fails.
Final fields `accepted,scanned_count,unchanged_count,matched_count,failed_count,workflow_ids,baseline_established,baseline_reestablished,retry_pending`.
Abort closes active stream and backend task. Scheduler `/scan-enabled` is
infrastructure, not a human CTA. No source text is persisted in request queue.

Sources: [SSE/client wire](../../lib/services/gmail-information-requests-service.ts),
[request API](../../../consent-protocol/api/routes/one/gmail_information_requests.py),
[queue persistence](../../../consent-protocol/hushh_mcp/services/gmail_personal_information_request_service.py).

### Draft/delivery, mailbox and offered-source wire

| Caller | Request, auth and body | Required acknowledgement |
| --- | --- | --- |
| Generate/retry draft | POST `/api/one/email/draft`; F+V; `{instruction}` | `to,cc,bcc,subject,body,missing_details` → editable fields; array recipients joined comma-space. No send/history/PKM persistence. |
| Save Gmail draft | POST `/api/one/email/draft/save`; F+V; `{to,cc,bcc,subject,body,html_body}` | `status:"saved",draft_id` nonempty; otherwise uncertain save. No attachments. |
| Prepare ordinary/Drive/reply | POST `/api/one/email/prepare`; F+V; `{to,cc,bcc,subject,body,html_body?,idempotency_key,draft_ref?,revision?,drive_attachment?:{file_id},source_workflow_id? OR source_mail_ref?}` | `action_id,expires_at,sender_token,sender_label,drive_attachment:{filename,mime_type,size,source_account_label},attachment_token,preview` as applicable. |
| Final send | POST `/api/one/email/send`; F+V; exact reviewed envelope plus `{action_id,sender_token?,attachment_token?,draft_ref?,revision?,source binding?}` | Matching `action_id,state:"sent"\|"outcome_unknown",outcome_unknown`; inconsistent result remains unknown. Server constructs MIME/From; no raw caller MIME/token accepted. |
| Recover/check send | POST `/api/one/email/send/status/{actionId}`; F+V; no body | `action_id,state,outcome_unknown`; no Gmail send. GET twin exists read-only. |
| Execute mailbox change | POST `/api/one/email/mailbox/execute`; F+V; `{proposal_id}` | `status:"executed",action,count`; partial/unknown cannot claim complete success. |
| Open offered mail/draft | POST `/api/one/voice/mail/open` or `/api/one/voice/draft/open`; V bearer; `{conversation_id,ordinal,offer_revision}` | Mail `message:{source_ref,subject,sender,received_at,body,body_truncated},coverage`; draft `draft:{to_label,to,cc,bcc,subject,body,body_truncated,updated_at}`. |
| Confirm scheduled action | POST `/api/one/voice/pending-actions/{id}/confirm`; V bearer; `{receipt_token?,firebase_id_token?}` | `{pending_action,result}`; schedule requires Firebase proof;403 missing/invalid,409 conflict/expired,404 missing review. No schedule-specific browser REST endpoint. |

Draft instruction1–12000; subject≤256; body/HTML≤50000; recipient headers reject
CR/LF, normalize/dedupe with To/Cc/Bcc precedence, at least1 and≤50 total.
Idempotency16–256, action/draft-ref1–128, revision≥1; proposal `gmod_…`8–256.
Drive file ID1–256. Sender/attachment review tokens are bounded opaque values,
not editable fields. Source workflow or sealed-mail reference are mutually
exclusive; source-bound replies cannot attach files and re-derive current
Reply-To/From, Re: subject, thread/In-Reply-To/References each prepare/send.

Offered-open conversation exactly36 characters, ordinal1–25, revision≥1, extras
forbidden. Superseded409 includes current revision; expired/wrong/unresolved409;
missing source410; disabled/permission403; oversized source413. Open does not
clear unread. Source body is plain text and never browser-stored by these files.

Schedule tools accept `schedule_mail({recipient,subject,message,send_at? OR send_in_minutes?})`,
`list_scheduled_mail({limit:10})`, and `cancel_scheduled_mail({ordinal})`.
List returns `status,items:[{source_ref:"scheduled:N",to,subject,send_at,send_at_label}],coverage:{returned,next_send_at},offer_revision,conversation_id,spoken_facts`.
Schedule commit returns `status:"scheduled",action_id,send_at,send_at_label,spoken_facts`.
Confirm body bounds receipt token200/Firebase proof8000; tool confirmation is
not inferred from a list click or prose “done”.

Sources: [delivery client](../../lib/services/email-delivery-service.ts),
[delivery schemas/routes](../../../consent-protocol/api/routes/one/gmail_delivery.py),
[delivery service](../../../consent-protocol/hushh_mcp/services/gmail_delivery_service.py),
[offered-open client](../../lib/one-voice/mail-open.ts),
[voice routes](../../../consent-protocol/api/routes/one/voice.py),
[schedule tools](../../../consent-protocol/hushh_mcp/one_voice/tools/mail.py).

## Phone/desktop canvas, sizing, scroll and typography

All dimensions below are **source-derived CSS values**, at default16px root.
`V` is available app scroll-container width, `H` dynamic viewport height,
`K=--kb-height`, and safe/native values are measured runtime variables.
Browser zoom changes CSS viewport; a 50% screenshot is not a sizing authority.
X/Y are formulas/anchors; there are no invented screenshot coordinates.

### Page canvas and tab rail

| Surface | Width, X/Y, layout and scroll ownership |
| --- | --- |
| Main Mail workspace | Shared reading shell `S=min(V,864px)`, centered. Content width is `S−2G`, where the standard gutter grows from 16px to 20px at 640px, 24px at 1024px and 28px at 1280px. The shared header and bottom navigation own independent frames. |
| Setup Gmail, Email handoff, setup Email | Separate setup/handoff shells and footer; they do not inherit the workspace cap. The Mail-specific setup skeleton and OAuth return are scoped at their existing route roots. |
| Initial body Y | Standard signed-in shell content offset applies; local Mail content and the body's tabs scroll beneath the independent top app bar. Scrolling/chrome collapse changes visible coordinates. |
| Header/stack | Shared top app bar owns Back, `Mail` breadcrumb at 17/22/600 and avatar. The workspace's hidden PageHeader supplies accessible H1 without a second visible title. Tabs are in the body, not another fixed top rail. |
| Page bottom | Resolved `.app-page-shell` bottom padding24px outranks ordinary route `pb-*` utility. Scroll root separately owns measured bottom-chrome clearance. Do not add these as if one fixed120px rule always wins. |
| Scroll owner | `[data-app-scroll-root]`: Y auto, X hidden, measured bottom clearance. Page is not a separate100vh scroller. |
| Three-tab rail | Row56px; track36px, radius10, inner pad2; equal thirds, button radius8. Horizontal button padding4 below360,8≥360,12≥640. |
| Pane viewport | `SwipeViews`: no inner inset, active-height mode, fill floor computed from root height minus pager layout offset and ancestor/bottom expenses. Not a fixed100vh. Retained inactive panes inert/hidden; X clipped, nested horizontal regions own their gestures. |

| CSS viewport width | Main Mail content width | Reading-shell content width |
| ---: | ---: | ---: |
| 350 |318|318|
| 351 |319|319|
| 360 |328|328|
| 393 |361|361|
| 430 |398|398|
| 620 |588|588|
| 621 |589|589|
| 768 |728|728|
| 1024 |816|816|
| 1440 |808|808|

These are arithmetic examples, not rendered screenshots or evidence that the
reading column must grow monotonically across a gutter breakpoint.

### Cards, grids, rows and CTAs

| Element | Source geometry and responsive behavior |
| --- | --- |
| Connected account | Flex row with 12px gap and 12px block padding, bottom separator; icon36. Manage 44px target. Account email is the separate page description. |
| Overview | Vertical stack with 24px between sections: **Needs your attention**, **Reminders**, then **Recent updates**, each one card of rows. Reminders and Recent updates share one row and one footer (`mail-list.tsx`). No search row, scope line or mail list. A shared connection adds one **Compose** action. No grid or decorative artwork. |
| Decorative stack | Heights224/280/200, fan Y-step76/94/66 and tilt3/3/2° at base/640/1024. Fine pointer resting transform Y46+22i, rotate−6+6i°, scale1−.04i; hover fans,450ms transition/35i ms delay. Touch/reduced motion keeps fan. Local layers stay inside isolated stack. |
| Ordinary Mail CTA | Outer transparent 44px target; inner neutral-surface 44px pill, 1px border mixed 32% accent/neutral, full radius, accent 12/18/550 label. Compact variants retain the same owner. Wide Connect/Paste/Save/Sync controls fill their authored container to max244px; utility actions stay unfilled, 44px target, 13/21/550 desktop and 12px phone. Destructive confirmation uses the shared destructive control. |
| Receipt collection | Two 256px-high, internally scrolling cards: stacked below `md` (768px), two equal columns at `md`. Overview saved-count metric remains 28/34/600; category rows are count and percentage, not spend. |
| Retained receipt hero | Container-query layout remains in source but is not the mounted connected Receipts layout. |
| KYC profile hero | `@container` owns the stack-to-side-by-side `@lg` switch based on its own slot width, not viewport alone; preview max352 and action max244. |
| Receipt table row | One card per month, in the Mail row family. **Expanded** and **Compact** use the same switch as the Inbox, and the choice is kept on this device apart from the Inbox's. Compact puts merchant, facts and amount on one line where they fit; totals, status and **unconfirmed** amounts always stay. Merchant truncates, amount nowrap/tabular. Filters horizontally scroll; ten grouped rows per display page. |
| Receipt detail rows | Two columns .36:.64,gap12,padY12; value right-aligned with wrapping. Absent values omit whole row. Timeline/evidence blocks flow with content, no fixed Y. |
| KYC queue card | Pad16,gap16; phone vertical,≥640 horizontal. Action grid two equal columns phone,312px desktop with flexible/132px tracks,gap8. |
| KYC review | Card padX14/Y12,gap12; action rows wrap; reply textarea min144,pad12. Send remains inside same review. |
| `/one/email` | Insets padX16/Y20, X20≥640,gap16; icon20/gap12. Connect full width phone/intrinsic desktop. Min-height `100dvh−topContentOffset−bottomContentClearance`. |
| Setup terminal footer | Full width phone/max320≥640,height50,top margin16; its own safe-footer padding is separate from page/root bottom clearance. |
| Inline Mail draft | Header padX16/Y14,bodyX16,desktopX20,body stack12. To/Subject label width64,field36. Cc/Bcc stack→two columns≥640. Footer column-reverse→row≥640,gap8. |
| Recipient suggestions | Absolute local dropdown left/right0,top100%+4,z50,max-height224,own Y scroll; not a body portal. |
| Rich editor | Min-height208,resizable vertically,pad16,desktopX20. Formatting icon buttons28×28; link field height28,width112/160. These are authored control sizes, not a claim all targets are44. |

### Every relevant overlay family, phone and desktop

| Surface | Position, width/height, dismiss/scroll and layers |
| --- | --- |
| Manage dropdown | Body portal,end aligned,sideOffset8,collision padding16,width192; items min44. Shared transient z10100. Trigger-relative placement may flip on collision. |
| Disconnect/monitor AlertDialog | Center50%/50%,−50% translation,pad24,gap16; authored widthV−16 and primitive base maxV−32. Caller desktop max448 coexists with primitive data-size responsive max512: final compiled utility ordering **needs verification**. No base max-height/overflow rule; keyboard long-content reachability is not certified. |
| KYC Paste Dialog | Centered,phone maxV−32,≥640 cap576; pad24/32,gap0; helper max448,textarea min144,pad16,top margin24. Generic X16 from top/right. |
| Receipt detail | Adaptive JS phone cutoff768. Phone modal TaskSheet,bottomK,insetX0,max-height85dvh−K,top radius24; content drag dismissal disabled. Handle can dismiss below640 and is hidden640–767; X remains. Desktop modal TaskDialog cap520. |
| KYC request detail | Phone fullscreen Vaul Drawer100dvh,no radius/border; sticky header top32,X16/right64/bottom8,bodyX12/top8/bottom safeBottom+32. At640–767 header top24/X20/bottom12,bodyX16. Default Vaul gesture behavior retained. Desktop modal TaskDialog cap720. |
| Shared desktop TaskDialog | WidthV−32,max-heightH−32−K−safeTop−safeBottom; center. Header top20,X16/24,bottom18,gap6; body flex1,min-height0,Yauto,overscroll contain; footer top16/X16/bottom max(16,safeBottom,envBottom),top border. |
| Task overflow recovery | Whole-frame scroll if available body space<min(96,body.scrollHeight), or viewport height≤440; sticky footer. Shared close44×44,top12,right surfacePad−6,z20,accessible **Close detail panel**. |
| Private vault | Opaque overlay711/content712. Ordinary widthmin(V−32,448),top max(safeTop+24,6svh),max-heightmin(640,100svh−top−K−16). Interior VaultFlow owns overflow. Setup variant full100vw×100dvh,inset0. Credential UX is shared vault authority. |
| Voice Mail draft | Portal z700; visualViewport-positioned max-width2xl region with pointer-enabled editor and pointer-disabled surrounding layer. No modal scrim/outside-dismiss contract. |

Global layer ladder: chrome118; feature overlay/content700/701;
sheet/drawer711/712; boot790; dialog800/801; takeover9000; system9999;
transient scrim/content10099/10100. Portal layering is distinct from local z50
recipient suggestions and decorative card layers.

Ordinary Dialog defaults nonmodal; adaptive detail/vault explicitly opt modal.
Generic dialog keyboard-open max-heightH−32−K−safeTop and margin-top−K/2;
sheets lift byK. Keyboard manager is native/mobile-touch only; ordinary desktop
is inert. iOS uses full inset; Android subtracts resize already absorbed.
Native resize config is none. With admitted reserved native chrome, scrim
uses acknowledged top/bottom seats `Nt,Nb`; dialog center
`Nt+(H−Nt−Nb)/2`,max-heightH−Nt−Nb−32; sheet bottomNb/maxH−Nt−Nb.
These are negotiated branches, not constant safe-area numbers.

Mail body remains shared React/WebView. Custom native presentation requires
bootstrap contractVersion1, enabled and coherentShell; native bottom bar has
its own renderer/reservation. Native Google authorization uses SDK/system UI;
provider captions, sizes and fonts are outside app-owned CSS.

Sources: [page shell](../../components/app-ui/app-page-shell.tsx),
[offset formulas](../../components/app-ui/signed-in-shell-content-offset.ts),
[global CSS](../../app/globals.css),
[scroll-root owner](../../app/providers.tsx),
[segmented tabs](../../packages/morphy/src/ui/segmented-tabs.tsx),
[pager](../../packages/morphy/src/ui/swipe-views.tsx),
[adaptive detail](../../components/app-ui/settings-ui.tsx),
[task surfaces](../../packages/morphy/src/ui/task-surfaces.tsx),
[task CSS](../../packages/morphy/src/ui/task-surfaces.module.css),
[phone detection](../../hooks/use-mobile.ts),
[Dialog](../../components/ui/dialog.tsx),
[AlertDialog](../../components/ui/alert-dialog.tsx),
[keyboard manager](../../components/keyboard-inset-manager.tsx),
[native policy](../../lib/capacitor/native-presentation-policy.ts),
[Capacitor configuration](../../capacitor.config.ts).

### Font schema: what to use where and actual override boundaries

Use existing [Typography](./typography.md) semantic roles and [design-system
authority](../../../docs/development/quality/design-system.md). The optimized
WebKit fixture loaded the shipped **Plus Jakarta Sans** through
`--font-app-body`/`--font-app-display`; requested 550/650 are effective CSS
weights, not a claim that separate 550/650 files ship. Emoji/OS/provider text
uses its own fallback. Mail scopes the Connect role variables at the mounted
root and each actual portal; it does not opt the whole app into this scale.

| Meaning/placement | Source-derived size / line height / weight and use |
| --- | --- |
| Shared top bar | Visible Mail breadcrumb 17 / 22 / 600; the accessible workspace PageHeader H1 remains visually hidden. Back/avatar keep the shared shell owner. |
| Agent-top tabs | Overview/Inbox/Follow-ups 15 / 20 / 550. |
| Full flow title | Setup/callback genuine full-page title 28 / 36 / 600 where the owning route uses that role; no giant Overview hero. |
| In-page section | Recent mail, KYC profile/requests, Receipts/Overview/Categories/history/recent headings 14 / 22 / 600. Semantic heading variables win the base-layer locks. |
| Source group | Gmail/status eyebrow and receipt month/evidence labels 12 / 18 / 600 with normal tracking; month `h3` has a narrowly scoped global base rule. |
| Primary row text | KYC request/activity, receipt detail values and equivalent row names 14 / 21 / 550. |
| Ordinary supporting copy | 12 / 18 / 400; do not promote every support line to the distinct 13px helper role. |
| Form label | 15 / 22 / 550. The former Mail override was 14 / 21 / 550. |
| Workspace semantic input | 16 / 22 / 400 at ≤620px; 14 / 22 / 400 above620. The KYC paste and reply textareas opt into this role directly. Shared Task/raw controls can have their own phone breakpoint. |
| Ordinary MailActionButton | 12 / 18 / 550 label; transparent outer44 and neutral pill44. `prominent` on this wrapper does not restore a 17px label. |
| Utility action | Copy AI prompt, Skip, Manage Mail, Open mail and local paging 13 / 21 / 550 above620; 12 / 21 / 550 at ≤620, with ≥44px target. |
| Status and helper | Status 13 / 18 / 600; genuine helper 13 / 18 / 400. Toast title 13 / 20 / 500 and description 12 / 20 remain shared toast roles. |
| Portaled title | Mail-scoped Dialog/AlertDialog and AdaptiveDetailSurface title 20 / 28 / 600. The paste dialog's former `text-2xl font-bold` override is removed. Receipt/KYC Task descriptions are 14 / 20 / 400 in the actual Task context. |
| Metrics and content emphasis | Saved count remains `ui-text-large-page-title` 28 / 34 / 600; tabular amount/count, filter labels, badges, provider text, illustrations and authored document passages retain their matching owners. The KYC preview is decorative, not a second form. |
| Shared full-primary | Setup/footer or vault controls using the unscoped shared primary remain 17 / 22 / 650 where that primitive actually owns them; destructive AlertDialog controls keep their shared variant. |

CSS layer precedence matters: the base-layer important heading locks consume
context variables, and the prior global receipt-month selector beat local
utilities. The correction changes only that Mail month selector. A portalled
child does not inherit `.app-page-shell` ancestry, so Paste, Manage, monitoring,
receipt updates, KYC review and receipt detail place Mail scope on their actual
portal content. Rendered assertions check the header, tabs, Paste title/input/
utility, collection headings and month group after Lightning CSS optimization.
Shared grant-replacement and vault surfaces keep their security owner and are
separate from Mail's ordinary CTA normalization. Physical accessibility and
native OS/provider typography still need device evidence.

Sources: [family, tokens, cascade and route CSS](../../app/globals.css),
[semantic wrappers](../../components/app-ui/typography.tsx),
[button recipes](../../lib/ui/button-variants.ts),
[task control overrides](../../packages/morphy/src/ui/task-surfaces.module.css),
[paste actions](../../components/gmail/kyc-paste-details-dialog.tsx),
[editor](../../components/agent/email-rich-text.tsx).

## Compatibility screens and deliberately unmounted implementations

### Separate `/one/setup/email` KYC setup

This is the legacy platform-mailbox setup, not personal Gmail monitoring.
The capability registry hides it as a second roster agent. Its preference
loader and saver are a **retired shim that always resolves false** with no
preference API. Do not present the visible switch as a functioning persisted
Mail preference or confuse it with personal Gmail's real monitoring PATCH.

| Step/control | Exact content, effect and negative branch |
| --- | --- |
| Cinematic introduction | **One · KYC**, **Replies, ready when you are.**, **You approve every reply.**, **Continue**. Shared introduction local-session behavior. |
| Identity preface | **Bring your profile with you**, **Import from ChatGPT or another AI**, **Ask your other AI for an export, then paste its response here.** Existing intake skips; intake read failure also proceeds. |
| **Skip** | Accessible **Skip identity checks**; continues without import or persisted preference. |
| Prompt section | **1. Copy this request**; accessible **Copy import request**. Clipboard feedback **Request copied to clipboard.** is optimistic: promise is not awaited/caught here. |
| Response section | **2. Paste the response**; placeholder **Paste the profile export from ChatGPT, Claude, or another AI.**; accessible **Paste your profile export**. |
| Optional identity fields | **3. Your details (optional)**; **Legal name**, **Date of birth**, **Sex**. Date **Your age is worked out from this. The date itself is never shared.** / **Enter a real past date.** Sex **Recorded only as you write it, and never guessed from anything else.** |
| **Import & Continue** | Trimmed summary>5 characters, blank/valid past DOB, not started. Same intake save with optional legalName/dateOfBirth/sex; immediately continues, background import. Missing auth **Sign in before saving your details.** |
| Import feedback | **Importing your profile into Memory in the background…**; returned success or **Your information is now saved in Memory.**; **We couldn't save your details to Memory. Nothing new was added.** |
| Vault import prerequisite | **Set up your private vault** / **Create or unlock your vault before importing your profile.** Success **Your vault is ready. Import your profile to continue.** Requires another explicit Import click. |
| Preference page | **Identity checks**; **Requests must come from {user.email or your verified mail}.** |
| Preference group | **Response preparation** / **One finds requests. You approve every reply.** |
| Switch | **Prepare automatically**, accessible **Prepare replies automatically**. Loader ready/off; off description **No mail requests will trigger One**. |
| Conditional descriptions | **Enabled for one@hushh.ai**; **Private Relay needs a verified non-relay sending address**; error **Preference unavailable. Retry before finishing.** These strings remain authored even though shim does not persist enabled state. |
| **Retry preference** | **Load the authoritative account preference again.** Calls shim again, not a real preference endpoint. |
| Toggle on/off | Requires signed in, ready load, not saving. Optimistic local change; enabling with vault first ensures client connector, relay checks verified non-relay alias, then false saver causes failure/revert. No functioning preference commit. Preparation can already have written connector even though toggle reverts. |
| Toggle errors | **Couldn't load this setting. Try again.**, **Verify a non-relay sending address first.**, **Couldn't save this setting. Try again.** |
| Finish/skip | Load-ready **Finish KYC setup**, support **This capability is ready. You can return to setup.**; not ready **Skip KYC setup**, **You can return to this setup any time.** Finish depends on load-ready state, not enabled preference. Shared coordinator settlement applies. |

The exact compatibility copied request is:

> Can you share one to two pages of the information you have about me for an external agent? Use simple Markdown bullet points under Facts, Preferences, and Commitments. Include any KYC-related information you have, and clearly note anything uncertain or missing. Do not include passwords, PINs, security codes, or authentication keys.

The shared intake and relay/connector preparation API side effects are listed
below; they do not revive the retired automatic-response preference.

### Chat welcome Mail stack and in-chat Mail cards

`MailAttentionStack` mounts under One's chat welcome (not on the Puppy
surface) after vault unlock with Gmail connected. It reads the existing
information-request list and renders nothing unless there is a detected request
for the owner's details. Nothing is predicted or inferred from mail text.

| Element/control | Exact copy, reads, action and branches |
| --- | --- |
| Header | Group label **Mail**; count summary such as **2 requests for your details**. |
| **Brief me** | Accessible **Brief me on my mail**; sends the fixed prompt **Brief me on my mail** to One, never item text. Disabled whenever the welcome prompts are: while the chat checks for a draft saved before a Drive visit, while voice connects, or while a reply loads or streams. **Remind me later**, **Mark as done**, **Show all** and **Hide** stay usable. |
| Collapsed stack | Top card plus up to two decorative peeks. Card shows subtitle and relative time, then title; tapping the text opens the KYC screen. |
| **Remind me later** / **Mark as done** | Per item, accessible **Remind me later: {title}, {what was asked for}** / **Mark as done: {title}, {what was asked for}**. Later hides for 24 hours; done hides until the item's state changes. Toast **Hidden for 24 hours** / **Marked as done** with **Undo**. Focus is placed once the choice is applied, since applying it re-reads the device record and can bring other items back: it moves to the stack while any item is left; when none is, the stack is removed and keyboard use moves focus to the composer (**Message One**), while a tap leaves it so no phone keyboard opens. |
| **Show all** / **Hide** | Only with two or more items; expanded rows show a local date. The expanded state registers a Back layer that collapses it. Collapsing from the toggle or Back moves focus from a removed row to the toggle. |
| Choices storage | Device-local per owner (`hushh.mail_attention.v1.<ownerId>`), opaque state keys and times only; Mail itself is unchanged. Each choice builds on the record as stored at that moment, so another tab's choice or Reset is kept, and open tabs pick up another tab's change even while the stack is unmounted. If storage refuses a write (full or disabled), the choice still holds in this tab until it reloads and is saved with this tab's next successful write. Cleared on Reset or account deletion, kept across sign-out. |
| Refresh | Mount, focus, visible return, Feed changes and a visible-only 2-minute task, coalesced at least 15 seconds apart and vault-epoch fenced. Loading or failure shows nothing. |

In a One turn, an `ask_email_agent` result carrying the Email specialist's
`mail_brief` renders as the **Mail brief** card (`one.mail_brief.v1`). A brief
that fails validation (counts that don't match its items, a failed kind it
didn't request, or every requested kind failed) falls back to the Mail read
receipt when the result carries one, otherwise no card. The headline counts open
items only (any state but completed or cancelled), in category order, such as
**2 need you · 1 payment due**. With nothing open and every check finished, a
full brief (one that asked for every category) says **Nothing needs you in the
mail checked.** and a narrower one names what it checked, such as **No meetings
in the mail checked.**, or **No open meetings in the mail checked.** when a
settled row is shown. An unfinished check never clears anything: the headline
ends with **· Couldn't check for {kinds}** (past two kinds, **· Some checks
didn't finish**) after the open counts or, with nothing open, after **The checks
that finished found nothing that needs you** for a full brief or **No {finished
kinds} in the mail checked** for a narrower one. Kinds read **action items**,
**requests for your details**, **payments due**, **security notices** and
**meetings**, in card order, joined with commas and **or**. Rows show open items
first, labelled **Needs you**, **Asks for your details**, **Payment due**,
**Security** or **Meeting**; a completed item reads **Done** and a cancelled one
**Cancelled**, with a neutral icon, never counted and never shown with a due
date. **Show all {n}** / **Hide** appears with two or more items, and the
expanded list registers a Back layer that collapses it. Footers say what the
check couldn't see: **Only recent mail was checked.** when more mail sat outside
the page, **Some messages couldn't be read.** when any message had no readable
text, and **Some messages were only partly read.** when message text was
shortened. Durable history redacts the brief. The turn's **Gmail** Activity row reports
the read's own receipt status, whichever card renders: **Mail read finished.** beside a
brief, and **Handed to your receipts; no mail was read.** when the Email specialist hands
a receipts question back to One, live and after reload. A
receipt function the device cannot answer because it holds no saved receipts
becomes the existing Gmail connector card when the connector status already
says Gmail is disconnected. When Gmail is connected for receipt sync, the turn
first runs one bounded sync on this device (about 45 seconds, shared by every
receipt call in the turn) and shows **Syncing receipts…** (`one.receipt_setup.v1`,
no button); a finished sync reads **Receipts synced on this device.** and the
answer uses it. A sync that failed or ran out of time after saving some pages
answers from them with its incomplete-sync caveat and reads **Receipt sync didn't
finish on this device.**; one that saved nothing, or an unknown status, shows
**Receipts aren't synced on this device yet.** Neither has a button. Stopping the turn ends the wait and removes the syncing card.
Any other unavailable receipt answer shows no card. Nothing else starts a sync:
not unlocking, not opening Mail and not connecting Gmail. Disconnecting Mail stops every receipt sync first. When a
receipt answer is retired, only a finished answer reads **Receipt analysis was
shown for that turn.**; a failed turn keeps its error, a stopped one keeps
**Stopped.**, and a turn that had not finished or had no receipts reads
**Receipt analysis ended before it was shown. Ask again.** with its setup card kept.

Sources: [attention stack](../../components/agent/mail-attention-stack.tsx),
[attention read model](../../lib/agent/use-mail-attention.ts),
[device choices](../../lib/agent/mail-attention-dismissals.ts),
[brief and receipt cards](../../components/agent/mail-chat-card.tsx),
[experience parsing](../../lib/agent/mail-chat-experiences.ts),
[receipt sync](../../lib/mail/receipt-device-sync.ts),
[draft readiness notice](../../components/agent/email-draft-gmail-readiness.tsx).

### Unmounted inline Mail assistant and nudges

These source files have no production mount at the inspected revision.
Inventory them separately so a redesign does not accidentally restore old UI.

| Source-only implementation | Existing content/controls and real boundary |
| --- | --- |
| `GmailChatPanel` | **Mail assistant**; locked **Unlock your vault to chat with your inbox.**; ready **Ask what needs a reply, or to find anything in your inbox.**; suggestions **What needs a reply today?**, **Find unread mail messages from this week**, **Any invoices in my inbox?**. |
| Source-only chat controls | Textarea **Ask your inbox…**, accessible **Ask your inbox**; **Send inbox question**, disabled busy/blank. Enter sends,Shift+Enter newline; suggestions submit immediately. Busy **Reading your inbox…**; failure **Sorry — that couldn't be processed. Try rephrasing.**; **Clear conversation** clears messages/conversation ref, not typed input or in-flight request. |
| Compatibility chat wire | POST `/api/one/email/chat`, owner bearer plus derived chat-key header, `{message,conversationId}` → response/conversationId. Plain text only, no draft/action cards; React-only state. This is not current One handoff. |
| `GmailNudgesSection` | **Needs a reply**, **Inbox threads waiting on your response.**, empty **You’re all caught up — nothing needs a reply right now. ✅**; source projection filters type needs_reply. |
| Source-only nudges controls | **Refresh** / **Refreshing…**, disabled loading, nudges GET above. Busy **Loading needs a reply**, hidden **Loading needs a reply. Mail remains available.**; title/sender/relative time **From {sender} · {time}**, **just now**, **{n}m ago**, **{n}h ago**, **{n}d ago**. |
| Source-only draft stub | **Draft coming soon**, **Draft** permanently disabled, no drafting operation. Failure **Inbox details couldn’t load. Refresh to try again.** |

Sources: [compatibility setup route](../../app/one/setup/email/email-onboarding-setup-client.tsx),
[identity preface](../../components/onboarding/setup/kyc-identity-preface.tsx),
[retired preference shim](../../lib/onboarding/email-drafting-preference.ts),
[source-only chat](../../components/gmail/gmail-chat-panel.tsx),
[compatibility chat service](../../lib/services/email-chat-service.ts),
[source-only nudges](../../components/gmail/gmail-nudges-section.tsx),
[nudges hook](../../lib/gmail/use-gmail-nudges.ts).

### Shared prerequisite/preparation API detail

| Caller/action | Shared endpoint and exact relevant projection |
| --- | --- |
| Setup coordinator/OAuth correlation read | POST `/api/vault/bootstrap-state`, F, `{userId}` → normalized journey/setup state. Same-owner session cache/coalescing, forced freshness for terminal/callback reconciliation. Proxy→`/db/vault/bootstrap-state`. |
| Setup finish/skip/journey write | POST `/api/vault/pre-vault-state`, F, `{userId,...updates}` → normalized state/cache. Updates include full desired `setupCapabilityIds` or declined set and `onboardingJourneyVersion:1,onboardingPhase,onboardingActiveCapability,onboardingResumeRoute:"/one/setup",onboardingCallbackState,onboardingCallbackAttemptId?,expectedOnboardingJourneyUpdatedAt?,expectedOnboardingCallbackAttemptId?`. Version conflict must not settle another session's goal. Proxy→`/db/vault/pre-vault-state`. |
| Vault presence | Web GET `/api/vault/check?userId={uid}`, F, proxy POST `/db/vault/check` `{userId}`→`hasVault`; native vault bridge returns exists. Presence is not unlock authority. Credentials/token issuance stay in [Profile security](./profile.md). |
| Editable draft recipient list | GET `/api/one/connections`, F → `{items:[ConnectionSummaryEntry]}`, consuming `displayName,email`; shared list for all suggestions. Source-bound reply bypasses. |
| Private-memory read | GET `/api/pkm/domain-data/{uid}/{domain}` with optional repeated segment_ids, V bearer → encrypted blob/version/manifest, client decryption. Intake loads Soul memory then legacy completion only; direct reply reads exact selected domain segments. |
| Private-memory assessment | POST `/api/pkm/memory/proposals`, V, `{user_id,message,current_domains,current_manifests,memory_profile}` → prepared cards/previews/sourceCoverage. No encrypted commit merely from proposal. |
| Private-memory write / Mail To-do | Existing encrypted coordinator POST `/api/pkm/store-domain`, V → success/idempotent replay/conflict/version/message. Client encryption, local checkpoint/CAS and complete payload remain [Memory](./profile-memory.md) authority. To-do creates stable item and preserves completed/deleted state on same-ID retry. |
| Compatibility connector preparation | GET `/api/one/kyc/client-connector?user_id={uid}`, V plus encrypted connector-domain read; if missing/rotated key, generate/store encrypted private connector then POST same endpoint `{user_id,connector_public_key,connector_key_id,connector_wrapping_alg,public_key_fingerprint}`. No private key enters backend/public doc. |
| Compatibility relay check | GET `/api/account/email-aliases`, V → aliases `verification_status,email`; requires verified non-relay sender. Preference shim still returns false afterward. |

Drive attachment service accepts one reviewed downloadable file≤5MiB, metadata
bound8KiB, with verified filename/type/revision/checksum. Allowed types/extensions
PDF, JPEG/JPG, PNG, TXT and CSV. Review binding is rechecked before actual send;
Google-native document export/arbitrary file upload is not this card's feature.

Sources: [setup state service](../../lib/services/pre-vault-user-state-service.ts),
[bootstrap proxy](../../app/api/vault/bootstrap-state/route.ts),
[state proxy](../../app/api/vault/pre-vault-state/route.ts),
[vault service](../../lib/services/vault-service.ts),
[PKM service](../../lib/services/personal-knowledge-model-service.ts),
[client connector preparation](../../lib/services/one-kyc-client-zk-service.ts),
[client connector wire](../../lib/services/one-kyc-service.ts),
[alias service](../../lib/services/account-service.ts),
[Drive blob attachment](../../../consent-protocol/hushh_mcp/services/google_drive_blob_attachment_service.py).

## Known gaps, verification and change ownership

| Finding | Current truth / scope limit |
| --- | --- |
| All pages versus all source files | Contract covers mounted interaction paths plus explicitly labeled compatibility/source-only code. A component name or service method alone is not a shipped page/CTA. |
| Profile paste optimistic completion | Intake moves into requests before save acknowledgement. Save-started ref is one-shot for that mount; background failure does not itself restore the original form/draft. Do not promise automatic retry or successful persistence from navigation alone. |
| Due filter | Visible but always empty because no general due lifecycle exists. No undocumented date/amount inference added. |
| Direct KYC review | Errors outside open modal; no universal busy dismissal guard, no displayed expiry, unavailable private-field labels ignored, partial scan counters not surfaced, incomplete direct-section race/dedupe protection. These are source findings, not fixes delivered by this contract. |
| Disconnect wording | Server artifacts are cleared; verified encrypted device snapshot can remain, with distinct success text. Private-memory statements are separate. |
| Native compose | Service type declares compose purpose but native-start parser accepts read/send; native compose is not verified supported merely from the type. |
| Draft send consent closed without an answer | The draft card offers no **Cancel sign-in**, and the popup wait ignores a closed window, so the attempt ends at expiry (about 10 minutes). The connector status cannot see a switched-off send, so that path can report sending allowed until Send is refused with `GMAIL_SEND_DISABLED`, which offers **Reconnect Gmail**. Adding `send_enabled` to the status payload closes it. |
| Receipt attention filter | The hub admits the list filter `attention`, but clients keep declaring the pre-attention schema until every hub and owner pod admits it; overdue or due items come from each row's status, newest 25 at most. |
| Font/AlertDialog cascade | Source values and conflicts are documented. Definitive compiled max-width, full-product wrapping, long-content keyboard access, screen-reader and physical Dynamic Type need runtime proof. |
| Founder Wiki | No authenticated Founder Wiki refresh/read capability was available in this task. No private wiki content was copied or future-state claim promoted. Current-source documentation does not depend on a wiki implementation claim. |

Read-only specialist evidence checked mounted frontend routes/tabs, exact copy,
API callers/proxies/backend schemas, request/delivery state, storage and
layout/type owners at the pinned revision. No Gmail account, real message,
provider grant, credential, deployed flag, scheduler or native device was used.
This presentation pass changes Mail UI and this contract, while leaving endpoint,
consent policy, action semantics, schema, provider state and deployment unchanged.

### Existing authoritative tests and what they cover

These files are the nearest executable evidence owners. The dated results below
identify those actually run for this presentation pass.

| Contract | Existing verification owner |
| --- | --- |
| Tabs/default/deep-link/local retention and inactive controls | [workspace navigation](../../components/gmail/__tests__/gmail-workspace-navigation.test.tsx), [Mail route](../../__tests__/app/one/gmail/gmail-page-client.test.tsx), [setup route](../../__tests__/app/one/setup/gmail/gmail-onboarding-setup-client.test.tsx) |
| OAuth attempt/owner/return/connection cache | [popup](../../__tests__/lib/profile/gmail-oauth-popup.test.ts), [callback](../../__tests__/app/profile/gmail/oauth/return/page.test.tsx), [connector store](../../__tests__/lib/profile/gmail-connector-store.test.tsx), [status cache](../../__tests__/services/gmail-receipts-service-status-cache.test.ts) |
| Receipt response validation, storage/owner/fences | [live service](../../__tests__/services/gmail-receipts-live-service.test.ts), [device boundary](../../__tests__/lib/profile/receipt-storage-boundary.test.ts), [snapshot fence](../../components/gmail/__tests__/gmail-receipt-memory-snapshot-fence.test.tsx), [backend live route](../../../consent-protocol/tests/test_gmail_receipt_live_routes.py) |
| Receipt table, pagination and layouts | [table](../../__tests__/components/gmail-recent-receipts.test.tsx), [pagination layout](../../e2e/receipt-pagination.layout.spec.ts), [storage layout](../../e2e/receipt-storage.layout.spec.ts), [sync hero layout](../../e2e/receipt-sync-hero.layout.spec.ts) |
| Overview rows, search, open/reply and isolation; handoff | [Overview behavior](../../__tests__/components/mail-overview-next.test.tsx), [client](../../__tests__/mail/mail-overview-client.test.ts), [handoff](../../__tests__/mail/mail-compose-handoff.test.ts), [routes](../../../consent-protocol/tests/test_mail_overview_routes.py), [service](../../../consent-protocol/tests/services/test_mail_overview.py) |
| Overview geometry/menu and KYC retained panes | [Overview layout](../../e2e/mail-overview.layout.spec.ts), [connection layout](../../e2e/mail-kyc-connect.layout.spec.ts), [KYC hero layout](../../e2e/kyc-profile-hero.layout.spec.ts) |
| KYC intake/request selection, SSE, opt-out and source attachment | [intake](../../__tests__/components/gmail-verification-onboarding.test.tsx), [request UI](../../__tests__/components/gmail-information-requests-section.test.ts), [wire/SSE](../../__tests__/services/gmail-information-requests-service.test.ts), [exact draft](../../__tests__/services/gmail-information-request-draft-service.test.ts), [source attachment](../../components/agent/__tests__/gmail-information-request-attachment.test.tsx) |
| Metadata-only queue/source/request auth | [request routes](../../../consent-protocol/tests/test_gmail_information_request_routes.py), [monitor service](../../../consent-protocol/tests/services/test_gmail_personal_information_request_service.py) |
| Editable send/save/Drive/unknown retry and safe wire | [draft card](../../components/agent/__tests__/email-draft-card.test.tsx), [activity](../../components/agent/__tests__/email-delivery-history-card.test.tsx), [delivery client](../../__tests__/services/email-delivery-service.test.ts), [rich text](../../components/agent/__tests__/email-rich-text.test.tsx) |
| Atomic provider boundary and source-derived reply | [delivery routes](../../../consent-protocol/tests/test_one_gmail_delivery_routes.py), [delivery ledger](../../../consent-protocol/tests/services/test_gmail_delivery_service.py) |
| Voice draft/offered-open/schedule races | [bridge](../../components/one-voice/__tests__/one-voice-mail-draft-bridge.test.tsx), [tool-result card](../../components/one-voice/__tests__/tool-result-card.test.tsx), [open layout](../../e2e/one-voice-mail-open.layout.spec.ts), [Mail tools](../../../consent-protocol/tests/one_voice/test_tools_mail.py), [schedule](../../../consent-protocol/tests/one_voice/test_mail_schedule.py) |

Earlier documentation-only verification completed on 21 October 2026: Tier-A,
stale-candidate and folder inventories; local source-link, Markdown table/fence
and whitespace checks; and the full `./bin/hushh docs verify` in a clean
verification worktree carrying the same five documentation files. The full
runner passed runtime parity, links, governance, brand, workspace smoke,
shareable links, encryption compliance and its smoke check. The original
workspace's shareable-links stage encounters unrelated temporary PostgreSQL
HTML; those files were preserved.

For the 24 October 2026 presentation pass, the mounted WebKit fixture passed
96 tests with optimized CSS and real product fonts. Seven focused unit files
passed 84 tests, including setup, callback, workspace navigation, KYC intake,
request actions, receipt rows and saved-state behavior; six adjacent route,
connector, request-wire and receipt-storage files passed another 73 tests. Typecheck, changed-file
ESLint, Back/Search regeneration, `ui:doctor`, cache checks (102 tests),
`verify:docs`, the full `./bin/hushh docs verify` runner, and the
render-performance check passed. Design-system structure,
accent, hierarchy and restraint checks passed; the aggregate design-system
command still fails at its brand-assets stage, which reports unrelated generated
SVG/native assets as stale. Those assets were not changed in this Mail pass.
Live provider/device acceptance remains unverified and must be tied to its exact
revision/environment. Pre-push core and hosted CI outcomes belong to the
publishing PR and its exact head. Future changes should reuse shared primitives
and update this contract with actual behavior, without creating a second
route/action/schema/font registry.


## Receipts are shelved

Mail has three tabs: **Overview**, **Inbox** and **Follow-ups**. There is no
Receipts tab, and opening Mail reads no receipts, because scanning them was most
of what Mail spent on AI. An old `?workspace=receipts` link opens the Overview.
The next two sections, and every Receipts line in this file, describe
code that is kept but not mounted.

## Receipt continuity during processing migration

Legacy cache write retirement does not disable the owner-authorized stateless
live reader for eligible Shared accounts. The Receipts workspace restores its
account snapshot first and quietly catches up on entry/return. Live progress uses
actual resource stages and verified page counts; retired run metrics are not
processing evidence. Limited coverage says some Mail remains unchecked.

The separate Earlier saved receipts collection is owner history with unknown
Google-account provenance. It has no current-account overview totals or provider
source actions. Its closed encrypted device archive survives ordinary disconnect
and sign-out; lock clears plaintext, while Reset/delete remove the owner archive
and fence pending recovery. Private accounts only restore local history.

View details opens the Receipt updates dialog; Back and Got it close it and
restore the trigger. Manage Mail opens the existing connector pane and returns
focus to that persistent trigger. No acknowledgment changes consent or hosting.
A failed local restore has a distinct retry action, which cannot enable an
unavailable provider scan. The migration-empty state has no automatic-update
promise and no fabricated processing indicator.

## Receipts: insights and Recurring bills (tracking only)

Owners: [header and list](../../components/gmail/receipts), [All receipts](../../components/gmail/gmail-recent-receipts.tsx), [insight, cadence, price-rise and filter logic](../../lib/mail), [tracking store](../../lib/mail/receipt-tracking.ts).

- **One noticed.** One card at a time: a headline, one reason, one action (for example **Review plans**) and **See all**. Tapping the card opens **Why you're seeing this**: the emails behind the finding, each with its provider, date and exact quote, and **View email** to read the provider's own message with the quoted passage marked. The finding is made by One's backend Mail agent, not by a rule: for the connected mailbox only, it reads the receipts the device holds plus the other recent mail from the same providers, and a model decides whether anything deserves attention (it may decide nothing does). The server then checks every message reference, quote, amount, date and rule before anything is shown. Findings: three or more active plans that the emails show are the same kind of plan, such as streaming, in one currency (a monthly total only when every plan is monthly); a paid plan plus the provider's own explicit statement, to the same address and about the same plan, that the account was not used for N days (a message that says you did use it, a condition such as "if you haven't...", a general note, or another profile or plan can only ever be asked about as **Do you still use this plan?**, or not shown at all); a refund the provider promised, with no confirmation in the mail after the promised date ("I couldn't find the refund confirmation"; One reads mail, not the bank); a possible double charge (one order with two emails is not two charges; two order numbers are two purchases); and a bill or announced price strictly above 20%. A later confirmation, cancellation or new notice updates or removes a finding.
- **Honest freshness.** Saved findings load with the receipts. A check runs only when the saved receipts changed, or the last good check is a day old; never on every page open. While it runs the card says **Checking for updates**; if it fails the saved findings stay with **Couldn't update. From 10 Dec.** and **Try again**. Until a check has worked once for this mailbox, findings read from the saved receipts alone stand in and are labelled **From your saved receipts**; they are never shown as One's mailbox check.
- **Your choices.** **Keep it** (a plan), **Not an issue** and saved plan choices are remembered for this mailbox. The same evidence has the same finding id, so it is not asked again; new evidence is a new finding. **I want to cancel** and **Cancel** on a plan only record the choice: One cancels nothing, changes no mailbox and starts no payment. A cancellation stays pending until the provider's own cancellation email arrives after the choice; only then does it count toward savings.
- **Price rise.** Variable bill: the newest paid bill against the middle of the three paid bills before it. Bills that came out the same each time are a usual amount, never an agreed price: an agreed price needs an agreement (a lease, a plan or subscription confirmation, a contract) that states it, and only a mailbox check can cite one. Strictly above 20%, using whole minor units, and only with three earlier paid bills and a newest bill from the last 60 days; otherwise nothing is shown and no baseline is invented.
- **Recurring.** A pattern needs three receipts on a regular rhythm. The screen is **Choose your bills**: the real count (**9 recurring payments**), **Add bill**, and one row per bill with a checkbox, its name, frequency and next date (**est.** from the receipts, or the date you set; **Date unknown** when there is none), the agreed amount or **Last** paid amount (**Amount on the bill** when unknown), and a menu. Selecting bills shows **N bills selected** with **Track selected bills**, which saves every selected bill in one change or none. A tracked bill shows a **Tracking** mark instead of a checkbox. The menu offers Track bill, See why and receipts, Change date, Skip this one, Stop tracking and Not a recurring bill. There is one step, so no step number is shown. **History** and **Activity** list each recorded choice. Stopped bills sit under **Stopped** with **Track again**.
- **No payments.** This screen tracks bills; it does not pay them and never calls a payment or bank service. Bank authorization, automatic debits and payment execution belong to a later phase.
- **Storage.** Tracked bills, skipped dates, review choices, reviewed insights and the last mailbox check's findings (with sealed keys that reopen their emails) are encrypted with the vault key and stored on this device beside the saved receipts. They are bound to the owner and the connected mailbox, so switching mailbox or account never shows another's choices, and Reset removes them. They do not sync to other devices. A failed save keeps the screen as it was and says so; a failed read shows **Try again** and never blocks the receipts.
- **Filters.** The unsupported Due filter is removed; an earlier saved selection (including `due`) resolves to **All**. Overdue stays, from each receipt's own evidence.
- **Back.** On Recurring or History, Back returns to All receipts, then follows the existing Mail Back hierarchy. Sheets close first.

## Private mailbox

An owner whose agent runs privately reads mail only through that runtime; the hub never serves their mail. The tabs are the same three, with the same sections, filled from the one selected mailbox.

- **Header.** One header: the app bar's **Mail** and the owner's avatar. The account sits between them on every tab, with a chevron: its name, the names of the ones that are on, or **All mailboxes**. There is no **Sync receipts** or **Check connection**. Tapping it opens the mailbox menu, a solid panel so the list behind never shows through: one switch per mailbox, each with what needs the owner in it (a mailbox One has not read yet shows no count rather than a guess), and **Add account** at the bottom only while fewer than three mailboxes are connected. A mailbox whose Google permission lapsed (or that cannot be read) counts toward the three and says **Needs sign-in**; choosing it opens Google sign-in for that mailbox. A mailbox the owner chose stays chosen while it cannot be read, and a row above the mail says its mail is not shown. The menu has no **Reconnect** or **Disconnect**: with several mailboxes a menu row cannot say which one it would affect.
- **Add account.** Opens Google’s account chooser. If the browser blocks the popup, choosing the same Mail action again within one minute uses the prepared connection. A verified existing Google account selects its current mailbox slot. Reconnect stays bound to the selected mailbox and grant.
- **Manage mailboxes.** The last row of the mailbox menu opens **Mailboxes** (a shared connection has no mailbox menu, so a button at the end of the tab opens it): each connected mailbox by name and address, with a pencil to rename it, whether it is connected or needs sign-in, which one is primary and what One may do with it, with its own **Disconnect**, **Sign in** when it needs it, and **Add account** while fewer than three are connected. Choosing one asks **Disconnect {name} ({address})?** naming it again, with **Keep connected**; nothing is deleted until that confirmation, and only that mailbox is disconnected. Disconnecting a mailbox other than the one on screen leaves the screen's receipts and reads alone.
- **Sync.** Opening Mail with the vault unlocked brings every tab up to date in the background, whichever tab is showing: the last Overview appears at once, and One reads new mail. No receipts are read. Replies to tracked conversations are watched from vault unlock, outside Mail. There is no manual sync button.
- **Overview.** **Needs your attention** (one card of rows, **Show all N**), **Reminders** and **Recent updates**, each with its own loading, empty and failure state. There is no **Recently completed** section: Recent updates is the one lower section, and it fills the width. The sections are cards with a thin border, a soft shadow and a rounded edge. A draft action opens **Review draft** and creates a Task only when it is saved.
- **Receipts.** The **All receipts** and **Recurring** tabs and their **Activity** or **History** action stay on screen while a scan runs, when a scan fails, and when nothing is saved; saved rows are kept.
- **Follow-ups.** A tab of its own, filled by the same check as the Overview, so opening it reads nothing. It has **Track a conversation** at its right edge, **In progress**, and **Done** folded away, each with its count. A follow-up the owner has to act on is a row of **Needs your attention** instead. An approved send is **In progress** until it is sent, and says so there if it did not go through. Rows follow the Overview's order, and a row keeps its place when One starts to track its email. A row has its title and time, then the person and what is next, one main button at most, and a menu. A row someone else has to answer says **Waiting on them** (**since {date}** once it is tracked). A file that arrived and could not be read is always under **Needs your attention** as **Review docs**, even after a follow-up was sent. A file the owner confirmed says **You confirmed the file is the right one.** and one marked done before the file was checked says **Marked done before the file was checked.** After **Confirm and send** the reply is confirmed by Gmail first: what the owner owed goes to **Done**, and a follow-up that asked someone waits under **In progress**.
- **Track a conversation.** On the board, **Track a conversation** opens a dialog over it: the selected mailbox, **Person or topic**, and a scrollable list of conversations (subject, sender name and address). It loads recent conversations on open; typing searches that mailbox after a short pause, clearing the field restores recent conversations, and only the answer to the current query is shown. Choosing a conversation reads it at once (**Reading this email…**); **Track** then creates or reuses one Task linked to that exact email and starts watching for the reply. **What are you waiting for?** appears only when the email alone does not show the promise, with **Check email**. Opening or searching creates nothing, and closing returns to the same board. The board has no **Back to Mail** and does not repeat the address; the app Back control leaves it, and details open over the board in a dialog or mobile sheet. Each card has one primary action and a quiet **Why am I seeing this?**: **Draft reply** (the owner owes the reply) or **Review draft**, **Follow up** (waiting on someone else), **View reply** or **Review document** once the reply arrived. **Why am I seeing this?** shows the saved reason and quoted promise immediately. **View email** reads the linked email. **Follow up** opens **Next step**: watching status, then **Draft for my review** (**Now**, or **Later** with a date and time), **Send one follow-up** (approved first; stops if the reply arrives) or **Remind me**, with one primary button for the choice. Dialogs and sheets hold one primary button; there is no full-page detail and no **Back to Follow-ups**. A draft dialog opens at once and fills in while the mailbox answers; a failure stays in the dialog with **Try again**.

## Tracked conversations

The **Follow-ups** tab holds them. **Track a conversation** asks which
mailbox when there are several. All mailboxes combines verified
connections and sends each evidence or draft action back to its source mailbox.

Tracking records one obligation in the encrypted shared Tasks collection and
starts its reply watch; a task tracked before this is watched after one **Watch** tap.
The source link opens the email containing the promise. The watch checks
on vault unlock and about once a minute while One is visible, on any page. It
checks each watched task against its own mailbox and connection. A matching
reply completes the encrypted task and clears its watch. Locking the vault or
hiding One pauses checks. Returning to an unlocked One checks again. Review of a
received document requires opening the attachment and confirming review before preparing
the next draft. An exact approved send uses the private agent's qualified
one-time scheduler where available. Its final check can suppress delivery, and
only a confirmed provider receipt enables the sent-email link.

In a tracked conversation, **Remind me in One** lets the owner choose a local date
and time. **Save reminder** stores that instant on the encrypted Task and turns on
its reply watch. The owner can change the time or cancel the personal reminder.
One checks the watched thread before showing a due reminder while the app is
visible and the vault is unlocked. It checks overdue reminders on return. Matching
evidence completes the Task and cancels its pending reminder in the same saved
change. This action sends no email. An independently approved outgoing follow-up
has its own schedule and controls.

### Recent updates and Follow-ups (final intelligence pass)

Opening a **Recent updates** row shows the same single grey badge as an attention card,
in the same order (**Urgent**, **Important**, **Starred**, **Marked important**, **{name} reacted {emoji}**),
only when there is something to do, and tapping it opens **Why am I seeing this?**. The same notice that arrived more
than once (a security alert, several "access granted" mails) is one row that says **Repeated N times** when open.

**Needs your attention** lists the emails that need the owner, and the conversations they track that do.
**Follow-ups** lists what waits on someone else. A request One already tracks is listed once: as its email, or
as the follow-up when only that holds a kept draft or a file to check. **Mark done** in the menu of an email
finishes the follow-up One tracks for it.

One number says what needs the owner, everywhere: the rows under **Needs your attention**, the banner
(**7 emails need you**), the mailbox menu's count, and the dashboard tile. They share one rule,
`splitAttention`. Until the mail was read there is no number, never zero.

### Reminder sound

A reminder that comes due stays on screen as the persistent prompt at the top, and while it waits it also
rings: the Location tone, repeated every two and a half seconds, at most twelve times, one alarm for each
reminder and never one for each re-render. The sound stops the moment that reminder is opened, snoozed or
dismissed, and when the vault locks. The prompt has one setting, **Sound on** / **Sound off**, kept on
this device; the sound is on until the owner mutes it. Browsers only allow audio after a touch of the page,
so audio is readied when the vault unlocks and on every tap or key press; a reminder that comes due before
that still shows its prompt, and rings on the next beat after the owner's next tap. The sound is added to
the prompt and never replaces it. Outside the app (a closed tab, a locked vault) nothing rings: that needs a
push, which needs a written decision on what a push may reveal while the vault is locked.

