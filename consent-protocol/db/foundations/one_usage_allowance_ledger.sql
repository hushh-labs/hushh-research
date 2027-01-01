-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- Additive reconciled usage and recurring monthly allowance ledger for One
-- text chat and Live Voice, plus rolling 24-hour PAYG spillover guardrails.

CREATE TABLE IF NOT EXISTS public.one_usage_allowance_accounts (
    user_id TEXT NOT NULL,
    period_month DATE NOT NULL,
    allowance_microusd BIGINT NOT NULL CHECK (allowance_microusd > 0),
    reserved_microusd BIGINT NOT NULL DEFAULT 0 CHECK (reserved_microusd >= 0),
    settled_microusd BIGINT NOT NULL DEFAULT 0 CHECK (settled_microusd >= 0),
    text_settled_microusd BIGINT NOT NULL DEFAULT 0 CHECK (text_settled_microusd >= 0),
    voice_settled_microusd BIGINT NOT NULL DEFAULT 0 CHECK (voice_settled_microusd >= 0),
    text_tokens_total BIGINT NOT NULL DEFAULT 0 CHECK (text_tokens_total >= 0),
    voice_audio_in_seconds INTEGER NOT NULL DEFAULT 0 CHECK (voice_audio_in_seconds >= 0),
    voice_audio_out_seconds INTEGER NOT NULL DEFAULT 0 CHECK (voice_audio_out_seconds >= 0),
    voice_rapid_drain_warned_at TIMESTAMPTZ,
    phone_verified_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, period_month)
);

CREATE INDEX IF NOT EXISTS idx_one_usage_allowance_accounts_period
    ON public.one_usage_allowance_accounts (period_month, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.one_usage_allowance_ledger (
    reservation_id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    period_month DATE NOT NULL,
    usage_day DATE NOT NULL,
    surface TEXT NOT NULL CHECK (surface IN ('text_chat', 'live_voice', 'tool_narration', 'background')),
    project TEXT NOT NULL,
    model TEXT NOT NULL,
    billing_lane TEXT NOT NULL CHECK (
        billing_lane IN ('gsu_dedicated', 'payg_spillover', 'live_voice_payg', 'owner_byok')
    ),
    sku TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('reserved', 'settled', 'released', 'expired')),
    reserved_microusd BIGINT NOT NULL DEFAULT 0 CHECK (reserved_microusd >= 0),
    settled_microusd BIGINT NOT NULL DEFAULT 0 CHECK (settled_microusd >= 0),
    incremental_payg_microusd BIGINT NOT NULL DEFAULT 0 CHECK (incremental_payg_microusd >= 0),
    prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
    cached_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cached_tokens >= 0),
    output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
    thoughts_tokens INTEGER NOT NULL DEFAULT 0 CHECK (thoughts_tokens >= 0),
    audio_in_seconds INTEGER NOT NULL DEFAULT 0 CHECK (audio_in_seconds >= 0),
    audio_out_seconds INTEGER NOT NULL DEFAULT 0 CHECK (audio_out_seconds >= 0),
    audio_in_tokens INTEGER NOT NULL DEFAULT 0 CHECK (audio_in_tokens >= 0),
    audio_out_tokens INTEGER NOT NULL DEFAULT 0 CHECK (audio_out_tokens >= 0),
    is_emergency BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    settled_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_one_usage_allowance_ledger_user_month
    ON public.one_usage_allowance_ledger (user_id, period_month, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_one_usage_allowance_ledger_reconciliation
    ON public.one_usage_allowance_ledger (usage_day, project, model, billing_lane, sku);

CREATE INDEX IF NOT EXISTS idx_one_usage_allowance_ledger_payg_window
    ON public.one_usage_allowance_ledger (created_at DESC)
    WHERE billing_lane IN ('payg_spillover', 'live_voice_payg');

CREATE INDEX IF NOT EXISTS idx_one_usage_allowance_ledger_open_reservations
    ON public.one_usage_allowance_ledger (status, created_at)
    WHERE status = 'reserved';

CREATE TABLE IF NOT EXISTS public.one_usage_reconciliation_daily (
    usage_day DATE NOT NULL,
    project TEXT NOT NULL,
    model TEXT NOT NULL,
    billing_lane TEXT NOT NULL CHECK (
        billing_lane IN ('gsu_dedicated', 'payg_spillover', 'live_voice_payg', 'owner_byok')
    ),
    sku TEXT NOT NULL,
    turns_count BIGINT NOT NULL DEFAULT 0 CHECK (turns_count >= 0),
    prompt_tokens BIGINT NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
    cached_tokens BIGINT NOT NULL DEFAULT 0 CHECK (cached_tokens >= 0),
    output_tokens BIGINT NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
    thoughts_tokens BIGINT NOT NULL DEFAULT 0 CHECK (thoughts_tokens >= 0),
    audio_in_seconds BIGINT NOT NULL DEFAULT 0 CHECK (audio_in_seconds >= 0),
    audio_out_seconds BIGINT NOT NULL DEFAULT 0 CHECK (audio_out_seconds >= 0),
    settled_microusd BIGINT NOT NULL DEFAULT 0 CHECK (settled_microusd >= 0),
    incremental_payg_microusd BIGINT NOT NULL DEFAULT 0 CHECK (incremental_payg_microusd >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (usage_day, project, model, billing_lane, sku)
);

CREATE TABLE IF NOT EXISTS public.one_usage_spillover_alerts (
    alert_key TEXT PRIMARY KEY,
    alert_kind TEXT NOT NULL CHECK (
        alert_kind IN (
            'threshold_50',
            'threshold_75',
            'threshold_90',
            'ceiling_tripped',
            'hourly_burn_spike'
        )
    ),
    rolling_24h_microusd BIGINT NOT NULL CHECK (rolling_24h_microusd >= 0),
    ceiling_microusd BIGINT NOT NULL CHECK (ceiling_microusd >= 0),
    hourly_burn_microusd BIGINT NOT NULL DEFAULT 0 CHECK (hourly_burn_microusd >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Refresh migration 201 deletion write guards for the new user_id tables.
SELECT public.install_account_deletion_write_guards();
