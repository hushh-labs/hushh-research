// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  OPEN_AT_LOGIN_LABEL,
  RELAY_SETTING_LABEL,
  type DesktopRelayBridge,
  type RelayConnectionState,
  type RelayIneligibilityReason,
  type RelayStatus,
} from "@/lib/desktop/relay";

const STATE_LABELS: Record<RelayConnectionState, string> = {
  disabled: "Off",
  unpaired: "Not paired",
  connecting: "Connecting",
  connected: "Ready",
  busy: "Answering",
  standby: "Standby",
  offline: "Offline",
  revoked: "Removed",
  error: "Unavailable",
};

const ELIGIBILITY_MESSAGES: Record<RelayIneligibilityReason, string> = {
  no_model: "Download a local model first.",
  model_too_slow: "This model is too slow for phone answers.",
  keyring_unavailable: "System keyring is unavailable.",
  keyring_plaintext_refused: "An encrypted keyring is required.",
  keyring_locked: "Unlock your system keyring to pair.",
};

/** Electron puts the call's and the error's name in front of every message from the app. */
function plainMessage(error: unknown) {
  if (!(error instanceof Error)) return "Could not update phone AI.";
  if (error.message.includes("RelayKeyringError"))
    return "One saves a pairing only in an encrypted keyring, such as GNOME Keyring or KWallet. Set one up or unlock it, then open One again.";
  return error.message.replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, "");
}

/** Compact desktop control for sharing this computer's local model with your phone. */
export function LocalRelayControl({
  relay: injectedRelay,
  onPair,
}: {
  relay?: DesktopRelayBridge;
  onPair?: (bridge: DesktopRelayBridge) => Promise<void> | void;
}) {
  const bridge =
    injectedRelay ?? (typeof window === "undefined" ? undefined : window.__HUSHH_DESKTOP__?.relay);
  const [status, setStatus] = useState<RelayStatus | null>(null);
  const [pending, setPending] = useState(false);
  const [pairNotice, setPairNotice] = useState<string | null>(null);
  const [highlighted, setHighlighted] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const offStatus = bridge.onStatus((next) => {
      if (active) setStatus(next);
    });
    const offPair = bridge.onPairRequested?.(() => {
      if (!active) return;
      setHighlighted(true);
      setPairNotice("Sign in and pair this computer to answer your phone.");
      containerRef.current?.scrollIntoView?.({ block: "nearest" });
    });
    void bridge.getStatus().then((initial) => {
      if (active) setStatus(initial);
    });
    return () => {
      active = false;
      offStatus();
      offPair?.();
    };
  }, [bridge]);

  if (!bridge || !status) return null;

  const run = async (work: () => Promise<RelayStatus | void> | void) => {
    setPending(true);
    setPairNotice(null);
    try {
      const next = await work();
      if (next) setStatus(next);
    } catch (error) {
      setPairNotice(plainMessage(error));
    } finally {
      setPending(false);
    }
  };

  const handleToggle = (enabled: boolean) => {
    if (!status.paired) {
      void handlePair();
      return;
    }
    void run(() => bridge.setEnabled(enabled));
  };

  const handlePair = () => {
    if (onPair) {
      setHighlighted(false);
      void run(() => onPair(bridge));
      return;
    }
    void run(async () => {
      setPairNotice("Approve in your browser. Then open Trusted devices on your phone and choose Enable Puppy.");
      const next = await bridge.pair(process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? "");
      setPairNotice(null);
      setHighlighted(false);
      return next;
    });
  };

  const showOpenAtLoginPrompt =
    status.paired && status.enabled && !status.openAtLogin && !status.openAtLoginOffered;
  const eligibilityMessage = status.eligibility.reason
    ? ELIGIBILITY_MESSAGES[status.eligibility.reason]
    : null;
  const showLastError =
    status.lastError &&
    status.lastError !== eligibilityMessage &&
    status.lastError !== status.eligibility.reason &&
    status.lastError !== status.tray.reason;
  const canReconnect =
    status.paired &&
    status.enabled &&
    typeof bridge.reconnect === "function" &&
    (status.state === "standby" || status.state === "offline" || status.state === "error");

  return (
    <section
      ref={containerRef}
      aria-label="Phone AI"
      data-highlighted={highlighted ? "true" : undefined}
      className="space-y-2 border-t border-[color:var(--one-chat-divider)] px-2.5 py-2.5"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="text-one-caption font-medium text-foreground">{RELAY_SETTING_LABEL}</p>
          <p className="text-one-caption text-[color:var(--one-chat-meta)]">
            {STATE_LABELS[status.state]}
          </p>
        </div>
        <Switch
          aria-label={RELAY_SETTING_LABEL}
          checked={status.paired && status.enabled}
          disabled={pending}
          onCheckedChange={handleToggle}
        />
      </div>

      {!status.paired ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 w-full text-xs"
          disabled={pending}
          onClick={handlePair}
        >
          Pair computer
        </Button>
      ) : (
        <div className="flex items-center gap-2">
          {canReconnect ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 flex-1 text-xs"
              disabled={pending}
              onClick={() => void run(() => bridge.reconnect!())}
            >
              Reconnect
            </Button>
          ) : null}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 flex-1 text-xs text-[color:var(--one-chat-meta)]"
            disabled={pending}
            onClick={() => void run(() => bridge.unpair())}
          >
            Disconnect
          </Button>
        </div>
      )}

      {showOpenAtLoginPrompt ? (
        <div className="space-y-1.5 rounded-[10px] border border-border/60 bg-foreground/5 p-2">
          <p className="text-one-caption text-foreground">
            {OPEN_AT_LOGIN_LABEL} so your phone can reach this computer after a restart.
          </p>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              className="h-7 flex-1 text-xs"
              disabled={pending}
              onClick={() => void run(() => bridge.setOpenAtLogin(true))}
            >
              Turn on
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 flex-1 text-xs"
              disabled={pending}
              onClick={() => void run(() => bridge.markOpenAtLoginOffered())}
            >
              Not now
            </Button>
          </div>
        </div>
      ) : null}

      {eligibilityMessage ? (
        <p className="text-one-caption text-[color:var(--one-chat-meta)]">{eligibilityMessage}</p>
      ) : null}

      {!status.tray.supported && status.tray.reason ? (
        <p className="text-one-caption text-[color:var(--one-chat-meta)]">{status.tray.reason}</p>
      ) : null}

      {showLastError ? (
        <p role="alert" className="text-one-caption text-destructive">
          {status.lastError}
        </p>
      ) : null}

      {pairNotice ? (
        <p role="status" className="text-one-caption text-[color:var(--one-chat-meta)]">
          {pairNotice}
        </p>
      ) : null}
    </section>
  );
}
