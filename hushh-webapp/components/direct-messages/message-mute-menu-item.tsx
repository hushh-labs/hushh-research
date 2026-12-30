"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bell, BellOff, Star } from "@/components/icons";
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
import {
  enqueueChatPreferenceTask,
  overlayPendingChatPreference,
  reconcileChatPreferenceRead,
  snapshotChatPreferenceReadSeq,
} from "@/lib/direct-messages/chat-preference-queue";

type State = { scope: object; phase: "ready" | "error" | "retired"; muted?: boolean; favorite?: boolean; serverConfirmed?: boolean };

/** Mounted only in the open chat menu; reopening always confirms current server state. */
export function MessageMuteMenuItem({ ownerId, conversationId, getIdToken, initialMuted, initialFavorite, onRequestMuted, onRequestFavorite, onMutedChanged, onFavoriteChanged, onSaved }: {
  ownerId: string;
  conversationId: string;
  getIdToken: () => Promise<string>;
  initialMuted?: boolean;
  initialFavorite?: boolean;
  onRequestMuted?: (muted: boolean) => void;
  onRequestFavorite?: (favorite: boolean) => void;
  onMutedChanged?: (muted: boolean) => void;
  onFavoriteChanged?: (favorite: boolean) => void;
  onSaved?: () => void;
}) {
  const scope = useMemo(() => ({ ownerId, conversationId }), [ownerId, conversationId]);
  const latestScope = useRef(scope); latestScope.current = scope;
  const token = useRef(getIdToken); token.current = getIdToken;
  const requestMutedRef = useRef(onRequestMuted); requestMutedRef.current = onRequestMuted;
  const requestFavoriteRef = useRef(onRequestFavorite); requestFavoriteRef.current = onRequestFavorite;
  const onMutedChangedRef = useRef(onMutedChanged); onMutedChangedRef.current = onMutedChanged;
  const favoriteChanged = useRef(onFavoriteChanged); favoriteChanged.current = onFavoriteChanged;
  const saved = useRef(onSaved); saved.current = onSaved;
  const hasInitialMuted = typeof initialMuted === "boolean";
  const hasInitialFavorite = typeof initialFavorite === "boolean";
  const initialMutedRef = useRef(initialMuted); initialMutedRef.current = initialMuted;
  const initialFavoriteRef = useRef(initialFavorite); initialFavoriteRef.current = initialFavorite;
  const request = useRef<{ controller: AbortController; pending: boolean; write: boolean } | null>(null);
  const [state, setState] = useState<State>(() => ({
    scope,
    phase: "ready",
    muted: hasInitialMuted ? initialMuted : false,
    ...(hasInitialFavorite ? { favorite: initialFavorite } : {}),
    serverConfirmed: false,
  }));
  const perform = useCallback(async (muted?: boolean, favorite?: boolean) => {
    const isWrite = muted !== undefined || favorite !== undefined;
    // Delegate accepted writes to the page-owned queue when provided so
    // dismissing the dropdown never cancels an already-requested mutation.
    if (muted !== undefined && requestMutedRef.current) {
      request.current?.controller.abort();
      requestMutedRef.current(muted);
      saved.current?.();
      return;
    }
    if (favorite !== undefined && requestFavoriteRef.current) {
      request.current?.controller.abort();
      requestFavoriteRef.current(favorite);
      saved.current?.();
      return;
    }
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
    if (isWrite) {
      setState(previous => {
        const same = previous.scope === scope;
        const fallbackMuted = typeof initialMutedRef.current === "boolean" ? initialMutedRef.current : false;
        const fallbackFavorite = typeof initialFavoriteRef.current === "boolean" ? initialFavoriteRef.current : undefined;
        return {
          scope,
          phase: "ready",
          muted: muted !== undefined ? muted : same ? previous.muted : fallbackMuted,
          favorite: favorite !== undefined ? favorite : same ? previous.favorite : fallbackFavorite,
          serverConfirmed: same ? previous.serverConfirmed : false,
        };
      });
    }
    const readSeq = !isWrite ? snapshotChatPreferenceReadSeq(scope.ownerId) : 0;
    try {
      await enqueueChatPreferenceTask({
        ownerId: scope.ownerId,
        conversationId: scope.conversationId,
        optimisticPatch: isWrite
          ? {
              ...(muted !== undefined ? { muted } : {}),
              ...(favorite !== undefined ? { favorite } : {}),
            }
          : undefined,
        isCallerActive: current,
        run: async ({ isCurrent, commitConfirmed }) => {
          const idToken = await token.current();
          if (!isCurrent()) return;
          const input = { idToken, conversationId: scope.conversationId, signal: lease.controller.signal, isCurrent };
          const value = await (muted !== undefined ? DirectMessagePreferencesService.setMuted({ ...input, muted })
            : favorite !== undefined ? DirectMessagePreferencesService.setFavorite({ ...input, favorite })
            : DirectMessagePreferencesService.get(input));
          if (!isCurrent()) return;
          if (isWrite) {
            commitConfirmed({
              muted: value.muted,
              ...(value.favorite !== undefined ? { favorite: value.favorite } : {}),
              ...(value.pinnedAt !== undefined ? { pinnedAt: value.pinnedAt } : {}),
              ...(value.archivedAt !== undefined ? { archivedAt: value.archivedAt } : {}),
            });
            setState({ scope, phase: "ready", muted: value.muted, favorite: value.favorite, serverConfirmed: true });
            onMutedChangedRef.current?.(value.muted);
            if (favorite !== undefined && typeof value.favorite === "boolean") {
              favoriteChanged.current?.(value.favorite);
            }
            saved.current?.();
          } else {
            const reconciled = reconcileChatPreferenceRead(scope.ownerId, readSeq, {
              id: scope.conversationId,
              muted: value.muted,
              ...(value.favorite !== undefined ? { favorite: value.favorite } : {}),
              ...(value.pinnedAt !== undefined ? { pinnedAt: value.pinnedAt } : {}),
              ...(value.archivedAt !== undefined ? { archivedAt: value.archivedAt } : {}),
            });
            const displayed = overlayPendingChatPreference(scope.ownerId, reconciled);
            setState({
              scope,
              phase: "ready",
              muted: Boolean(displayed.muted),
              favorite: displayed.favorite,
              serverConfirmed: true,
            });
            onMutedChangedRef.current?.(Boolean(reconciled.muted));
          }
        },
        onError: () => {
          // A failed response may follow an accepted write: read again before another toggle.
          setState({ scope, phase: "error" });
        },
      });
    } finally {
      if (request.current === lease) {
        lease.pending = false;
      }
    }
  }, [scope]);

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
    : {
        scope,
        phase: "ready" as const,
        muted: hasInitialMuted ? initialMuted : false,
        ...(hasInitialFavorite ? { favorite: initialFavorite } : {}),
        serverConfirmed: false,
      };
  const ready = value.phase === "ready";
  const Icon = value.muted ? BellOff : Bell;
  const label = ready ? (value.muted ? "Unmute chat" : "Mute chat")
    : value.phase === "error" ? "Retry chat settings" : "Chat settings unavailable";
  return <>
    <DropdownMenuItem disabled={!ready && value.phase !== "error"}
      data-voice-control-id="messages-people-mute-chat"
      onSelect={event => {
        event.preventDefault();
        void perform(ready ? !value.muted : undefined);
      }}>
      <Icon className="size-4" aria-hidden="true" /> {label}
    </DropdownMenuItem>
    <DropdownMenuItem disabled={!ready || value.favorite === undefined}
      onSelect={event => { event.preventDefault(); if (ready && value.favorite !== undefined) void perform(undefined, !value.favorite); }}>
      <Star className="size-4" aria-hidden="true" /> {value.favorite === undefined
        ? ready && value.serverConfirmed ? "Favorites unavailable" : "Favorites" : value.favorite ? "Remove from favorites" : "Add to favorites"}
    </DropdownMenuItem>
  </>;
}
