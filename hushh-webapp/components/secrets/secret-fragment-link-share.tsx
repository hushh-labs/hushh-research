"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { HelperText } from "@/components/app-ui/typography";
import { SecretsVaultService } from "@/lib/pkm/secrets-vault-service";
import type { WebsiteLoginSummary } from "@/lib/pkm/website-credential";
import {
  InformationExchangeService,
  buildSecretShareUrl,
  createFragmentSecretSharePayload,
  type SecretShareRecord,
} from "@/lib/services/information-exchange-service";
import type { WebsiteLoginsModel } from "./use-website-logins";

export function SecretFragmentLinkShare({
  item,
  model,
  disabled,
}: {
  item: WebsiteLoginSummary;
  model: WebsiteLoginsModel;
  disabled: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [shares, setShares] = useState<SecretShareRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleCreateLink = async () => {
    if (busy || disabled || !model.current()) return;
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      const ctx = model.shareContext();
      const login = await SecretsVaultService.readWebsiteLogin(ctx, item.id);
      const plaintext = JSON.stringify({
        label: login.label,
        username: login.username,
        password: login.password,
        boundOrigins: login.boundOrigins,
        ...(login.totpSecret ? { totpSecret: login.totpSecret } : {}),
        ...(login.notes ? { notes: login.notes } : {}),
      });
      const sealed = await createFragmentSecretSharePayload({
        secretId: item.id,
        plaintext,
        labelHint: item.label,
        maxViews: 3,
        expiresInHours: 24,
      });
      const record = await InformationExchangeService.createSecretShare(
        sealed.upload,
        ctx.vaultOwnerToken,
      );
      if (!model.current()) return;
      setShareUrl(buildSecretShareUrl(record.share_id, sealed.fragmentKey));
      setShares((prev) => (prev ? [record, ...prev] : [record]));
    } catch {
      if (model.current()) {
        setError("Could not create a zero-knowledge share link right now. Try again.");
      }
    } finally {
      if (model.current()) setBusy(false);
    }
  };

  const handleLoadActive = async () => {
    if (busy || disabled || !model.current()) return;
    setBusy(true);
    setError(null);
    try {
      const ctx = model.shareContext();
      const listed = await InformationExchangeService.listSecretShares(
        ctx.vaultOwnerToken,
        item.id,
      );
      if (model.current()) setShares(listed.shares);
    } catch {
      if (model.current()) setError("Could not load active links right now.");
    } finally {
      if (model.current()) setBusy(false);
    }
  };

  const handleRevoke = async (shareId: string) => {
    if (busy || !model.current()) return;
    setBusy(true);
    setError(null);
    try {
      const ctx = model.shareContext();
      const updated = await InformationExchangeService.revokeSecretShare(
        shareId,
        ctx.vaultOwnerToken,
      );
      if (!model.current()) return;
      setShares((prev) =>
        prev ? prev.map((s) => (s.share_id === shareId ? updated : s)) : prev,
      );
    } catch {
      if (model.current()) setError("Could not revoke that link. Try again.");
    } finally {
      if (model.current()) setBusy(false);
    }
  };

  const handleCopy = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
    } catch {
      setError("Clipboard copy is unavailable in this browser.");
    }
  };

  return (
    <div
      className="space-y-3 border-t border-border/60 pt-4"
      data-testid="secret-fragment-link-share"
    >
      <div className="space-y-1">
        <h3 className="text-sm font-medium">Zero-knowledge share link</h3>
        <HelperText>
          Encrypts this login on your device with a one-time key kept strictly in the link
          fragment. Hussh never sees plaintext and deleting this login wipes all active links.
        </HelperText>
      </div>

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {shareUrl ? (
        <div className="space-y-2 rounded-lg border border-border/60 p-3">
          <p className="break-all font-mono text-xs text-foreground" data-testid="secret-share-url">
            {shareUrl}
          </p>
          <Button type="button" size="sm" variant="secondary" onClick={() => void handleCopy()}>
            {copied ? "Copied link" : "Copy zero-knowledge link"}
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={disabled || busy}
          onClick={() => void handleCreateLink()}
        >
          {busy ? "Sealing…" : "Create zero-knowledge share link"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={disabled || busy}
          onClick={() => void handleLoadActive()}
        >
          Active links
        </Button>
      </div>

      {shares && shares.length > 0 ? (
        <ul className="space-y-2 text-xs" aria-label="Active secret share links">
          {shares.map((share) => (
            <li
              key={share.share_id}
              className="flex items-center justify-between gap-2 rounded-md border border-border/50 px-2.5 py-2"
            >
              <span className="truncate text-muted-foreground">
                {share.status} · {share.view_count}/{share.max_views} views
              </span>
              {share.status === "active" ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void handleRevoke(share.share_id)}
                >
                  Revoke
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : shares && shares.length === 0 ? (
        <HelperText>No active share links for this login.</HelperText>
      ) : null}
    </div>
  );
}
