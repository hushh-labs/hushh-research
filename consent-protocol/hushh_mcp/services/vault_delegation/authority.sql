-- Dev-only reference schema. No credential material, tokens or free-form messages.
CREATE TABLE IF NOT EXISTS vault_delegation_clock (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    key_check TEXT NOT NULL, last_seen BIGINT NOT NULL CHECK (last_seen >= 0)
);
CREATE TABLE IF NOT EXISTS vault_delegation_heads (
    owner_id TEXT PRIMARY KEY NOT NULL, epoch BIGINT NOT NULL DEFAULT 0,
    entries BIGINT NOT NULL DEFAULT 0, tag TEXT NOT NULL,
    CHECK (epoch >= 0 AND entries >= epoch)
);
CREATE TABLE IF NOT EXISTS vault_delegation_stops (
    owner_id TEXT NOT NULL, epoch BIGINT NOT NULL, stopped_at BIGINT NOT NULL,
    PRIMARY KEY (owner_id, epoch)
);
CREATE TABLE IF NOT EXISTS vault_delegation_leases (
    request_id TEXT PRIMARY KEY NOT NULL, owner_id TEXT NOT NULL,
    requester_id TEXT NOT NULL,
    lease_id TEXT UNIQUE, snapshot TEXT NOT NULL, seal TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS vault_delegation_owner ON vault_delegation_leases(owner_id);
CREATE INDEX IF NOT EXISTS vault_delegation_peer ON vault_delegation_leases(requester_id);
CREATE TABLE IF NOT EXISTS vault_delegation_uses (
    lease_id TEXT NOT NULL, operation_id TEXT NOT NULL,
    PRIMARY KEY (lease_id, operation_id)
);
-- Refused attempts already recorded for one request or lease.
CREATE TABLE IF NOT EXISTS vault_delegation_refusals (
    subject TEXT PRIMARY KEY NOT NULL, refused BIGINT NOT NULL CHECK (refused > 0)
);
-- The site the unlocked owner saved with a credential. No row means no delegation.
CREATE TABLE IF NOT EXISTS vault_delegation_credentials (
    owner_id TEXT NOT NULL, credential_id TEXT NOT NULL, origin TEXT NOT NULL,
    PRIMARY KEY (owner_id, credential_id)
);
CREATE TABLE IF NOT EXISTS vault_delegation_audit (
    owner_id TEXT NOT NULL, id BIGINT NOT NULL, body TEXT NOT NULL, tag TEXT NOT NULL,
    PRIMARY KEY (owner_id, id)
);
