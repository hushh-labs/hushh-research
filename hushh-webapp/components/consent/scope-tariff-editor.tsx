"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { useLocalOnboardingActionHandler } from "@/lib/agent/local-onboarding-actions";
import { usePublishVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";
import { ProfilePaymentsLink } from "@/components/profile/profile-account-link";
import { useCommerceSession } from "@/components/consent/use-commerce-session";
import { dispatchConsentStateChanged } from "@/lib/consent/consent-events";
import { CacheSyncService } from "@/lib/cache/cache-sync-service";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  formatStandardDurationHours,
  REQUEST_DURATION_OPTIONS,
} from "@/lib/agent/action-directive-summary";
import { ScopeCommerceService, parseCommerceDollarInput, formatCommerceMoney, commerceReadinessCopy, type CommerceReadiness } from "@/lib/services/scope-commerce-service";
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription, AlertDialogFooter, AlertDialogCancel, AlertDialogAction } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";

export type SharingPriceReviewRequest = { id: string; proposedPriceCents?: number; proposedBaseHours?: number };

/** Tariffs belong to the exact authored scope handle, independently of its sharing switch. */
export function ScopeTariffEditor({ scopeHandle, machineScope, label, showSavedPrice = false, reviewRequest, onReviewClose, onPaymentsNavigate }: { scopeHandle: string; machineScope: string; label: string; showSavedPrice?: boolean; reviewRequest?: SharingPriceReviewRequest; onReviewClose?: () => void; onPaymentsNavigate?: () => boolean }) {
  const { user, userId, capture } = useCommerceSession(`tariff:${scopeHandle}:${machineScope}`);
  const ownerId = userId ?? undefined;
  const warmEntry = typeof ScopeCommerceService.peekOwnerTariff === "function"
    ? ScopeCommerceService.peekOwnerTariff(ownerId, scopeHandle, machineScope)
    : null;
  const pathname = usePathname();
  const memoryPresentation = pathname === "/one/pkm" || pathname?.startsWith("/one/pkm/") === true;
  const [open, setOpen] = useState(false);
  const [price, setPrice] = useState(() => ((warmEntry?.tariff?.price_cents ?? 0) / 100).toFixed(2));
  const [hours, setHours] = useState(() => String((warmEntry?.tariff?.base_duration_seconds ?? 604800) / 3600));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [readiness, setReadiness] = useState<CommerceReadiness | undefined>(() => warmEntry?.readiness);
  const [ready, setReady] = useState(() => Boolean(warmEntry?.readiness && (warmEntry.readiness.capabilities.set_free_tariff || warmEntry.readiness.capabilities.set_paid_tariff)));
  const [savedTariff, setSavedTariff] = useState<{ price: number; hours: number } | null>(() =>
    warmEntry ? { price: warmEntry.tariff?.price_cents ?? 0, hours: (warmEntry.tariff?.base_duration_seconds ?? 604800) / 3600 } : null,
  );
  const [review, setReview] = useState<{ amount: number; hours: number; key: string } | null>(null);
  const appliedRequest = useRef<string | null>(null);
  useEffect(() => { if (reviewRequest) setOpen(true); }, [reviewRequest]);
  useEffect(() => {
    if (typeof ScopeCommerceService.subscribeOwnerTariffCatalog !== "function" || !ownerId) return undefined;
    return ScopeCommerceService.subscribeOwnerTariffCatalog(() => {
      const next = ScopeCommerceService.peekOwnerTariff(ownerId, scopeHandle, machineScope);
      if (!next) return;
      setSavedTariff({ price: next.tariff?.price_cents ?? 0, hours: (next.tariff?.base_duration_seconds ?? 604800) / 3600 });
      setReadiness(next.readiness);
      setReady(next.readiness.capabilities.set_free_tariff || next.readiness.capabilities.set_paid_tariff);
    });
  }, [ownerId, scopeHandle, machineScope]);
  const closeEditor = () => { if (!busy && !review) { setOpen(false); onReviewClose?.(); } };
  const cancelReview = () => { if (!busy) setReview(null); };
  useBackLayer(pathname, open ? 20 : 0, () => { closeEditor(); return true; });
  useBackLayer(pathname, review ? 21 : 0, () => { cancelReview(); return true; });
  useLocalOnboardingActionHandler("pkm.close_sharing_price_review", () => {
    if (busy) return { status: "blocked", summary: "Wait for the current price operation to finish." };
    if (review) { cancelReview(); return { status: "succeeded", summary: "Price confirmation closed; nothing changed." }; }
    closeEditor(); return { status: "succeeded", summary: "Sharing price review closed." };
  }, { enabled: open && pathname === "/one/pkm" });
  usePublishVoiceSurfaceMetadata(open && pathname === "/one/pkm" ? {
    title: review ? "Confirm sharing price" : "Review sharing price",
    interactionLayer: {
      schemaVersion: "voice_interaction_layer.v1", id: "sharing_price_review", kind: "sharing_price_review",
      modality: "modal", lifecycle: "open", dismissible: !busy,
      dismissActionId: !busy && pathname === "/one/pkm" ? "pkm.close_sharing_price_review" : null,
      visibleActionIds: !busy && pathname === "/one/pkm" ? ["pkm.close_sharing_price_review"] : [],
      visibleControlIds: ["pkm-close-sharing-price-review"], options: [],
      blocksUnderlyingActions: true, agentContinuity: busy ? "suppressed" : "interactive",
    },
  } : null, { role: "interaction_layer", routeKey: pathname });
  useEffect(() => {
    if ((!open && !showSavedPrice) || !user) return;
    let active = true;
    const sessionCurrent = capture();
    const current = () => active && sessionCurrent();
    const hasWarm = typeof ScopeCommerceService.peekOwnerTariff === "function" &&
      Boolean(ownerId && ScopeCommerceService.peekOwnerTariff(ownerId, scopeHandle, machineScope));
    if (!hasWarm) {
      setBusy(true); setReadiness(undefined); setReady(false);
    }
    setMessage(null);
    void user.getIdToken().then(async token => {
      if (!current()) return;
      // When the batched SWR catalog is available (live runtime) and the dialog is closed
      // (`showSavedPrice` inline badge mode), hydrate all sibling scope rows in 1 single flight!
      // When `open === true` (editing) or in unit tests mocking `tariff`/`readiness` directly,
      // run the exact per-scope verification read.
      if (!open && ownerId && typeof ScopeCommerceService.tariffCatalog === "function") {
        try {
          const snap = await ScopeCommerceService.tariffCatalog(token, ownerId);
          if (!current()) return;
          const key = `${scopeHandle}::${machineScope}`;
          // The owner tariff catalog is authoritative for all authored scopes:
          // absence from tariffsByKey means free ($0.00 / 168h default), not a cache miss.
          const found = snap.tariffsByKey[key] ?? null;
          setSavedTariff({ price: found?.price_cents ?? 0, hours: (found?.base_duration_seconds ?? 604800) / 3600 });
          setPrice(((found?.price_cents ?? 0) / 100).toFixed(2));
          setHours(String((found?.base_duration_seconds ?? 604800) / 3600));
          setReadiness(snap.readiness);
          setReady(snap.readiness.capabilities.set_free_tariff || snap.readiness.capabilities.set_paid_tariff);
          return;
        } catch {
          // Fall back to direct per-scope tariff + readiness verification when catalog read is unavailable or mocked out.
        }
      }
      const [tariff, availability] = await Promise.allSettled([ScopeCommerceService.tariff(token, scopeHandle, machineScope), ScopeCommerceService.readiness(token)]);
      if (!current()) return;
      if (tariff.status !== "fulfilled") throw new Error("Sharing price could not be loaded. Refresh before saving.");
      setSavedTariff({ price: tariff.value?.price_cents ?? 0, hours: (tariff.value?.base_duration_seconds ?? 604800) / 3600 });
      const proposal = reviewRequest && appliedRequest.current !== reviewRequest.id ? reviewRequest : undefined;
      if (proposal) appliedRequest.current = proposal.id;
      setPrice(((proposal?.proposedPriceCents ?? tariff.value?.price_cents ?? 0) / 100).toFixed(2));
      setHours(String(proposal?.proposedBaseHours ?? (tariff.value?.base_duration_seconds ?? 604800) / 3600));
      if (availability.status !== "fulfilled") throw new Error("Saved terms are shown. Sharing availability could not be checked; refresh before changing them.");
      setReadiness(availability.value);
      setReady(availability.value.capabilities.set_free_tariff || availability.value.capabilities.set_paid_tariff);
    }).catch(error => { if (current()) setMessage(error instanceof Error ? error.message : "Sharing price could not be loaded. Refresh before saving."); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; setReview(null); };
  }, [open, showSavedPrice, user, ownerId, scopeHandle, machineScope, capture, reviewRequest]);
  return <div data-one-type-scale="16-14-12" className={memoryPresentation ? "min-w-0 space-y-2" : "consent-presentation-surface min-w-0 space-y-2"}>
    <Button data-consent-role="compact-action" data-voice-control-id="pkm-review-sharing-price" data-consent-quiet-action={memoryPresentation ? undefined : "true"} data-pkm-action={memoryPresentation ? "utility" : undefined} variant="ghost" size="sm" className="h-auto min-h-11 max-w-full whitespace-normal text-right" onClick={() => setOpen(value => !value)} aria-label={`Set sharing price for ${label}`}>{showSavedPrice ? savedTariff ? savedTariff.price === 0 ? "Free · Set price" : `${formatCommerceMoney(savedTariff.price)} / ${formatStandardDurationHours(savedTariff.hours)}` : "Check sharing price" : "Sharing price"}</Button>
    <Dialog modal open={open} onOpenChange={value => { if (value) setOpen(true); else closeEditor(); }}><DialogContent data-one-type-scale="16-14-12" className={memoryPresentation ? undefined : "consent-presentation-surface"} data-pkm-overlay={memoryPresentation ? "true" : undefined}><DialogHeader><DialogTitle>Price for {label}</DialogTitle><DialogDescription>Set the price and base term for this exact sharing section. Nothing changes until you confirm.</DialogDescription></DialogHeader><div className="space-y-3">
      <label data-consent-role="form-label" data-pkm-form-label={memoryPresentation ? "true" : undefined} className="block space-y-2 text-sm">USD base price<Input data-consent-input="true" inputMode="decimal" value={price} disabled={busy} onChange={event => setPrice(event.target.value)} /></label>
      <label data-consent-role="form-label" data-pkm-form-label={memoryPresentation ? "true" : undefined} className="block space-y-2 text-sm">Base access term
        <Select value={hours} onValueChange={setHours} disabled={busy}><SelectTrigger data-consent-input="true"><SelectValue /></SelectTrigger><SelectContent data-one-type-scale="16-14-12" className={memoryPresentation ? undefined : "consent-presentation-surface"} data-pkm-overlay={memoryPresentation ? "true" : undefined}>{REQUEST_DURATION_OPTIONS.map(option => <SelectItem key={option.hours} value={String(option.hours)}>{option.label}</SelectItem>)}</SelectContent></Select>
      </label>
      <p data-consent-role="helper" data-pkm-helper={memoryPresentation ? "true" : undefined} className="text-xs text-muted-foreground">100 coins = $1. Free still requires approval. Paid terms are prorated, from $0.01 up to $1,000. Processing costs reduce earnings.</p>
      <p data-consent-role="helper" data-pkm-helper={memoryPresentation ? "true" : undefined} className="text-xs text-muted-foreground">{commerceReadinessCopy(readiness)}</p>
      {!readiness?.capabilities.set_paid_tariff ? <ProfilePaymentsLink data-pkm-utility={memoryPresentation ? "true" : undefined} className="inline-flex min-h-11 items-center text-sm underline" onClick={event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if (busy || review || onPaymentsNavigate?.() === false) { event.preventDefault(); return; }
        closeEditor();
      }}>{readiness?.capabilities.start_onboarding ? "Set up payouts with Stripe in Payments and earnings" : "Check payment availability in Payments and earnings"}</ProfilePaymentsLink> : null}
      {message ? <p data-consent-role="status" data-one-type-role="caption" role="status" className="text-one-caption">{message}</p> : null}
      <Button data-consent-role="compact-action" data-pkm-action={memoryPresentation ? "compact" : undefined} variant={memoryPresentation ? "ghost" : undefined} size={memoryPresentation ? "compact" : undefined} disabled={busy || !ready} onClick={() => {
        try {
          const amount = parseCommerceDollarInput(price, 0);
          if (amount > 0 && !readiness?.capabilities.set_paid_tariff) throw new Error(commerceReadinessCopy(readiness));
          if (amount === 0 && !readiness?.capabilities.set_free_tariff) throw new Error("Free price controls are unavailable. Refresh before changing saved terms.");
          if (!REQUEST_DURATION_OPTIONS.some(option => option.hours === Number(hours))) throw new Error("Choose a base access term.");
          setReview({ amount, hours: Number(hours), key: crypto.randomUUID() });
        } catch (error) { setMessage(error instanceof Error ? error.message : "Check the price and term."); }
      }}>{memoryPresentation ? <span>Review sharing price</span> : "Review sharing price"}</Button>
      <Button data-consent-role="compact-action" data-pkm-action={memoryPresentation ? "utility" : undefined} data-voice-control-id="pkm-close-sharing-price-review" data-consent-quiet-action={memoryPresentation ? undefined : "true"} variant="ghost" disabled={busy} onClick={closeEditor}>Close price review</Button>
    </div></DialogContent></Dialog>
    <AlertDialog open={Boolean(review)} onOpenChange={value => { if (!value) cancelReview(); }}><AlertDialogContent data-one-type-scale="16-14-12" className={memoryPresentation ? undefined : "consent-presentation-surface"} data-pkm-overlay={memoryPresentation ? "true" : undefined}><AlertDialogHeader>
      <AlertDialogTitle>{review?.amount === 0 ? "Confirm free sharing terms" : "Confirm sharing price"}</AlertDialogTitle>
      <AlertDialogDescription>{label}: {formatCommerceMoney(review?.amount ?? 0)} for {formatStandardDurationHours(review?.hours ?? 0)}. Each requester still needs your approval. {review?.amount === 0 ? "Free sharing does not require payment setup. Existing paid agreements keep their accepted terms." : "Earlier revocation refunds unused paid time; you bear unrecovered processing fees."}</AlertDialogDescription>
    </AlertDialogHeader><AlertDialogFooter><AlertDialogCancel data-voice-control-id="pkm-close-sharing-price-review" disabled={busy}>Cancel</AlertDialogCancel><AlertDialogAction disabled={busy} onClick={event => {
      event.preventDefault();
      if (!review || !user) return;
      const current = capture(); const currentView = capture(false); setBusy(true);
      void user.getIdToken().then(token => {
        if (!current()) throw new Error("Your account changed. Review again.");
        return ScopeCommerceService.saveTariff(token, { scope_handle: scopeHandle, machine_scope: machineScope, price_cents: review.amount, base_duration_seconds: review.hours * 3600 }, review.key);
      }).then(() => {
        if (current()) {
          if (ownerId && typeof ScopeCommerceService.writeThroughOwnerTariff === "function") {
            ScopeCommerceService.writeThroughOwnerTariff(ownerId, {
              scope_handle: scopeHandle,
              machine_scope: machineScope,
              price_cents: review.amount,
              base_duration_seconds: review.hours * 3600,
            });
          }
          if (ownerId) {
            CacheSyncService.onConsentMutated(ownerId);
          }
          dispatchConsentStateChanged({ source: "scope_tariff_saved" });
          setSavedTariff({ price: review.amount, hours: review.hours });
          setReview(null);
          setMessage("Sharing terms saved.");
        }
      })
        .catch(error => { if (current()) setMessage(error instanceof Error ? error.message : "Terms could not be saved."); })
        .finally(() => { if (currentView()) setBusy(false); });
    }}>{review?.amount === 0 ? "Confirm free" : "Save price"}</AlertDialogAction></AlertDialogFooter></AlertDialogContent></AlertDialog>
  </div>;
}
