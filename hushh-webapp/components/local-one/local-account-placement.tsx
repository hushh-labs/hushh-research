"use client";

// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { AccountPlacementState } from "@/lib/desktop/use-account-placement";
import { Button } from "@hushh/morphy/ui/morphy";

export function LocalAccountPlacementBanner({
  placement,
  mode,
  onOpenLocal,
  onOpenCloud,
  onSetupCloud,
  onMigrateToCloud,
}: {
  placement?: AccountPlacementState;
  mode: "local" | "cloud";
  onOpenLocal?: () => void;
  onOpenCloud?: () => void;
  onSetupCloud?: () => void;
  onMigrateToCloud?: () => void;
}) {
  const resolved = placement?.status === "resolved" ? placement : null;
  const showSetupCloud = Boolean(resolved?.canSetUpCloud && onSetupCloud);
  const showMigrateToCloud = Boolean(resolved?.canOpenCloud && onMigrateToCloud);
  const showOpenLocal = mode === "cloud" && Boolean(onOpenLocal);
  const showOpenCloud = mode === "local" && Boolean(onOpenCloud);

  if (!resolved && !showOpenLocal && !showOpenCloud) return null;

  return (
    <div
      role="status"
      data-testid="desktop-account-placement-banner"
      data-placement-kind={resolved?.kind ?? "unchecked"}
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/40 px-4 py-2 text-sm text-foreground"
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        {resolved ? (
          <>
            <p className="font-medium leading-5 text-foreground">{resolved.title}</p>
            <p className="text-xs leading-4 text-muted-foreground">
              {resolved.description}
            </p>
          </>
        ) : (
          <p className="font-medium leading-5 text-foreground">
            {mode === "local"
              ? "Viewing chats saved on this computer"
              : "Signed in to cloud One"}
          </p>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {showSetupCloud ? (
          <Button type="button" variant="muted" size="sm" onClick={onSetupCloud}>
            Set up cloud
          </Button>
        ) : null}
        {showMigrateToCloud ? (
          <Button type="button" variant="muted" size="sm" onClick={onMigrateToCloud}>
            Move to cloud
          </Button>
        ) : null}
        {showOpenLocal ? (
          <Button type="button" variant="muted" size="sm" onClick={onOpenLocal}>
            Open local chats
          </Button>
        ) : null}
        {showOpenCloud ? (
          <Button type="button" variant="muted" size="sm" onClick={onOpenCloud}>
            Switch to cloud One
          </Button>
        ) : null}
      </div>
    </div>
  );
}
