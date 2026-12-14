# People message key recovery

[One architecture](./README.md) · [Calling release prerequisites](./people-calling.md)

Classification: `canonical`.

This is a disabled prerequisite for recoverable People message encryption.
Existing messages and attachments keep their current server-readable custody.
The new content codec is not connected to message transport or calling admission.

## Account key custody

Each account has a purpose-specific P-256 recipient key. The client wraps its
private JWK with the unlocked vault key before registration. The encrypted
payload binds its purpose, canonical account owner, public person reference,
key identifier and private/public tuple. Only that encrypted backup may persist;
recovered private handles are nonextractable and remain in memory for one
unlocked owner episode. The legacy Location raw-key cache is not used.

The authenticated owner's `GET /api/one/messages/encryption/keys` returns its
active recovery record. `POST` requires the exact expected active key identifier,
including an explicit `null` for first enrollment. Both require vault-owner
authority. There is no public peer directory or historical-key endpoint yet.
`DIRECT_MESSAGES_CLIENT_E2EE_ENABLED` defaults off. The disabled directory does
not initialize its own database client; normal vault-owner authentication and
revocation checks still apply.

First enrollment on two devices has one committed winner. A losing client reads
and recovers that winner; a failed decrypt never creates a replacement key.
Rotation retains immutable historical backups. Owner deletion fences writes and
cascades all versions. Responses and validation failures are private, uncached
and do not echo key material. Request bodies are bounded before parsing.

Migration 493 registers the table and its lifecycle with the existing release
manifest, environment schema contracts and runtime topology. It installs the
canonical account-deletion guards. SQL rollback locks the table before checking
for recovery records and refuses a nonempty table. Application rollback keeps
the backups; no live installation is performed by this source change.

## Remaining protocol and release work

The preparatory AES-GCM codec binds a fresh message key to both recipients,
conversation, client message identifier, reply and content revision. It seals
attachment metadata and bytes separately and preserves the original file across
caption edits. Bounded batched key recovery is cancelled on vault lock.

Authenticated encryption does not establish original sender identity when both
participants hold the content key. Before integration, add canonical signed
key enrollment, verified peer-key acceptance and signatures over complete message
and edit envelopes. Reuse the existing communication-device authority and peer
verification surface. Do not publish unsigned peer keys or treat this codec as
a finished messaging protocol.

Historical migration must preserve exact text, files, participants, replies,
timestamps, visibility and retry outcomes. Replacement-device recovery and
client-produced notification previews remain required. Retiring the legacy
server message key also requires retaining the existing navigation key.
Neither `DIRECT_MESSAGES_E2EE_QUALIFIED` nor native calling qualification is
changed by this prerequisite.
