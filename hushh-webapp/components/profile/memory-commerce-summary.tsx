"use client";

import { ProfilePaymentsLink } from "@/components/profile/profile-account-link";
import { SettingsRow } from "@/components/app-ui/settings-ui";
import { useCommerceRead } from "@/components/consent/use-commerce-session";
import { ScopeCommerceService, formatCommerceMoney, type CommerceAccount } from "@/lib/services/scope-commerce-service";

const hasPendingEarnings = (account: CommerceAccount) => (account.earnings?.pending_cents ?? 0) > 0;

/** One owner can feed either renderer without creating a second subscription. */
export function useMemoryCommerceSummary(active = true) {
  return useCommerceRead("memory-earnings", ScopeCommerceService.account, hasPendingEarnings, active, { warmSnapshot: true });
}
export type MemoryCommerceSummaryModel = ReturnType<typeof useMemoryCommerceSummary>;

/** One Earnings row. Payments and earnings owns funding, onboarding and transactions. */
export function MemoryCommerceSummaryView({ model }: { model: MemoryCommerceSummaryModel }) {
  const { user, data, loading, error } = model;
  if (!user) return null;
  const earnings = data?.earnings;
  const amounts = earnings ? [
    { label: "Pending earnings", cents: earnings.pending_cents },
    { label: "Available earnings", cents: earnings.available_cents },
    { label: "Unrecovered costs", cents: Math.max(earnings.debt_cents ?? 0, 0) },
    { label: "Withdrawal in progress", cents: Math.max(earnings.withdrawing_cents ?? 0, 0) },
  ].filter(({ cents }) => cents !== 0) : [];
  const invitation = data?.readiness?.capabilities.start_onboarding && !data.seller?.eligible
    ? "Set up payouts and view your wallet"
    : "View payments and earnings";
  return (
    <SettingsRow
      asChild
      title="Earnings"
      description={<>
        {amounts.map(({ label, cents }) => (
          <span key={label} className="block tabular-nums">{label}: {formatCommerceMoney(cents)}</span>
        ))}
        {error ? <span className="block" role="status">{error}</span> : null}
        <span className="block">{loading && !data ? "Checking earnings" : invitation}</span>
      </>}
      chevron
      testId="memory-earnings-row"
    >
      <ProfilePaymentsLink />
    </SettingsRow>
  );
}

/** Standalone web use retains the same single read owner. */
export function MemoryCommerceSummary() {
  return <MemoryCommerceSummaryView model={useMemoryCommerceSummary()} />;
}
