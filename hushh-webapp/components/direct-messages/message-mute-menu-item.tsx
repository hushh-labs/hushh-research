"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bell, BellOff } from "@/components/icons";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import {
  isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner,
  subscribeAuthSessionGeneration,
} from "@/lib/auth/session-owner";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import { DirectMessagePreferencesService } from "@/lib/services/direct-message-preferences-service";
import { morphyToast } from "@hushh/morphy/ui/morphy";

type State = { scope: object; phase: "loading" | "saving" | "ready" | "error" | "retired"; muted?: boolean };

/** Mounted only in the open chat menu; reopening always confirms current server state. */
export function MessageMuteMenuItem({ ownerId, conversationId, getIdToken, initialMuted, onMutedChanged }: {
  ownerId: string;
  conversationId: string;
  getIdToken: () => Promise<string>;
  initialMuted?: boolean;
  onMutedChanged?: (muted: boolean) => void;
}) {
  const scope = useMemo(() => ({ ownerId, conversationId }), [ownerId, conversationId]);
  const latestScope = useRef(scope); latestScope.current = scope;
  const token = useRef(getIdToken); token.current = getIdToken;
  const onMutedChangedRef = useRef(onMutedChanged); onMutedChangedRef.current = onMutedChanged;
  const hasInitialMuted = typeof initialMuted === "boolean";
  const request = useRef<{ controller: AbortController; pending: boolean; write: boolean } | null>(null);
  const [state, setState] = useState<State>(() =>
    hasInitialMuted ? { scope, phase: "ready", muted: initialMuted } : { scope, phase: "loading" },
  );
  const perform = useCallback(async (muted?: boolean) => {
    const isWrite = muted !== undefined;
    if (request.current?.pending && (!isWrite || request.current.write)) return;
    const owner = snapshotValidatedAuthSessionOwner();
    if (!owner || owner.userId !== scope.ownerId) {
      setState({ scope, phase: "retired" }); return;
    }
    const epoch = snapshotVaultSessionEpoch();
    const lease = { controller: new AbortController(), pending: true, write: isWrite };
    request.current?.controller.abort();
    request.current = lease;
    const current = () => request.current === lease && latestScope.current === scope
      && isValidatedAuthSessionOwnerCurrent(owner) && isVaultSessionEpochCurrent(epoch);
    if (muted !== undefined || !hasInitialMuted) {
      setState({ scope, phase: muted === undefined ? "loading" : "saving" });
    }
    try {
      const idToken = await token.current();
      if (!current()) return;
      const input = { idToken, conversationId: scope.conversationId, signal: lease.controller.signal, isCurrent: current };
      const value = await (muted === undefined
        ? DirectMessagePreferencesService.get(input)
        : DirectMessagePreferencesService.setMuted({ ...input, muted }));
      if (current()) {
        setState({ scope, phase: "ready", muted: value.muted });
        onMutedChangedRef.current?.(value.muted);
        if (muted !== undefined) {
          morphyToast.success(value.muted ? "Chat muted" : "Chat unmuted");
        }
      }
    } catch {
      // A failed response may follow an accepted write: read again before another toggle.
      if (current()) setState({ scope, phase: "error" });
    } finally {
      lease.pending = false;
    }
  }, [scope, hasInitialMuted]);

  useEffect(() => {
    const retire = () => {
      request.current?.controller.abort(); request.current = null;
      setState({ scope, phase: "retired" });
    };
    const stopAuth = subscribeAuthSessionGeneration(retire);
    const stopVault = subscribeVaultSessionEpoch(retire);
    void perform();
    return () => {
      stopAuth(); stopVault();
      request.current?.controller.abort(); request.current = null;
    };
  }, [scope, perform]);

  const value = state.scope === scope
    ? state
    : hasInitialMuted
      ? { scope, phase: "ready" as const, muted: initialMuted }
      : { scope, phase: "loading" as const };
  const ready = value.phase === "ready";
  const Icon = value.muted ? BellOff : Bell;
  const label = ready ? value.muted ? "Unmute chat" : "Mute chat"
    : value.phase === "loading" ? "Checking notifications…"
    : value.phase === "saving" ? "Saving notifications…"
    : value.phase === "error" ? "Retry chat notifications" : "Chat settings unavailable";
  return <>
    <DropdownMenuItem disabled={!ready && value.phase !== "error"}
      data-voice-control-id="messages-people-mute-chat"
      onSelect={event => {
        event.preventDefault();
        void perform(ready ? !value.muted : undefined);
      }}>
      <Icon className="size-4" aria-hidden="true" /> {label}
    </DropdownMenuItem>
    {value.phase === "error" ? <p role="status" className="m-0 max-w-60 px-2 py-1 text-xs text-muted-foreground">
      Notifications could not be confirmed. Try again.
    </p> : null}
  </>;
}
