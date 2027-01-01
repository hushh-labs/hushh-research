"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Loader2, ShieldCheck } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/firebase";
import { useVault } from "@/lib/vault/vault-context";
import { ApiService } from "@/lib/services/api-service";
import { RELAY_SETTING_LABEL } from "@/lib/desktop/relay";
import { markPuppySetupStarted } from "@/lib/agent/puppy-setup-timing";
import {
  watchPuppyPairing,
  type PuppyLinkDevice,
} from "@/lib/services/puppy-link-store";
import { cn } from "@/lib/utils";

type PairingMode = "unlinked" | "revoked";

/**
 * Returns true when a linked device reports Hermes-only heartbeat fields
 * instead of the One desktop app relay.
 */
export function isHermesPairedDevice(
  device:
    | { heartbeat?: Record<string, unknown> | PuppyLinkDevice["heartbeat"] | null }
    | null
    | undefined,
): boolean {
  const hb = device?.heartbeat as Record<string, unknown> | null | undefined;
  if (!hb) return false;
  if (
    typeof hb.agent_version === "string" &&
    hb.agent_version.startsWith("one-desktop")
  ) {
    return false;
  }
  return Boolean(
    hb.agent_version ||
      hb.next_cron_at !== undefined ||
      Array.isArray(hb.scheduled) ||
      Array.isArray(hb.conversations),
  );
}

/**
 * Guided switch for Macs paired through Hermes.
 *
 * Turns off only the model relay grant (`setPuppyAccess(..., false)`).
 * Never unlinks or revokes the trusted device, so the Mac's vault link keeps
 * working for Hermes WhatsApp, Source Library, saving to One's memory, form
 * filling, and scheduled jobs.
 */
export function HermesSwitchCard({
  deviceId,
  deviceName = "your Mac",
  onSwitched,
  className,
}: {
  deviceId: string;
  deviceName?: string;
  onSwitched?: (outcome: { revocationPending: boolean }) => void;
  className?: string;
}) {
  const { userId } = useAuth();
  const { vaultOwnerToken } = useVault();
  const [switching, setSwitching] = useState(false);
  const [outcome, setOutcome] = useState<
    | { kind: "done"; revocationPending: boolean }
    | { kind: "error"; message: string }
    | null
  >(null);
  const ownerRef = useRef(userId);
  const mountedRef = useRef(true);

  useEffect(() => {
    ownerRef.current = userId;
  }, [userId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleSwitch = useCallback(async () => {
    if (!userId || !vaultOwnerToken || switching) return;
    const admittedOwner = userId;
    const isCurrent = () =>
      mountedRef.current && ownerRef.current === admittedOwner;
    setSwitching(true);
    setOutcome(null);
    try {
      const result = await ApiService.setPuppyAccess(
        deviceId,
        false,
        vaultOwnerToken,
        isCurrent,
        admittedOwner,
      );
      if (!isCurrent()) return;
      setOutcome({ kind: "done", revocationPending: result.revocationPending });
      onSwitched?.({ revocationPending: result.revocationPending });
    } catch {
      if (!isCurrent()) return;
      setOutcome({
        kind: "error",
        message: "Could not turn off the Hermes model relay. Try again.",
      });
    } finally {
      if (mountedRef.current) setSwitching(false);
    }
  }, [deviceId, onSwitched, switching, userId, vaultOwnerToken]);

  return (
    <div
      className={cn(
        "space-y-3 rounded-2xl border border-border/70 bg-foreground/[0.02] p-4 text-left text-sm",
        className,
      )}
      data-testid="hermes-switch-card"
    >
      <div className="flex items-start gap-2.5">
        <ShieldCheck
          className="mt-0.5 size-4 shrink-0 text-[color:var(--app-accent)]"
          aria-hidden
        />
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-foreground">
            Switch {deviceName} to the One desktop app
          </p>
          <p className="text-muted-foreground">
            This turns off only the Hermes model relay. Your Mac stays linked to
            your vault, so WhatsApp, Source Library, saving to One&apos;s
            memory, form filling, and scheduled jobs keep working.
          </p>
        </div>
      </div>

      <ol className="list-decimal space-y-1.5 pl-6 text-muted-foreground">
        <li>Turn off the Hermes model relay below.</li>
        <li>
          Open the One desktop app on {deviceName} and turn on{" "}
          <strong className="font-medium text-foreground">
            {RELAY_SETTING_LABEL}
          </strong>
          .
        </li>
      </ol>

      {outcome?.kind === "done" ? (
        <p
          role="status"
          className="text-xs text-foreground"
          data-testid="hermes-switch-done"
        >
          {outcome.revocationPending
            ? "New Hermes model requests are off. Pod access withdrawal finishes when your pod reconnects. Your Mac's vault link is still active."
            : "Hermes model relay is off. Your Mac's vault link is still active for WhatsApp and Source Library."}
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={switching || !vaultOwnerToken || !userId}
            onClick={() => void handleSwitch()}
          >
            {switching ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
            ) : null}
            {switching ? "Turning off relay" : "Switch off Hermes model relay"}
          </Button>
          {!vaultOwnerToken ? (
            <span className="text-xs text-muted-foreground">
              Unlock your vault to change model access.
            </span>
          ) : null}
        </div>
      )}

      {outcome?.kind === "error" ? (
        <p role="status" className="text-xs text-destructive">
          {outcome.message}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Shared pairing card for unlinked or revoked desktop relay surfaces.
 * Reused across Puppy chat and Trusted devices so copy and controls stay aligned.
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
  hermesDevice,
  onHermesSwitched,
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
  hermesDevice?: PuppyLinkDevice | null;
  onHermesSwitched?: (outcome: { revocationPending: boolean }) => void;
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
      {mode === "revoked" && (
        <p>This computer was unlinked. Follow these steps to connect it again.</p>
      )}
      {hermesDevice && isHermesPairedDevice(hermesDevice) ? (
        <HermesSwitchCard
          deviceId={hermesDevice.id}
          deviceName={hermesDevice.name}
          onSwitched={onHermesSwitched}
        />
      ) : null}
      <ol className="list-decimal space-y-3 pl-5 text-left leading-relaxed marker:font-medium marker:text-foreground">
        <li>
          <strong className="block font-medium text-foreground">
            Open the One desktop app
          </strong>
          Sign in with this account on the computer whose local model you want
          to use.
        </li>
        <li>
          <strong className="block font-medium text-foreground">
            Turn on phone and web answers
          </strong>
          Enable{" "}
          <strong className="font-medium text-foreground">
            {RELAY_SETTING_LABEL}
          </strong>{" "}
          in the One desktop app. Approve the device link when prompted.
        </li>
        <li>
          <strong className="block font-medium text-foreground">
            Enable Puppy in Trusted devices
          </strong>
          {trustedDevicesLink
            ? "Open Trusted devices."
            : "Check the connection to refresh this list."}{" "}
          Turn on <strong className="font-medium text-foreground">Enable Puppy</strong>{" "}
          for your computer, then tap{" "}
          <strong className="font-medium text-foreground">Test model</strong>.
          Linking alone does not give One access to your model.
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
          {checkingConnection ? (
            <Loader2 className="mr-1.5 size-3.5 animate-spin" aria-hidden />
          ) : null}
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
