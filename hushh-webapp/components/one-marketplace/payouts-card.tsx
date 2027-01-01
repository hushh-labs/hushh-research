"use client";

import { useEffect, useState } from "react";
import { nativeFeedbackToast as toast } from "@/lib/capacitor/native-feedback";

import { Button } from "@hushh/morphy/ui/morphy";
import { DESKTOP_RETURN_EVENT, leaveForProvider } from "@/lib/desktop/provider-return";
import { ROUTES } from "@/lib/navigation/routes";
import { OneMarketplaceService, type OwnerPayouts } from "@/lib/one-marketplace/service";

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/**
 * Where the owner's packet earnings go. hussh collects from buyers and pays the
 * owner through Stripe once a packet is delivered and payouts are set up.
 */
export function PayoutsCard({ token }: { token?: string }) {
  const [payouts, setPayouts] = useState<OwnerPayouts | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    const load = () => {
      OneMarketplaceService.getPayouts({ vaultOwnerToken: token })
        .then((next) => !cancelled && setPayouts(next))
        .catch(() => !cancelled && setPayouts(null));
    };
    load();
    window.addEventListener(DESKTOP_RETURN_EVENT, load);
    return () => {
      cancelled = true;
      window.removeEventListener(DESKTOP_RETURN_EVENT, load);
    };
  }, [token]);

  if (!token) return null;

  const start = async () => {
    setBusy(true);
    try {
      const { url } = await OneMarketplaceService.startPayoutOnboarding({ vaultOwnerToken: token });
      if (!url.startsWith("https://connect.stripe.com/")) throw new Error("Unexpected onboarding link");
      if (await leaveForProvider(url, `${ROUTES.ONE_MARKETPLACE}?payouts=done`)) setBusy(false);
    } catch {
      toast.error("Couldn't open payout setup. Try again.");
      setBusy(false);
    }
  };

  const ready = payouts?.account?.payoutsEnabled === true;
  const e = payouts?.earningsCents;

  return (
    <section className="rounded-2xl border p-5" aria-labelledby="payouts-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="payouts-heading" className="text-lg font-semibold">
            Payouts
          </h2>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {ready ? "Ready to receive packet earnings after delivery." : "Set up payouts to receive packet earnings."}
          </p>
        </div>
        {ready ? null : (
          <Button type="button" size="sm" disabled={busy} onClick={start}>
            {payouts?.account ? "Finish setup" : "Set up payouts"}
          </Button>
        )}
      </div>
      {e ? (
        <dl className="mt-4 grid grid-cols-3 gap-3 text-sm">
          <div>
            <dt className="text-muted-foreground">Waiting for delivery</dt>
            <dd className="mt-0.5 font-semibold tabular-nums">{usd(e.awaitingDelivery)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Due to you</dt>
            <dd className="mt-0.5 font-semibold tabular-nums">{usd(e.due)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Sent to Stripe</dt>
            <dd className="mt-0.5 font-semibold tabular-nums">{usd(e.paidOut)}</dd>
          </div>
        </dl>
      ) : null}
    </section>
  );
}
