"use client";

import { useCallback, useEffect, useState } from "react";

import { BodyText, HelperText } from "@/components/app-ui/typography";
import { InformationExchangeCard } from "@/components/consent/information-exchange-card";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@hushh/morphy/ui/button";
import {
  InformationExchangeError,
  InformationExchangeService,
  type ExchangeEnvelopeRecord,
} from "@/lib/services/information-exchange-service";
import { useVault } from "@/lib/vault/vault-context";

function exchangeErrorCopy(error: unknown): string {
  if (!(error instanceof InformationExchangeError)) {
    return "This shared information package could not be loaded right now.";
  }
  switch (error.code) {
    case "envelope_not_found":
      return "This information exchange envelope was not found.";
    case "envelope_access_refused":
      return "Only the owner or named recipient can inspect this exchange.";
    case "payment_settlement_required":
      return "This sealed package unlocks automatically as soon as payment settles.";
    case "envelope_revoked":
    case "envelope_cancelled":
    case "envelope_expired":
    case "envelope_wiped":
      return "Access to this sealed package has ended.";
    default:
      return "This information exchange envelope is currently unavailable.";
  }
}

export function ExchangeEnvelopeOpenPanel({
  envelopeId,
  onChanged,
}: {
  envelopeId: string;
  onChanged?: () => void;
}) {
  const { user } = useAuth();
  const { getVaultOwnerToken } = useVault();
  const [envelope, setEnvelope] = useState<ExchangeEnvelopeRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadCount, setReloadCount] = useState(0);

  const resolveAuthToken = useCallback(async (): Promise<string> => {
    const ownerToken = getVaultOwnerToken();
    if (ownerToken) return ownerToken;
    const idToken = await user?.getIdToken();
    if (!idToken) throw new InformationExchangeError("auth_required", 401);
    return idToken;
  }, [getVaultOwnerToken, user]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void resolveAuthToken()
      .then((token) => InformationExchangeService.getEnvelopeStatus(envelopeId, token))
      .then((record) => {
        if (!cancelled) setEnvelope(record);
      })
      .catch((err) => {
        if (!cancelled) setError(exchangeErrorCopy(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [envelopeId, reloadCount, resolveAuthToken]);

  if (loading) {
    return <HelperText role="status">Checking sealed information exchange…</HelperText>;
  }

  if (error || !envelope) {
    return (
      <div className="space-y-3" data-testid="exchange-envelope-error">
        <BodyText role="alert">{error ?? "Unable to load this information exchange."}</BodyText>
        <Button type="button" size="compact" variant="none" onClick={() => setReloadCount((c) => c + 1)}>
          Try again
        </Button>
      </div>
    );
  }

  const handleCancelOrRevoke = async () => {
    const ownerToken = getVaultOwnerToken();
    if (!ownerToken) {
      throw new Error("Unlock your vault to cancel or revoke this exchange.");
    }
    const updated = await InformationExchangeService.cancelOrRevokeEnvelope(
      envelope.envelope_id,
      ownerToken,
    );
    setEnvelope(updated);
    onChanged?.();
  };

  return (
    <div className="space-y-3" data-testid="exchange-envelope-open-panel">
      <InformationExchangeCard
        requestId={envelope.request_id}
        recipientName={envelope.recipient_user_id}
        exchangeKind={envelope.exchange_kind}
        title={envelope.summary_hint || "Sealed Information Exchange"}
        summary={
          envelope.status === "escrowed"
            ? "Sealed on your device and held in escrow until payment clears."
            : envelope.status === "released"
              ? "Sealed snapshot released inside Hussh without modifying external Drive permissions."
              : `Envelope status: ${envelope.status}.`
        }
        coverage={envelope.coverage ?? "matched"}
        initialAmountCents={envelope.amount_cents}
        allowPriceEdit={false}
        defaultViewOnly={envelope.view_only}
        status={envelope.status}
        onAllow={async () => undefined}
        onCancelOrRevoke={handleCancelOrRevoke}
      />
    </div>
  );
}
