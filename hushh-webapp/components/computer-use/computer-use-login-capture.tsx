// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useState } from "react";
import { Lock } from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner,
} from "@/lib/auth/session-owner";
import type { ComputerUseSnapshot } from "@/lib/computer-use/contracts";
import type { ComputerUseTaskController } from "@/lib/computer-use/task-controller";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { SecretsVaultService } from "@/lib/pkm/secrets-vault-service";
import { snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { useVault } from "@/lib/vault/vault-context";

function safeCaptureLabel(origin: string, password: string): string {
  const hostname = new URL(origin).hostname;
  if (!hostname || hostname.includes(password)) {
    return "Saved website login";
  }
  return hostname.slice(0, 128);
}

export function ComputerUseLoginCapture({
  controller,
  snapshot,
  pending,
}: {
  controller: ComputerUseTaskController;
  snapshot: ComputerUseSnapshot;
  pending: boolean;
}) {
  const { vaultKey, getVaultKey, getVaultOwnerToken } = useVault();
  const [saving, setSaving] = useState(false);
  const offer = snapshot.loginCapture;
  if (!offer) return null;

  let hostname = offer.origin;
  try {
    hostname = new URL(offer.origin).hostname || offer.origin;
  } catch {
    hostname = offer.origin;
  }

  const busy = pending || saving;

  const handleSave = async () => {
    const owner = snapshotValidatedAuthSessionOwner();
    const epoch = snapshotVaultSessionEpoch();
    const token = getVaultOwnerToken();
    if (
      owner?.userId !== controller.binding.ownerId ||
      !isValidatedAuthSessionOwnerCurrent(owner) ||
      !vaultKey ||
      getVaultKey() !== vaultKey ||
      !token
    ) {
      morphyToast.info("Unlock your vault first to save this login to Secrets.");
      return;
    }
    setSaving(true);
    try {
      const claimed = await controller.claimCapturedLogin();
      const beforeEffect = async () => {
        if (
          !isValidatedAuthSessionOwnerCurrent(owner) ||
          snapshotVaultSessionEpoch() !== epoch ||
          getVaultKey() !== vaultKey ||
          !getVaultOwnerToken()
        ) {
          throw new Error("CREDENTIAL_OWNER_RETIRED");
        }
      };
      await SecretsVaultService.importCsvWebsiteLogins(
        {
          userId: controller.binding.ownerId,
          vaultKey,
          vaultOwnerToken: token,
          beforeEffect,
        },
        [
          {
            label: safeCaptureLabel(claimed.origin, claimed.password),
            boundOrigins: [claimed.origin],
            username: claimed.username,
            password: claimed.password,
            staySignedInEnabled: true,
          },
        ],
      );
      morphyToast.info(`Saved login for ${hostname} to Secrets.`);
    } catch {
      morphyToast.error("Couldn't save that login to Secrets. Try signing in again or add it in Secrets.");
    } finally {
      setSaving(false);
    }
  };

  const handleDismiss = () => {
    void controller.dismissCapturedLogin().catch(() => undefined);
  };

  return (
    <div
      data-testid="browser-login-capture-card"
      className="space-y-3 rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-standard,var(--card))] p-3.5 text-sm"
      role="region"
      aria-label="Save website login to Secrets"
    >
      <div className="flex min-w-0 items-start gap-2">
        <Lock className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0">
          <p className="font-medium text-foreground">
            {`Save login for ${hostname} (${offer.usernameHint})?`}
          </p>
          <p className="text-xs text-muted-foreground">
            Encrypted locally in Secrets under your vault key. One never sees the password.
          </p>
        </div>
      </div>
      <div className="grid w-full grid-cols-2 items-center gap-2">
        <Button
          type="button"
          variant="subdued"
          size="standard"
          data-testid="browser-dismiss-captured-login"
          className="h-auto min-h-9 w-full justify-center px-3 py-1.5"
          disabled={busy}
          onClick={handleDismiss}
        >
          Not now
        </Button>
        <Button
          type="button"
          variant="default"
          size="standard"
          data-testid="browser-save-captured-login"
          className="h-auto min-h-9 w-full justify-center px-3 py-1.5"
          disabled={busy}
          onClick={() => void handleSave()}
        >
          {saving ? "Saving…" : "Save login to Secrets"}
        </Button>
      </div>
    </div>
  );
}
