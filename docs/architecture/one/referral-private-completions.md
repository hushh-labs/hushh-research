# Private-runtime referral completion authority

Status: coverage is unavailable; private-runtime reports cannot mint points.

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
