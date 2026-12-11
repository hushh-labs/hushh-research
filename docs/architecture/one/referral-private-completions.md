# Private-runtime referral completion authority

Status: general coverage is unavailable. An off-by-default UAT Mail witness
candidate requires separate installation and account-specific qualification.
Private-runtime reports alone cannot mint points.

The new scoring period needs evidence that the product action completed. A
signature establishes which private runtime sent a report, not that it sent an
email, changed Calendar or committed an owner-confirmed task. The whole owner pod
is the compromise boundary under the repository's private-agent contract.

## Implemented coverage

| Runtime | Mail, Calendar and confirmed PKM saves |
| --- | --- |
| Shared backend | Canonical provider-confirmed terminal transitions and exact confirmed commits feed migration 480. |
| Hosted ACE | Local proposals and sealed logs have no independent operation receipt. Some accounts have hub-held grants, but token issuance is not completion. |
| Owner cloud | The hub holds neither the owner's connector credentials nor plaintext log records. No completion authority crosses that boundary. |

`one_referral_completion_coverage.py` is the closed activation inventory. It
rejects client success, signed pod success and a provider object's state as
substitutes for the required operation receipt. Unknown future runtimes fail
closed. This inventory grants no action authority and never awards points.

## Why a SENT message and nonce are insufficient

Google documents that
[messages.insert](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/insert)
inserts into the owner's mailbox without sending, and accepts the `gmail.modify`
scope currently available to managed Mail. The
[label guide](https://developers.google.com/workspace/gmail/api/guides/labels)
states that insertion with the owner's From address automatically receives SENT.
A compromised runtime can include a new hub nonce in that inserted message.
Consequently, reading SENT, a matching marker and a message ID does not prove
`messages.send`. Migrated messages can also derive their internal date from a
client-supplied Date header, per the
[Message reference](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages).

Calendar resource readback likewise needs operation-specific evidence: a marker
on an existing event cannot certify that the requested create happened. A generic
resource-success report must not be labeled as an invite, cancellation or other
specific operation without the corresponding proof.

## Boundary required before enabling this coverage

Use an independently trusted, operation-specific producer outside the compromised
pod, or a provider-verifiable operation receipt. Bind it to the current owner,
serving placement/incarnation, approved provider account, logical operation and
original completion time. Persist retryable content-free receipts and deduplicate
by physical effect across hub/pod adapters. Recheck revocation and account erasure.

An out-of-pod writer or operation witness is new architecture. It must preserve
the existing owner-local confirmation and private-content boundaries; do not
forward email bodies, Calendar content or connector credentials to the hub merely
to increment a counter. Existing Sentinel CONNECT admission only observes an
allowed tunnel and cannot certify the encrypted provider operation inside it.

Until this boundary exists, activation must report missing coverage and remain
disabled for a rollout claiming all runtimes. Do not display unobserved private
actions as zero completed activity or assert that an app/Matrix reset fixed them.

The separately authorized initial UAT pilot uses `verified_sources` instead. It
awards only confirmed shared email sends, Calendar changes and canonical PKM saves.
The coverage catalog keeps other product operations and private runtimes blocked;
web and native copy list this scope explicitly. This does not admit private-runtime
assertions, and the database restricts this scope to UAT. Production remains pending.

## Account-specific UAT Mail witness candidate

Immediate plain sends reviewed in the app may use the existing isolated Sentinel
executor after the owner explicitly approves temporary processing of the outgoing
message and its short-lived Google access token. Neither reaches the hub. Drafts,
scheduled sends, thread replies, attachments, Calendar and PKM are outside this
candidate. Other owners retain the existing private send route.

The bounded pilot additionally requires the sender subject and email to match the
owner's independently authenticated Firebase Google sign-in identity. A different
Google mailbox cannot silently become eligible from a pod-provided sender label.

The enrolled app signs the normalized reviewed draft commitment, sender account
hash, credential identifier, proposal, active binding and one-shot operation.
Sentinel authenticates the owner sandbox's IP-bound surrogate and exact qualified
lease, asks the hub to claim the operation, independently checks Google identity,
rechecks surrogate revocation and calls only Google's fixed `messages.send`
endpoint. Only a successful send response creates an Ed25519-signed receipt under
a domain-separated key held outside the owner pod. A SENT resource or pod success
still grants no completion authority.

The review commitment includes a fresh browser-generated 256-bit salt that stays
in the private app/pod/executor path. The hub receives neither that salt nor the
message, preventing it from guessing short message contents from the commitment.

The hub independently reads the current Edge lease during preparation, claim
and receipt admission. A purpose-separated HMAC using the existing control-plane
identity master authorizes only that read; it grants no Edge administrative writes.
A missing or replaced lease refuses the witness path.

Migration 488 stores only consent and operation metadata. Claim and completion
lock the canonical registry and device authority, recheck consent, binding,
placement and erasure, and serialize on a durable operation row. Canonical Gmail
account/message hashes deduplicate physical sends across the shared and witness
adapters. The existing period policy calculates points; this path never chooses
an award or changes coin balances. Accepted receipts and their original completion
times are immutable.

The owner pod checkpoints the signed packet in its sealed log before terminal
acknowledgement. The existing heartbeat retries only packet delivery. A lost or
ambiguous provider response never authorizes another send. A crash between Google's
acceptance and receipt creation can remain uncertain; mailbox readback cannot
repair that proof gap, and no manual award is substituted.

Activation requires green source checks and independently verified hub, web,
owner-pod and Sentinel images. Keep `SENTINEL_PRIVATE_MAIL_UAT_ENABLED` disabled
until then. Install only the consenting owner's UAT opt-in, pinned to the observed
lease, registry placement epoch, Sentinel public key and
`hussh-sentinel-vertex@hushh-pda-uat.iam.gserviceaccount.com`. Opt-ins expire within
30 minutes and new leases fail closed. This bounded test requires unchanged-lease
observation; revoke the opt-in before replacement or stop the test immediately if
the qualified lease changes. Never silently repin or extend the approval.

Mail disconnect first withdraws the independent witness authority centrally. If
withdrawal cannot be confirmed, the app leaves private custody intact and reports
the failure. Already admitted dispatches remain unresolved until the independent
outcome drains; withdrawal never promises that an in-flight email was cancelled.
Signed outcomes can drain after withdrawal without awarding points. An ambiguous
dispatch remains unknown and blocks disconnect until independently reconciled;
never reset its reservation to retry a send.
A later connect does not restore witness consent. Production and
all-runtimes activation remain disabled. Source tests are not deployment or live
delivery evidence; qualify a new owner-reviewed send before marking E2E complete.
