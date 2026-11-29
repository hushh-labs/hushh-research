-- Unified Zero-Knowledge Information Exchange envelopes & single-item Secrets
-- sharing with tamper-evident SHA-256 hash-chained & HMAC-signed audit rows.
-- Additive and replay-safe: preserves all historical Drive & commerce tables untouched.

CREATE TABLE IF NOT EXISTS public.information_exchange_envelopes (
    envelope_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    recipient_user_id TEXT NOT NULL,
    exchange_kind TEXT NOT NULL CHECK (
        exchange_kind IN ('personal_details', 'connected_answer', 'document_copy', 'secret_item')
    ),
    scope TEXT NOT NULL,
    status TEXT NOT NULL CHECK (
        status IN ('escrowed', 'released', 'cancelled', 'revoked', 'expired', 'wiped')
    ),
    amount_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_cents >= 0),
    currency TEXT NOT NULL DEFAULT 'usd' CHECK (currency = 'usd'),
    commitment_digest TEXT NOT NULL CHECK (length(commitment_digest) = 64),
    recipient_key_id TEXT NOT NULL,
    recipient_key_fingerprint TEXT NOT NULL CHECK (length(recipient_key_fingerprint) = 64),
    wrapping_alg TEXT NOT NULL DEFAULT 'X25519-AES256-GCM',
    wrapped_key_b64 TEXT NOT NULL DEFAULT '',
    artifacts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    purchase_id TEXT,
    funding_id TEXT,
    payment_event_id TEXT,
    view_only BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    expires_at TIMESTAMPTZ NOT NULL,
    released_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    UNIQUE (owner_user_id, request_id)
);

CREATE INDEX IF NOT EXISTS idx_ie_envelopes_recipient_status
    ON public.information_exchange_envelopes (recipient_user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ie_envelopes_funding_escrow
    ON public.information_exchange_envelopes (funding_id)
    WHERE status = 'escrowed' AND funding_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ie_envelopes_purchase_escrow
    ON public.information_exchange_envelopes (purchase_id)
    WHERE status = 'escrowed' AND purchase_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.information_exchange_secret_shares (
    share_id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    secret_id TEXT NOT NULL CHECK (secret_id ~ '^sec_[a-f0-9]{16}$'),
    scope TEXT NOT NULL,
    share_mode TEXT NOT NULL CHECK (share_mode IN ('named_connection', 'fragment_link')),
    status TEXT NOT NULL CHECK (status IN ('active', 'revoked', 'wiped', 'expired')),
    recipient_user_id TEXT,
    recipient_key_id TEXT,
    recipient_key_fingerprint TEXT,
    wrapped_key_b64 TEXT,
    ciphertext_b64 TEXT NOT NULL DEFAULT '',
    iv_b64 TEXT NOT NULL,
    aad_b64 TEXT NOT NULL,
    ciphertext_sha256 TEXT NOT NULL CHECK (length(ciphertext_sha256) = 64),
    label_hint TEXT NOT NULL DEFAULT 'Shared secret',
    view_count INTEGER NOT NULL DEFAULT 0 CHECK (view_count >= 0),
    max_views INTEGER NOT NULL DEFAULT 5 CHECK (max_views >= 1),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    wiped_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_ie_secret_shares_owner_secret
    ON public.information_exchange_secret_shares (owner_user_id, secret_id, status);

CREATE INDEX IF NOT EXISTS idx_ie_secret_shares_recipient
    ON public.information_exchange_secret_shares (recipient_user_id)
    WHERE recipient_user_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.information_exchange_secret_share_audit (
    share_id TEXT NOT NULL REFERENCES public.information_exchange_secret_shares(share_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL CHECK (seq >= 1),
    owner_user_id TEXT NOT NULL,
    secret_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('created', 'revealed', 'copied', 'revoked', 'wiped')),
    actor_user_id TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    prev_hash TEXT NOT NULL CHECK (length(prev_hash) = 64),
    entry_hash TEXT NOT NULL CHECK (length(entry_hash) = 64),
    hmac_sig TEXT NOT NULL CHECK (length(hmac_sig) = 64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (share_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_ie_secret_share_audit_owner
    ON public.information_exchange_secret_share_audit (owner_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ie_secret_share_audit_actor
    ON public.information_exchange_secret_share_audit (actor_user_id, created_at DESC);

DO $$
BEGIN
    IF to_regprocedure('public.install_account_deletion_write_guards()') IS NOT NULL THEN
        PERFORM public.install_account_deletion_write_guards();
    END IF;
END $$;
