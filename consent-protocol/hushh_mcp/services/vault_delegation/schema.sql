-- SQLite reference draft only. No production migration or executable lease state.
-- Inserting a request also queues its notice. A decision suppresses late notices.
CREATE TABLE IF NOT EXISTS vault_delegation_requests (
    request_id TEXT PRIMARY KEY NOT NULL,
    owner_id TEXT NOT NULL,
    requester_id TEXT NOT NULL CHECK (requester_id <> owner_id),
    connection_id TEXT NOT NULL,
    credential_id TEXT NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('sign_in', 'fill_form')),
    origin TEXT NOT NULL,
    max_uses INTEGER NOT NULL CHECK (max_uses BETWEEN 1 AND 100),
    requested_at INTEGER NOT NULL CHECK (requested_at >= 0),
    revocation_epoch INTEGER NOT NULL CHECK (revocation_epoch >= 0),
    duration_minutes INTEGER NOT NULL CHECK (duration_minutes BETWEEN 1 AND 1440),
    delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
    decision TEXT CHECK (decision IN ('approved', 'declined')),
    reason TEXT CHECK (reason IN ('not_now', 'wrong_scope', 'unknown_request')),
    lease_id TEXT,
    issued_at INTEGER,
    expires_at INTEGER,
    CHECK (
        CASE WHEN decision = 'approved' THEN
            reason IS NULL AND lease_id IS NOT NULL
            AND issued_at IS NOT NULL AND issued_at >= requested_at
            AND expires_at IS NOT NULL AND expires_at - issued_at BETWEEN 1 AND 86400
        ELSE
            lease_id IS NULL AND issued_at IS NULL AND expires_at IS NULL
            AND (reason IS NULL OR decision IS NOT NULL)
        END
    )
) STRICT;
CREATE INDEX IF NOT EXISTS vault_delegation_request_owner ON vault_delegation_requests(owner_id);
CREATE INDEX IF NOT EXISTS vault_delegation_request_peer
    ON vault_delegation_requests(requester_id);
