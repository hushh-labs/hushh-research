"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { BodyText, HelperText, SectionTitle } from "@/components/app-ui/typography";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/lib/morphy-ux/button";
import {
  InformationExchangeError,
  InformationExchangeService,
  extractFragmentKeyFromHash,
  openFragmentSecretSharePayload,
} from "@/lib/services/information-exchange-service";
import { useVault } from "@/lib/vault/vault-context";

const AUTO_HIDE_MS = 45_000;

function shareErrorMessage(error: unknown): string {
  if (!(error instanceof InformationExchangeError)) {
    return "This secret could not be decrypted. Check that you opened the complete link.";
  }
  switch (error.code) {
    case "secret_share_revoked":
    case "secret_share_wiped":
      return "The owner revoked access to this secret.";
    case "secret_share_expired":
      return "This secret link has expired.";
    case "secret_share_view_limit_reached":
      return "This secret link has reached its maximum view limit.";
    case "secret_share_not_found":
      return "This secret link is no longer available.";
    case "secret_share_auth_required":
      return "Sign in to the One account this secret was shared with.";
    case "secret_share_recipient_refused":
      return "This shared secret is restricted to a different Hussh account.";
    default:
      return "This shared secret is currently unavailable.";
  }
}

export function SecretShareOpenPanel({ shareId }: { shareId: string }) {
  const { user } = useAuth();
  const { getVaultOwnerToken } = useVault();
  const fragmentKeyRef = useRef<string | null>(null);
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [label, setLabel] = useState<string>("Shared secret");
  const [plaintext, setPlaintext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [remainingViews, setRemainingViews] = useState<number | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const key = extractFragmentKeyFromHash(window.location.hash);
    fragmentKeyRef.current = key;
    setHasKey(Boolean(key));
    if (key && window.location.hash) {
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}${window.location.search}`,
      );
    }
  }, [shareId]);

  useEffect(() => {
    if (!plaintext) return;
    const timer = window.setTimeout(() => {
      setPlaintext(null);
      setCopied(false);
    }, AUTO_HIDE_MS);
    const onHide = () => {
      if (document.visibilityState === "hidden") {
        setPlaintext(null);
        setCopied(false);
      }
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [plaintext]);

  const resolveAuthToken = useCallback(async (): Promise<string | null> => {
    const ownerToken = getVaultOwnerToken();
    if (ownerToken) return ownerToken;
    const idToken = await user?.getIdToken().catch(() => null);
    return idToken || null;
  }, [getVaultOwnerToken, user]);

  const handleReveal = async () => {
    const fragmentKey = fragmentKeyRef.current;
    if (!fragmentKey || busy) return;
    setBusy(true);
    setError(null);
    try {
      const token = await resolveAuthToken();
      const record = await InformationExchangeService.accessSecretShare(
        shareId,
        "revealed",
        token,
      );
      if (!record.ciphertext_b64 || !record.iv_b64 || !record.aad_b64 || !record.ciphertext_sha256) {
        throw new InformationExchangeError("secret_share_revoked", 410);
      }
      const decrypted = await openFragmentSecretSharePayload({
        ciphertext_b64: record.ciphertext_b64,
        iv_b64: record.iv_b64,
        aad_b64: record.aad_b64,
        ciphertext_sha256: record.ciphertext_sha256,
        fragmentKey,
      });
      setLabel(record.label_hint || "Shared secret");
      setPlaintext(decrypted);
      setRemainingViews(Math.max(0, record.max_views - record.view_count));
    } catch (err) {
      setError(shareErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    if (!plaintext) return;
    try {
      await navigator.clipboard.writeText(plaintext);
      setCopied(true);
      const token = await resolveAuthToken();
      await InformationExchangeService.accessSecretShare(shareId, "copied", token).catch(
        () => undefined,
      );
    } catch {
      setError("Clipboard access is unavailable in this browser.");
    }
  };

  return (
    <section
      aria-label="Zero-knowledge shared secret"
      data-testid="secret-share-open-panel"
      className="space-y-4 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4"
    >
      <div className="space-y-1">
        <SectionTitle>{label}</SectionTitle>
        <HelperText>
          End-to-end encrypted with a fragment key that never leaves your device. Access is recorded
          in the owner&apos;s tamper-evident audit ledger.
        </HelperText>
      </div>

      {hasKey === false ? (
        <BodyText role="alert">
          This secret link is missing its decryption key fragment. Ask the owner to copy and send
          the full link again.
        </BodyText>
      ) : plaintext ? (
        <div className="space-y-3" data-testid="secret-share-decrypted">
          <p className="break-all rounded-lg bg-[color:var(--app-card-surface-data)] px-3 py-2 font-mono text-sm leading-5 text-foreground">
            {plaintext}
          </p>
          <HelperText>
            Auto-hides after 45 seconds or when you leave this tab.
            {remainingViews !== null ? ` Remaining views: ${remainingViews}.` : ""}
          </HelperText>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="compact" onClick={() => void handleCopy()}>
              {copied ? "Copied" : "Copy secret"}
            </Button>
            <Button
              type="button"
              size="compact"
              variant="none"
              onClick={() => {
                setPlaintext(null);
                setCopied(false);
              }}
            >
              Hide
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {error ? <BodyText role="alert">{error}</BodyText> : null}
          <Button
            type="button"
            disabled={busy || hasKey !== true}
            onClick={() => void handleReveal()}
          >
            {busy ? "Decrypting…" : "Reveal shared secret"}
          </Button>
        </div>
      )}
    </section>
  );
}
