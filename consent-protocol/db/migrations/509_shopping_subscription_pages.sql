-- SPDX-License-Identifier: Apache-2.0
-- SPDX-FileCopyrightText: 2026 Hussh
-- An owner's shopping page and per-subscription event history both use keyset cursors.
CREATE INDEX IF NOT EXISTS idx_information_subscriptions_shopping_page
    ON public.information_subscriptions (owner_user_id, subscription_id)
    WHERE scope LIKE 'attr.shopping.preferences.%';

CREATE INDEX IF NOT EXISTS idx_consent_audit_subscription_flow_page
    ON public.consent_audit (user_id, (metadata->>'subscription_id'), id DESC)
    WHERE action = 'SUBSCRIPTION_FLOW';
