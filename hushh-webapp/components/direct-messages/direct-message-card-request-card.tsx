"use client";

import Link from "next/link";
import { WalletCardRequestReview } from "@/components/wallet/wallet-card-request-review";
import { WalletService, type WalletCardSummary } from "@/lib/services/wallet-service";
import type { CardShareContext } from "@/lib/services/wallet-card-share-service";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { VaultContext } from "@/lib/vault/vault-context";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  walletCardRequestHref,
  type WalletCardRequest,
} from "@/lib/wallet/card-request";
import {
  CardAccessUnavailableError,
  CardRequestStateError,
  WalletCardAccessService,
} from "@/lib/services/wallet-card-access-service";

type CachedCardRequest = {
  scope: string;
  request: WalletCardRequest;
  savedAt: number;
};

const CARD_REQUEST_CACHE = new Map<string, CachedCardRequest>();
const CACHE_TTL_MS = 3 * 60_000;

function readCachedCardRequest(scope: string, requestId: string): WalletCardRequest | null {
  const entry = CARD_REQUEST_CACHE.get(`${scope}:${requestId}`);
  if (!entry || entry.scope !== scope || Date.now() - entry.savedAt > CACHE_TTL_MS) return null;
  return entry.request;
}

function writeCachedCardRequest(scope: string, requestId: string, request: WalletCardRequest) {
  if (CARD_REQUEST_CACHE.size > 64) {
    const oldestKey = CARD_REQUEST_CACHE.keys().next().value;
    if (oldestKey) CARD_REQUEST_CACHE.delete(oldestKey);
  }
  CARD_REQUEST_CACHE.set(`${scope}:${requestId}`, { scope, request, savedAt: Date.now() });
}

function formatCardRequestStatus(status: WalletCardRequest["status"]): {
  label: string;
  variant: "secondary" | "outline" | "destructive";
} {
  switch (status) {
    case "pending":
      return { label: "Pending", variant: "secondary" };
    case "fulfilled":
      return { label: "Card shared", variant: "secondary" };
    case "declined":
      return { label: "Declined", variant: "outline" };
    case "cancelled":
      return { label: "Withdrawn", variant: "outline" };
    case "expired":
      return { label: "Expired", variant: "outline" };
  }
}

function formatShortDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(parsed);
}

export function DirectMessageCardRequestCard({
  requestId,
  senderIsViewer,
}: {
  requestId: string;
  senderIsViewer: boolean;
}) {
  const { user, userId } = useAuth();
  const userRef = useRef(user);
  userRef.current = user;
  const authReady = Boolean(user && userId);
  const vault = useContext(VaultContext);
  const vaultOwnerToken = vault?.vaultOwnerToken ?? null;
  const isVaultUnlocked = Boolean(vault?.isVaultUnlocked);
  const scope = `${userId ?? ""}|${vaultOwnerToken ?? ""}|${isVaultUnlocked}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const [request, setRequest] = useState<WalletCardRequest | null>(() =>
    readCachedCardRequest(scope, requestId),
  );
  const [loading, setLoading] = useState(() => !readCachedCardRequest(scope, requestId));
  const [busy, setBusy] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const href = useMemo(() => walletCardRequestHref(requestId), [requestId]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      if (!authReady || !userId || !vaultOwnerToken || !isVaultUnlocked) {
        setLoading(false);
        return;
      }
      const expectedScope = scopeRef.current;
      const isCurrent = () => !signal?.aborted && scopeRef.current === expectedScope;
      try {
        const fetched = await WalletCardAccessService.getRequest(
          {
            userId,
            vaultOwnerToken,
            getIdToken: () => {
              if (!userRef.current || scopeRef.current !== expectedScope) throw new Error("Wallet changed.");
              return userRef.current.getIdToken();
            },
            isCurrent,
          },
          requestId,
          signal,
        );
        if (!isCurrent()) return;
        writeCachedCardRequest(expectedScope, requestId, fetched);
        setRequest(fetched);
        setError(null);
      } catch (cause) {
        if (!isCurrent()) return;
        if (cause instanceof CardRequestStateError || cause instanceof CardAccessUnavailableError) {
          setError(cause.message);
        }
      } finally {
        if (isCurrent()) setLoading(false);
      }
    },
    [authReady, isVaultUnlocked, requestId, userId, vaultOwnerToken],
  );

  useEffect(() => {
    const cached = readCachedCardRequest(scope, requestId);
    setRequest(cached);
    setLoading(!cached && Boolean(authReady && userId && vaultOwnerToken && isVaultUnlocked));
    setError(null);
    setReviewOpen(false);
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [authReady, isVaultUnlocked, load, requestId, scope, userId, vaultOwnerToken]);

  const decide = async (action: "cancel" | "decline") => {
    if (!user || !userId || !vaultOwnerToken || !isVaultUnlocked || busy) return;
    const expectedScope = scopeRef.current;
    const isCurrent = () => scopeRef.current === expectedScope;
    setBusy(true);
    setError(null);
    try {
      const updated = await WalletCardAccessService.decideRequest(
        {
          userId,
          vaultOwnerToken,
          getIdToken: () => user.getIdToken(),
          isCurrent,
        },
        requestId,
        action,
      );
      if (!isCurrent()) return;
      writeCachedCardRequest(expectedScope, requestId, updated);
      setRequest(updated);
    } catch (cause) {
      if (isCurrent()) {
        setError(cause instanceof Error ? cause.message : "Could not update this request.");
      }
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };

  const badge = request ? formatCardRequestStatus(request.status) : null;
  const expiryLabel = formatShortDate(request?.expiresAt);
  const createdLabel = formatShortDate(request?.createdAt);
  const isPending = request?.status === "pending";
  const isRequester = request ? request.role === "requester" : senderIsViewer;

  return (
    <div
      data-testid={`dm-card-request-${requestId}`}
      className="w-full max-w-[320px] min-w-0 space-y-2 rounded-[20px] border border-[#e4e6ec] bg-[#f5f6f9] p-4 text-left text-[color:var(--chat-text,var(--foreground))] dark:border-[color:var(--chat-line,var(--border))] dark:bg-[color:var(--chat-surface,var(--card))]"
    >
      <div className="flex items-center justify-between gap-2.5">
        <span className="text-[13px] font-semibold tracking-tight text-muted-foreground">
          Wallet card request
        </span>
        {badge ? (
          <Badge variant={badge.variant}>{badge.label}</Badge>
        ) : loading ? (
          <span role="status" className="text-[length:var(--one-type-caption-size,12px)] text-muted-foreground">Checking</span>
        ) : null}
      </div>

      <p className="text-[16px] font-semibold leading-[1.35] break-words text-foreground">
        {request
          ? isRequester
            ? `Asked ${request.ownerName} to share a Wallet card`
            : `${request.requesterName} requested a Wallet card`
          : senderIsViewer
            ? "You requested a Wallet card"
            : "Wallet card requested"}
      </p>

      <p className="text-[13px] leading-[1.45] text-muted-foreground">Amount not set · Any Wallet card</p>

      {createdLabel || expiryLabel ? (
        <p className="text-[13px] leading-[1.45] text-muted-foreground">
          {[
            createdLabel ? `Sent ${createdLabel}` : null,
            isPending && expiryLabel ? `Expires ${expiryLabel}` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-[9px] pt-2">
        {isPending && isRequester ? (
          <Button
            type="button"
            size="sm"
            variant="bare"
            disabled={busy}
            className="min-h-[44px] flex-1 basis-[120px] rounded-full bg-[#e8eaef] px-3 py-2 text-center text-[14px] font-semibold text-foreground whitespace-normal dark:bg-[color:var(--chat-surface-2,var(--muted))]"
            onClick={() => void decide("cancel")}
          >
            {busy ? <span role="status">Withdrawing</span> : "Withdraw request"}
          </Button>
        ) : null}
        {isPending && !isRequester ? (
          <>
            <Button type="button" size="sm" variant="bare" disabled={!isVaultUnlocked || !vault?.vaultKey}
              className="min-h-[44px] flex-1 basis-[120px] rounded-full border border-transparent bg-[linear-gradient(180deg,#0062d6,#0058c4_58%,#004eb0)] px-3 py-2 text-center text-[14px] font-semibold text-white hover:text-white [@media(hover:hover)_and_(pointer:fine)]:hover:text-white shadow-[0_8px_20px_rgba(0,98,214,0.28)] whitespace-normal"
              onClick={() => setReviewOpen(true)}>Choose card</Button>
            <Button
              type="button"
              size="sm"
              variant="bare"
              disabled={busy}
              className="min-h-[44px] flex-1 basis-[120px] rounded-full bg-[#e8eaef] px-3 py-2 text-center text-[14px] font-semibold text-foreground whitespace-normal dark:bg-[color:var(--chat-surface-2,var(--muted))]"
              onClick={() => void decide("decline")}
            >
              {busy ? <span role="status">Declining</span> : "Decline"}
            </Button>
          </>
        ) : (
          <Button type="button" size="sm" variant="bare" disabled={!isVaultUnlocked || !vault?.vaultKey}
            className="min-h-[44px] flex-1 basis-[120px] rounded-full border border-transparent bg-[linear-gradient(180deg,#0062d6,#0058c4_58%,#004eb0)] px-3 py-2 text-center text-[14px] font-semibold text-white hover:text-white [@media(hover:hover)_and_(pointer:fine)]:hover:text-white shadow-[0_8px_20px_rgba(0,98,214,0.28)] whitespace-normal"
            onClick={() => setReviewOpen(true)}>View card request</Button>
        )}
        <Link className="inline-flex min-h-[44px] w-full items-center px-1 text-[13px] font-medium text-[#525660] underline underline-offset-4 dark:text-[#b5bac4]" href={href}>Open in Wallet</Link>
      </div>
      {reviewOpen && user && userId && vault?.vaultKey && vaultOwnerToken && isVaultUnlocked ? (
        <MessagesWalletRequestReview key={`${scope}:${requestId}`} requestId={requestId}
          userId={userId} vaultKey={vault.vaultKey} vaultOwnerToken={vaultOwnerToken}
          getIdToken={() => user.getIdToken()} isCurrent={() => scopeRef.current === scope}
          onClose={() => { setReviewOpen(false); void load(); }} />
      ) : null}
    </div>
  );
}

/** Reuse Wallet's guarded chooser without navigating away from the conversation. */
function MessagesWalletRequestReview({ requestId, userId, vaultKey, vaultOwnerToken, getIdToken, isCurrent, onClose }: {
  requestId: string; userId: string; vaultKey: string; vaultOwnerToken: string;
  getIdToken: () => Promise<string>; isCurrent: () => boolean; onClose: () => void;
}) {
  const [cards, setCards] = useState<WalletCardSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const callbacks = useRef({ getIdToken, isCurrent });
  useEffect(() => {
    callbacks.current = { getIdToken, isCurrent };
  }, [getIdToken, isCurrent]);
  const context = useMemo<CardShareContext>(() => {
    const epoch = snapshotVaultSessionEpoch();
    return { userId, vaultKey, vaultOwnerToken, getIdToken: () => callbacks.current.getIdToken(),
      isCurrent: () => callbacks.current.isCurrent() && isVaultSessionEpochCurrent(epoch) };
  }, [userId, vaultKey, vaultOwnerToken]);
  const getContext = useCallback(() => context.isCurrent() ? context : null, [context]);
  useEffect(() => {
    let active = true; setFailed(false);
    void WalletService.listCardSummaries(context).then(rows => {
      if (active && context.isCurrent()) setCards(rows);
    }).catch(() => { if (active && context.isCurrent()) setFailed(true); });
    return () => { active = false; };
  }, [context, revision]);
  return <WalletCardRequestReview requestId={requestId} cards={cards ?? []} getContext={getContext} onClose={onClose}
    cardsLoading={cards === null && !failed} cardsError={failed} onRetryCards={() => setRevision(value => value + 1)} />;
}
