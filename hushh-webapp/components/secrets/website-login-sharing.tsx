"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { SurfaceCard, SurfaceInset } from "@/components/app-ui/surfaces";
import { HelperText, SectionTitle } from "@/components/app-ui/typography";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES, normalizeStaticExportPathname } from "@/lib/navigation/routes";
import { useProfilePanePresentation } from "@/lib/navigation/use-profile-pane-presentation";
import type { WebsiteLoginSummary } from "@/lib/pkm/website-credential";
import {
  approveCredentialShare,
  cancelCredentialShare,
  prepareCredentialShare,
  type CredentialShareReview,
} from "@/lib/services/credential-sharing-service";
import { SecretFragmentLinkShare } from "./secret-fragment-link-share";
import { VaultLoginShareCard } from "./login-cards/vault-login-share-card";
import { DEFAULT_LOGIN_SHARE_MINUTES } from "@/lib/secrets/login-share";
import type { WebsiteLoginsModel } from "./use-website-logins";

type ShareMode = "person" | "link" | "app";

export function WebsiteLoginSharing({
  item,
  model,
  onClose,
  onBusy,
}: {
  item: WebsiteLoginSummary;
  model: WebsiteLoginsModel;
  onClose: () => void;
  onBusy: (busy: boolean) => void;
}) {
  const route = normalizeStaticExportPathname(usePathname() ?? ROUTES.PKM);
  const pane = useProfilePanePresentation();
  const [mode, setMode] = useState<ShareMode>("person");
  // One send per opening of this sheet; the card remembers only its outcome.
  const [personOfferId] = useState(() => `vault-share:${item.id}:${Date.now().toString(36)}`);
  const [appId, setAppId] = useState("");
  const [review, setReview] = useState<CredentialShareReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const live = useRef(true);
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const current = () => live.current && model.current();
  const context = () => ({
    ...model.shareContext(),
    beforeEffect: async () => {
      if (!current()) throw new Error("CREDENTIAL_OWNER_RETIRED");
      await model.shareContext().beforeEffect();
      if (!current()) throw new Error("CREDENTIAL_OWNER_RETIRED");
    },
  });

  const run = async (approve: boolean) => {
    if (busy || uncertain || !current()) return;
    setBusy(true);
    onBusy(true);
    setError(null);
    try {
      if (approve && review) {
        const requestId = await approveCredentialShare(context(), review);
        if (current()) {
          setReceipt(requestId);
          setReview(null);
          morphyToast.success("Access approved for up to 24 hours.");
        }
      } else {
        const next = await prepareCredentialShare(context(), {
          credentialId: item.id,
          appId,
          branch: "items",
          durationHours: 24,
        });
        if (current()) setReview(next);
      }
    } catch {
      if (current()) {
        const msg = approve
          ? "Sharing was not confirmed. Check Access before trying again."
          : "That connected app could not be found. Check its identifier and try again.";
        setError(msg);
        morphyToast.error(msg);
        setUncertain(approve);
      }
    } finally {
      if (current()) {
        setBusy(false);
        onBusy(false);
      }
    }
  };

  const cancel = async () => {
    if (busy || !current()) return;
    if (!review || receipt || uncertain) {
      onClose();
      return;
    }
    setBusy(true);
    onBusy(true);
    try {
      await cancelCredentialShare(context(), review);
      if (current()) onClose();
    } catch {
      if (current()) {
        const msg = "The pending request could not be cancelled. Check Access before trying again.";
        setError(msg);
        morphyToast.error(msg);
      }
    } finally {
      if (current()) {
        setBusy(false);
        onBusy(false);
      }
    }
  };

  useBackLayer(
    route,
    3,
    () => {
      void cancel();
      return true;
    },
    pane?.open ? { profile_pane: "1" } : undefined,
  );

  return (
    <SurfaceCard className="p-4 sm:p-5">
      <section className="space-y-4" aria-label="Share saved website login">
        <div className="space-y-1">
          <SectionTitle>Share {item.label}</SectionTitle>
          <HelperText>
            Send it to one of your connections for a set time, share a private one-time link, or grant time-limited access to a verified app.
          </HelperText>
        </div>

        <SegmentedTabs
          value={review || receipt ? "app" : mode}
          onValueChange={(next) => setMode(next as ShareMode)}
          disabled={busy || Boolean(review) || Boolean(receipt)}
          ariaLabel="Sharing method"
          options={[
            { value: "person", label: "Connection" },
            { value: "link", label: "Share link" },
            { value: "app", label: "Share with app" },
          ]}
        />

        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : null}

        {mode === "person" && !review && !receipt ? (
          <VaultLoginShareCard
            offerId={personOfferId}
            person=""
            website={item.label}
            minutes={DEFAULT_LOGIN_SHARE_MINUTES}
            loginId={item.id}
            live
          />
        ) : mode === "link" && !review && !receipt ? (
          <SecretFragmentLinkShare item={item} model={model} disabled={busy} />
        ) : receipt ? (
          <SurfaceInset className="space-y-1 p-3.5 text-sm" role="status">
            <p className="font-semibold text-foreground">Access approved (up to 24 hours)</p>
            <HelperText>You can stop sharing anytime in Access.</HelperText>
          </SurfaceInset>
        ) : review ? (
          <SurfaceInset className="space-y-3 p-3.5 text-sm">
            <p>
              Recipient: <strong className="font-semibold">{review.recipient.label}</strong>
            </p>
            <HelperText>
              Shares this login snapshot (username, password, verification setup key, and notes where saved) for up to 24 hours. Revoking stops future reads; copies already viewed stay with the recipient.
            </HelperText>
            <Button
              size="compact"
              disabled={busy || uncertain}
              isLoading={busy}
              onClick={() => {
                void run(true);
              }}
              data-voice-control-id="website-login-share-confirm"
            >
              Approve sharing
            </Button>
          </SurfaceInset>
        ) : !uncertain ? (
          <div className="flex flex-col gap-[var(--app-form-section-gap,16px)]">
            <div className="flex flex-col gap-[var(--app-form-field-gap,6px)]">
              <Label htmlFor="website-login-recipient">Connected app identifier</Label>
              <Input
                id="website-login-recipient"
                value={appId}
                maxLength={128}
                placeholder="Enter registered app identifier"
                onChange={(event) => setAppId(event.target.value)}
                disabled={busy}
                autoComplete="off"
              />
            </div>
            <div>
              <Button
                size="compact"
                disabled={busy || !appId.trim()}
                isLoading={busy}
                onClick={() => {
                  void run(false);
                }}
                data-voice-control-id="website-login-share-review"
              >
                Review access
              </Button>
            </div>
          </div>
        ) : null}

        <div className="pt-1">
          <Button
            variant="secondary"
            size="compact"
            disabled={busy}
            onClick={() => {
              void cancel();
            }}
            data-voice-control-id="website-login-share-cancel"
          >
            {receipt ? "Done" : "Close"}
          </Button>
        </div>
      </section>
    </SurfaceCard>
  );
}
