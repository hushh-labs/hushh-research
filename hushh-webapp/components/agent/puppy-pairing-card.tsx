"use client";

import { useEffect, type ReactNode } from "react";
import { Check, Copy, Loader2 } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useCopyConfirmation } from "@/components/agent/chat-markdown-link";
import { PUPPY_MODEL_COMMAND } from "@/lib/agent/puppy-turn-copy";
import { markPuppySetupStarted } from "@/lib/agent/puppy-setup-timing";
import { PUPPY_ONE_INSTALL_URL, puppyConnectCommand } from "@/lib/services/puppy-one-service";
import { watchPuppyPairing } from "@/lib/services/puppy-link-store";
import { cn } from "@/lib/utils";

type PairingMode = "unlinked" | "revoked";

function CopyCommand({ command }: { command: string }) {
  const { copied, copy: handleCopyCommand } = useCopyConfirmation(command);
  return (
    <button
      type="button"
      onClick={() => void handleCopyCommand()}
      aria-label={copied ? `Copied ${command}` : `Copy ${command}`}
      title={copied ? "Copied" : "Copy command"}
      className="my-1 flex min-h-9 max-w-full items-center gap-1.5 rounded-lg border border-border/70 bg-foreground/[0.04] px-2 py-0.5 font-mono text-[0.82em] font-medium text-foreground transition-colors hover:bg-foreground/[0.08]"
    >
      <span className="min-w-0 break-words text-left">{command}</span>
      {copied ? (
        <Check className="size-3.5 shrink-0 text-[color:var(--app-success)]" aria-hidden />
      ) : (
        <Copy className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      )}
    </button>
  );
}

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
  active = false,
  trackSetupTiming = false,
  timingScopeKey = "default",
  className,
}: {
  mode: PairingMode;
  checking?: boolean;
  checkNote?: string;
  onCheckConnection: () => void;
  trustedDevicesLink?: ReactNode;
  /** Chat observes the link while visible. Settings refreshes its own device list. */
  active?: boolean;
  trackSetupTiming?: boolean;
  timingScopeKey?: string;
  className?: string;
}) {
  useEffect(() => {
    if (trackSetupTiming) {
      markPuppySetupStarted(timingScopeKey);
    }
  }, [mode, timingScopeKey, trackSetupTiming]);

  useEffect(() => (active ? watchPuppyPairing() : undefined), [active]);

  return (
    <div className={cn("space-y-4", className)} data-testid="puppy-pairing-card">
      {mode === "revoked" && <p>This computer was unlinked. Follow these steps to reconnect it.</p>}
      <ol className="list-decimal space-y-3 pl-5 text-left leading-relaxed marker:font-medium marker:text-foreground">
        <li>
          <strong className="block font-medium text-foreground">Choose a local model on your computer</strong>
          {mode === "unlinked" && (
            <>
              <a
                href={PUPPY_ONE_INSTALL_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="underline underline-offset-2 hover:text-foreground"
              >
                Get Puppy One on GitHub
              </a>{" "}
              and install it.{" "}
            </>
          )}
          Start your local model server. In Terminal, run
          <CopyCommand command={PUPPY_MODEL_COMMAND} />
        </li>
        <li>
          <strong className="block font-medium text-foreground">Link this account</strong>
          In Hermes on your computer, run
          <CopyCommand command={puppyConnectCommand()} />
          Approve the link in your browser and keep the Puppy relay running on your computer.
        </li>
        <li>
          <strong className="block font-medium text-foreground">Enable Puppy in Trusted devices</strong>
          {trustedDevicesLink ? "Open Trusted devices." : "Check the connection to refresh this list."}{" "}
          Turn on <strong className="font-medium text-foreground">Enable Puppy</strong> for your computer,
          then tap <strong className="font-medium text-foreground">Test model</strong>. Linking alone does
          not give One access to your model.
        </li>
      </ol>
      <ConnectionRetryControls
        checkingConnection={checking}
        checkNote={checkNote}
        onCheckConnection={onCheckConnection}
        trustedDevices={trustedDevicesLink}
      />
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
          {checkingConnection ? <span role="status">Checking</span> : "Check connection"}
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
