"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { BodyText, HelperText, SectionTitle } from "@/components/app-ui/typography";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/use-auth";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import {
  InformationExchangeError,
  InformationExchangeService,
  extractFragmentKeyFromHash,
  openFragmentSecretSharePayload,
} from "@/lib/services/information-exchange-service";
import { useVault } from "@/lib/vault/vault-context";

const AUTO_HIDE_MS = 45_000;

type ParsedLoginFields = Array<{ key: string; label: string; value: string }>;

function parseSharedLoginFields(raw: string): ParsedLoginFields | null {
  if (!raw.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (typeof parsed.username !== "string" && typeof parsed.password !== "string") {
      return null;
    }
    const rows: ParsedLoginFields = [];
    if (typeof parsed.label === "string" && parsed.label.trim()) {
      rows.push({ key: "label", label: "Site", value: parsed.label.trim() });
    }
    if (Array.isArray(parsed.boundOrigins) && parsed.boundOrigins.length > 0) {
      const origins = parsed.boundOrigins
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .join(", ");
      if (origins) rows.push({ key: "origins", label: "Origins", value: origins });
    }
    if (typeof parsed.username === "string" && parsed.username) {
      rows.push({ key: "username", label: "Username", value: parsed.username });
    }
    if (typeof parsed.password === "string" && parsed.password) {
      rows.push({ key: "password", label: "Password", value: parsed.password });
    }
    if (typeof parsed.totpSecret === "string" && parsed.totpSecret.trim()) {
      rows.push({ key: "totp", label: "Authenticator key", value: parsed.totpSecret.trim() });
    }
    if (typeof parsed.notes === "string" && parsed.notes.trim()) {
      rows.push({ key: "notes", label: "Notes", value: parsed.notes.trim() });
    }
    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}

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
      return "This shared secret is restricted to a different hussh account.";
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
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(45);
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
    setSecondsLeft(Math.ceil(AUTO_HIDE_MS / 1000));
    const timer = window.setTimeout(() => {
      setPlaintext(null);
      setCopiedKey(null);
    }, AUTO_HIDE_MS);
    const interval = window.setInterval(() => {
      setSecondsLeft((prev) => Math.max(0, prev - 1));
    }, 1000);
    const onHide = () => {
      if (document.visibilityState === "hidden") {
        setPlaintext(null);
        setCopiedKey(null);
      }
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.clearTimeout(timer);
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [plaintext]);

  const parsedFields = useMemo(
    () => (plaintext ? parseSharedLoginFields(plaintext) : null),
    [plaintext],
  );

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

  const handleCopyValue = async (value: string, key: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      morphyToast.info("Copied to clipboard.");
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
      aria-label="Shared secret"
      data-testid="secret-share-open-panel"
      className="space-y-4 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4 sm:p-5"
    >
      <div className="space-y-1">
        <SectionTitle>{label}</SectionTitle>
        <HelperText>
          End-to-end encrypted on your device. hussh cannot read this value, and access is logged for the owner.
        </HelperText>
      </div>

      {hasKey === false ? (
        <BodyText role="alert">
          This private link is missing its decryption key fragment. Ask the owner to copy and share the full link again.
        </BodyText>
      ) : plaintext ? (
        <div className="space-y-3" data-testid="secret-share-decrypted">
          {parsedFields ? (
            <dl className="divide-y divide-[color:var(--app-separator)] overflow-hidden rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-data)]">
              {parsedFields.map((field) => (
                <div
                  key={field.key}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <dt className="text-xs text-muted-foreground">{field.label}</dt>
                    <dd className="break-all font-mono text-sm leading-5 text-foreground">
                      {field.value}
                    </dd>
                  </div>
                  <Button
                    type="button"
                    size="compact"
                    variant="ghost"
                    onClick={() => void handleCopyValue(field.value, field.key)}
                  >
                    {copiedKey === field.key ? "Copied" : "Copy"}
                  </Button>
                </div>
              ))}
            </dl>
          ) : (
            <p className="break-all rounded-lg bg-[color:var(--app-card-surface-data)] px-3 py-2 font-mono text-sm leading-5 text-foreground">
              {plaintext}
            </p>
          )}
          <HelperText>
            Auto-hides in {secondsLeft}s or when you leave this tab.
            {remainingViews !== null ? ` Remaining views: ${remainingViews}.` : ""}
          </HelperText>
          <div className="flex flex-wrap gap-2">
            {!parsedFields ? (
              <Button
                type="button"
                size="compact"
                onClick={() => void handleCopyValue(plaintext, "all")}
              >
                {copiedKey === "all" ? "Copied" : "Copy secret"}
              </Button>
            ) : null}
            <Button
              type="button"
              size="compact"
              variant="secondary"
              onClick={() => {
                setPlaintext(null);
                setCopiedKey(null);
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
            size="compact"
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
