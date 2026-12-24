"use client";

import { useEffect, type ReactNode } from "react";
import { Check, Copy, Loader2 } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useCopyConfirmation } from "@/components/agent/chat-markdown-link";
import { PUPPY_MODEL_COMMAND } from "@/lib/agent/puppy-turn-copy";
import { markPuppySetupStarted } from "@/lib/agent/puppy-setup-timing";
import { PUPPY_ONE_INSTALL_URL, puppyConnectCommand } from "@/lib/services/puppy-one-service";
import { cn } from "@/lib/utils";

type PairingMode = "unlinked" | "revoked";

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
  onCheckConnection: () => void;
  trustedDevicesLink?: ReactNode;
  trackSetupTiming?: boolean;
  timingScopeKey?: string;
  className?: string;
}) {
  const command = puppyConnectCommand();
  const { copied, copy: handleCopyCommand } = useCopyConfirmation(command);

  useEffect(() => {
    if (trackSetupTiming) {
      markPuppySetupStarted(timingScopeKey);
    }
  }, [mode, timingScopeKey, trackSetupTiming]);

  const inlineCommand = (
    <button
      type="button"
      onClick={() => void handleCopyCommand()}
      aria-label={copied ? `Copied ${command}` : `Copy ${command}`}
      title={copied ? "Copied" : "Copy command"}
      className="mx-0.5 inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-foreground/[0.04] px-2 py-0.5 align-baseline font-mono text-[0.82em] font-medium text-foreground transition-colors hover:bg-foreground/[0.08]"
    >
      <span>{command}</span>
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

      <ConnectionRetryControls
        checkingConnection={checking}
        checkNote={checkNote}
        onCheckConnection={onCheckConnection}
      />

      <p className="text-xs text-muted-foreground">
        Puppy answers with a local model on your Mac, never a cloud one. Choose it first by running{" "}
        <code className="font-mono text-[0.95em] text-foreground">{PUPPY_MODEL_COMMAND}</code> on that Mac.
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

export function ConnectionRetryControls({
  checkingConnection,
  checkNote,
  onCheckConnection,
  trustedDevices,
}: {
  checkingConnection: boolean;
  checkNote: string;
  onCheckConnection: () => void;
  trustedDevices?: ReactNode;
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={checkingConnection}
          onClick={onCheckConnection}
        >
          {checkingConnection ? <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden /> : null}
          {checkingConnection ? "Checking…" : "Check connection"}
        </Button>
        {trustedDevices}
      </div>
      {checkNote ? (
        <p role="status" className="text-xs text-muted-foreground">
          {checkNote}
        </p>
      ) : null}
    </>
  );
}
