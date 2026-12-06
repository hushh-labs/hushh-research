"use client";

import { ProfilePaymentsLink } from "@/components/profile/profile-account-link";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { useCommerceRead } from "@/components/consent/use-commerce-session";
import { ScopeCommerceService, formatCommerceMoney, type CommerceAccount } from "@/lib/services/scope-commerce-service";

const hasPendingEarnings = (account: CommerceAccount) => (account.earnings?.pending_cents ?? 0) > 0;

/** One owner can feed either renderer without creating a second subscription. */
export function useMemoryCommerceSummary(active = true) {
  return useCommerceRead("memory-earnings", ScopeCommerceService.account, hasPendingEarnings, active, { warmSnapshot: true });
}
export type MemoryCommerceSummaryModel = ReturnType<typeof useMemoryCommerceSummary>;

/** Memory shows canonical earnings; Payments and earnings owns funding, onboarding and transactions. */
export function MemoryCommerceSummaryView({ model }: { model: MemoryCommerceSummaryModel }) {
  const { user, data, loading, error } = model;
  if (!user) return null;
  const hasEarnings = Boolean(data?.earnings && (data.earnings.pending_cents !== 0 || data.earnings.available_cents !== 0 || (data.earnings.debt_cents ?? 0) > 0 || (data.earnings.withdrawing_cents ?? 0) > 0));
  const actionLabel =
    data?.readiness?.capabilities.start_onboarding && !data.seller?.eligible
      ? "Set up payouts and view your wallet"
      : "View payments and earnings";
  if (!hasEarnings) {
    return (
      <SettingsGroup title="Memory earnings" separatorInset>
        <ProfilePaymentsLink
          aria-label={actionLabel}
          className="block w-full rounded-[inherit] text-inherit no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent/70"
        >
          <SettingsRow
            title={actionLabel}
            description={error || (loading && !data) ? error || "Checking earnings…" : "Track payouts and balance from shared memory"}
            chevron
          />
        </ProfilePaymentsLink>
      </SettingsGroup>
    );
  }
  return (
    <SettingsGroup title="Memory earnings" separatorInset>
      <div className="space-y-2 px-4 py-3">
        {data?.earnings ? (
          <dl className="grid grid-cols-2 gap-3 text-sm">
            <div><dt data-pkm-row-description="true" className="text-muted-foreground">Pending earnings</dt><dd className="tabular-nums font-semibold">{formatCommerceMoney(data.earnings.pending_cents)}</dd></div>
            <div><dt data-pkm-row-description="true" className="text-muted-foreground">Available earnings</dt><dd className="tabular-nums font-semibold">{formatCommerceMoney(data.earnings.available_cents)}</dd></div>
            {(data.earnings.debt_cents ?? 0) > 0 ? <div className="col-span-2"><dt data-pkm-row-description="true" className="text-muted-foreground">Unrecovered costs</dt><dd className="tabular-nums font-semibold">{formatCommerceMoney(data.earnings.debt_cents!)}</dd></div> : null}
            {(data.earnings.withdrawing_cents ?? 0) > 0 ? <div className="col-span-2"><dt data-pkm-row-description="true" className="text-muted-foreground">Withdrawal in progress</dt><dd className="tabular-nums font-semibold">{formatCommerceMoney(data.earnings.withdrawing_cents!)}</dd></div> : null}
          </dl>
        ) : null}
        {error || (loading && !data) ? <p className="text-xs text-muted-foreground" role="status">{error || "Checking earnings…"}</p> : null}
        <ProfilePaymentsLink data-pkm-utility="true" className="inline-flex min-h-9 items-center text-sm font-semibold text-[color:var(--app-accent)] hover:underline">{actionLabel}</ProfilePaymentsLink>
      </div>
    </SettingsGroup>
  );
}

/** Standalone web use retains the same single read owner. */
export function MemoryCommerceSummary() {
  return <MemoryCommerceSummaryView model={useMemoryCommerceSummary()} />;
}
