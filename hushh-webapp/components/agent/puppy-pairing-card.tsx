"use client";

import { useEffect, type ReactNode } from "react";
import { Check, Copy, Loader2 } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useCopyConfirmation } from "@/components/agent/chat-markdown-link";
import { markPuppySetupStarted } from "@/lib/agent/puppy-setup-timing";
import { PUPPY_ONE_INSTALL_URL } from "@/lib/services/puppy-one-service";
import { cn } from "@/lib/utils";

export const PUPPY_CONNECT_COMMAND = "/hussh-one connect";

type PairingMode = "unlinked" | "revoked" | "unavailable";

/**
 * Shared pairing card for unlinked or revoked Puppy surfaces.
 * Reused across localhost Puppy chat and Trusted devices so copy and controls stay aligned.
 */
export function PuppyPairingCard({
  mode,
  checking = false,
  checkNote = "",
  onCheckConnection,
  trustedDevicesLink,
  trackSetupTiming = false,
  timingScopeKey = "default",
  className,
}: {
  mode: PairingMode;
  checking?: boolean;
  checkNote?: string;
  onCheckConnection?: () => void;
  trustedDevicesLink?: ReactNode;
  trackSetupTiming?: boolean;
  timingScopeKey?: string;
  className?: string;
}) {
  const { copied, copy: handleCopyCommand } = useCopyConfirmation(PUPPY_CONNECT_COMMAND);

  useEffect(() => {
    if (trackSetupTiming && (mode === "unlinked" || mode === "revoked")) {
      markPuppySetupStarted(timingScopeKey);
    }
  }, [mode, timingScopeKey, trackSetupTiming]);

  if (mode === "unavailable") {
    return (
      <div className={cn("space-y-3", className)}>
        <p>Couldn&apos;t check your Puppy One link right now.</p>
        {onCheckConnection ? (
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={checking}
              onClick={onCheckConnection}
            >
              {checking ? <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden /> : null}
              {checking ? "Checking…" : "Check connection"}
            </Button>
            {trustedDevicesLink}
          </div>
        ) : trustedDevicesLink ? (
          <p>{trustedDevicesLink}</p>
        ) : null}
        {checkNote ? (
          <p role="status" className="text-xs text-muted-foreground">
            {checkNote}
          </p>
        ) : null}
      </div>
    );
  }

  const inlineCommand = (
    <button
      type="button"
      onClick={() => void handleCopyCommand()}
      aria-label={copied ? `Copied ${PUPPY_CONNECT_COMMAND}` : `Copy ${PUPPY_CONNECT_COMMAND}`}
      title={copied ? "Copied" : "Copy command"}
      className="mx-0.5 inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-foreground/[0.04] px-2 py-0.5 align-baseline font-mono text-[0.82em] font-medium text-foreground transition-colors hover:bg-foreground/[0.08] active:scale-[0.98]"
    >
      <span>{PUPPY_CONNECT_COMMAND}</span>
      {copied ? (
        <Check className="size-3.5 text-[color:var(--app-success)]" aria-hidden />
      ) : (
        <Copy className="size-3.5 text-muted-foreground" aria-hidden />
      )}
    </button>
  );

  return (
    <div className={cn("space-y-4", className)} data-testid="puppy-pairing-card">
      {mode === "unlinked" ? (
        <p className="leading-relaxed">
          Puppy One isn&apos;t connected to your account yet. Install it on your Mac, then run{" "}
          {inlineCommand}.
        </p>
      ) : (
        <p className="leading-relaxed">
          Puppy One was unlinked from this account. On that machine, run{" "}
          {inlineCommand}.
        </p>
      )}

      {onCheckConnection ? (
        <div className="flex items-center justify-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={checking}
            onClick={onCheckConnection}
          >
            {checking ? <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden /> : null}
            {checking ? "Checking…" : "Check connection"}
          </Button>
        </div>
      ) : null}

      {checkNote ? (
        <p role="status" className="text-xs text-muted-foreground">
          {checkNote}
        </p>
      ) : null}

      <p className="text-xs text-muted-foreground">
        When pinned to this Mac, answers run locally and never fall back to cloud models.
      </p>

      {(mode === "unlinked" || trustedDevicesLink) ? (
        <p className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-sm">
          {mode === "unlinked" ? (
            <a
              href={PUPPY_ONE_INSTALL_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              Get Puppy One on GitHub
            </a>
          ) : null}
          {trustedDevicesLink}
        </p>
      ) : null}
    </div>
  );
}
