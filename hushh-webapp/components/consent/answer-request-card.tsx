"use client";

import { coverageLabel, validAnswerCoverage } from "@/lib/answers/answer-request-coverage";
import { answerStageTiming } from "@/lib/answers/answer-stage-timing";
import { isOwnProfileNameScope } from "@/lib/pkm/identity-memory-facts";
import { answerProfilePhotoUrl, isAnswerProfilePhotoScope } from "@/lib/answers/answer-profile-photo";
import { formatAnswerRequestStatusLabel } from "@/lib/direct-messages/shared-content-contract";

/**
 * One paid-answer request inside the Consent Center, from either side.
 *
 * The owner reviews the question, narrows the scopes and sets a price. The
 * requester sees what they are about to pay for (including, before checkout,
 * that the answer is produced on the owner's device and may wait) and later
 * opens the delivered answer.
 *
 * The answer is decrypted here with the requester's own recipient key and kept
 * in component state only. It is never written to storage, never logged and
 * never sent anywhere; the server relayed ciphertext it cannot read.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useVault } from "@/lib/vault/vault-context";
import { queuePendingChatLaunch } from "@/lib/agent/pending-chat-launch";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

import { AuthService } from "@/lib/services/auth-service";
import {
  AnswerRequestService,
  formatHusshCoinAmount,
  type AnswerEscrowQuote,
  type AnswerNegotiationTurn,
  type AnswerPaymentView,
  type AnswerRequestState,
  type PendingAnswerRequest,
} from "@/lib/services/answer-request-service";
import { decryptMarketplaceEnvelope } from "@/lib/one-marketplace/encryption";
import { useAnswerRequestAction, useAnswerRequestReceiving } from "@/components/consent/use-answer-request-actions";
import { AnswerRequestReview } from "@/components/consent/answer-request-review";
import { Button } from "@hushh/morphy/ui/button";
import { Button as ActionButton } from "@/components/ui/button";
import { BodyText, HelperText } from "@/components/app-ui/typography";
import { SettingsRow } from "@/components/app-ui/settings-ui";
import {
  runAnswerDeliverySweep,
  type AnswerSweepResult,
} from "@/lib/answers/answer-delivery-sweep";
import {
  CONSENT_STATE_CHANGED_EVENT,
  dispatchConsentStateChanged,
} from "@/lib/consent/consent-events";
import { useAuth } from "@/hooks/use-auth";
import { useDirectMessageSharedLedger } from "@/components/direct-messages/direct-message-shared-ledger-context";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { Avatar, AvatarImage, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { AgentMarkdown } from "@/components/agent/agent-markdown";
import { OpenEndedOwnerFulfillmentCard } from "@/components/agent/open-ended-fulfillment-card";
import { EncryptedFilePreviewDialog } from "@/components/consent/encrypted-file-preview-dialog";
import { RowDescription, RowLabel } from "@/components/app-ui/typography";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import {
  decryptAndVerifySharedCipherObject,
  isInlinePreviewableVaultBlob,
  isPdfVaultBlob,
  parseSharedCipherRefPayload,
  saveDecryptedVaultBlobToPrivateFiles,
  verifyDecryptedUnifiedReplyPayload,
  verifyDecryptedVaultBlobPayload,
  type DecryptedVaultBlobDocument,
} from "@/lib/vault/vault-blob-fulfillment";
import type { DirectMessageAnswerRequestPresentation } from "@/lib/services/direct-messages-service";

export interface AnswerRequestCardProps {
  requestId: string;
  embedded?: boolean;
  messagesLane?: boolean;
  onClose?: () => void;
  onSearchTextChange?: (text: string | null) => void;
  initialPresentation?: DirectMessageAnswerRequestPresentation | null;
}

type RefreshLease = { pending: boolean; current: () => boolean; before: string | null };

type CachedAnswerCardSnapshot = {
  identity: string;
  authGeneration: number | null;
  vaultEpoch: number;
  savedAt: number;
  state: AnswerRequestState;
  pending: PendingAnswerRequest | null;
  payment: AnswerPaymentView | null;
  payments: "unknown" | "on" | "off";
};

const ANSWER_CARD_CACHE_TTL_MS = 3 * 60_000;

function readLedgerAnswerCard(
  ledger: ReturnType<typeof useDirectMessageSharedLedger>,
  identity: string,
  requestId: string,
): CachedAnswerCardSnapshot | null {
  const entry = ledger?.answerCards.read(requestId) as CachedAnswerCardSnapshot | null | undefined;
  if (!entry) return null;
  if (
    entry.identity !== identity ||
    entry.authGeneration !== getAuthSessionGeneration() ||
    entry.vaultEpoch !== snapshotVaultSessionEpoch() ||
    Date.now() - entry.savedAt > ANSWER_CARD_CACHE_TTL_MS
  ) {
    return null;
  }
  return entry;
}

function writeLedgerAnswerCard(
  ledger: ReturnType<typeof useDirectMessageSharedLedger>,
  identity: string,
  requestId: string,
  snapshot: Omit<CachedAnswerCardSnapshot, "identity" | "authGeneration" | "vaultEpoch" | "savedAt">,
) {
  ledger?.answerCards.write(requestId, {
    ...snapshot,
    identity,
    authGeneration: getAuthSessionGeneration(),
    vaultEpoch: snapshotVaultSessionEpoch(),
    savedAt: Date.now(),
  });
}

function formatRequestShortDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(parsed);
}

function statusPillMeta(status: string): { label: string; variant: "secondary" | "outline" | "destructive" } {
  const label = formatAnswerRequestStatusLabel(status);
  switch (status) {
    case "awaiting_owner_engagement":
    case "pending_resolution":
    case "awaiting_owner":
    case "approved":
    case "answering":
    case "answered":
      return { label, variant: "secondary" };
    default:
      return { label, variant: "outline" };
  }
}

function RequestStatusHeader({
  state,
  effectiveStatus,
  fallbackRequesterName,
}: {
  state: AnswerRequestState | null;
  effectiveStatus: string;
  fallbackRequesterName?: string | null;
}) {
  if (!state) return null;
  const pill = statusPillMeta(effectiveStatus);
  const kindLabel = state.formatPreference === "pdf" ? "Document request" : "Question request";
  const resolvedRequesterName = state.requesterDisplayName?.trim() || fallbackRequesterName?.trim() || null;
  const counterpart =
    state.role === "owner"
      ? resolvedRequesterName
        ? `From ${resolvedRequesterName}`
        : null
      : state.ownerDisplayName
        ? `Asked ${state.ownerDisplayName}`
        : null;
  const isTerminal = ["answered", "cancelled", "declined", "expired", "not_found", "revoked"].includes(
    effectiveStatus,
  );
  const created = formatRequestShortDate(state.createdAt);
  const expires = formatRequestShortDate(state.expiresAt);
  const terminalStamp =
    effectiveStatus === "cancelled"
      ? formatRequestShortDate(state.cancelledAt)
      : effectiveStatus === "declined"
        ? formatRequestShortDate(state.declinedAt)
        : effectiveStatus === "answered"
          ? formatRequestShortDate(state.answeredAt)
          : effectiveStatus === "revoked"
            ? formatRequestShortDate(state.revokedAt)
            : effectiveStatus === "expired"
              ? expires
              : null;
  const metaParts = [
    counterpart,
    created ? `Sent ${created}` : null,
    !isTerminal && expires ? `Expires ${expires}` : null,
    isTerminal && terminalStamp ? `${pill.label} ${terminalStamp}` : null,
  ].filter(Boolean);

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold tracking-tight text-muted-foreground">
          {kindLabel}
        </span>
        <Badge variant={pill.variant} data-testid="answer-request-status-pill">
          {pill.label}
        </Badge>
      </div>
      {metaParts.length > 0 ? (
        <HelperText as="p" className="text-xs text-muted-foreground">
          {metaParts.join(" · ")}
        </HelperText>
      ) : null}
    </div>
  );
}

const PREPARATION_FAILED =
  "Preparation could not finish. Keep your memory unlocked and retry preparation.";

function money(cents: number | null): string {
  return cents === null ? "" : `$${(cents / 100).toFixed(0)}`;
}

function latestNegotiationNote(
  history: AnswerNegotiationTurn[] | undefined,
  actor: "owner" | "requester",
): string | null {
  if (!Array.isArray(history)) return null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i];
    if (!turn || turn.actor !== actor || turn.action === "accepted") continue;
    const trimmed = typeof turn.note === "string" ? turn.note.trim() : "";
    if (trimmed) return trimmed;
  }
  return null;
}

function stateFromPresentation(
  presentation: DirectMessageAnswerRequestPresentation | null | undefined,
): AnswerRequestState | null {
  if (!presentation) return null;
  const fmt = presentation.formatPreference;
  return {
    role: presentation.role,
    requestStatus: presentation.requestStatus,
    question: presentation.question,
    formatPreference: fmt === "pdf" || fmt === "structured" || fmt === "either" ? fmt : undefined,
    ownerDisplayName: presentation.ownerDisplayName ?? null,
    requesterDisplayName: presentation.requesterDisplayName ?? null,
    createdAt: presentation.createdAt ?? null,
    expiresAt: presentation.expiresAt ?? null,
    answeredAt: presentation.answeredAt ?? null,
    cancelledAt: presentation.cancelledAt ?? null,
    declinedAt: presentation.declinedAt ?? null,
    revokedAt: presentation.revokedAt ?? null,
  };
}

export function AnswerRequestCard({
  requestId,
  embedded = false,
  messagesLane = false,
  onClose,
  onSearchTextChange,
  initialPresentation,
}: AnswerRequestCardProps) {
  const router = useRouter();
  const { user, userId } = useAuth();
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const sharedLedger = useDirectMessageSharedLedger();
  const sharedLedgerRef = useRef(sharedLedger);
  sharedLedgerRef.current = sharedLedger;
  const [escrowQuote, setEscrowQuote] = useState<AnswerEscrowQuote | null>(null);
  const [reqCounterDollars, setReqCounterDollars] = useState<string>("");
  const [reqCounterNote, setReqCounterNote] = useState<string>("");
  const [showReqCounter, setShowReqCounter] = useState(false);
  const identity = `${userId ?? ""}:${requestId}`;
  const initialCached = readLedgerAnswerCard(sharedLedger, identity, requestId);
  const initialHydrated = initialCached?.state ?? stateFromPresentation(initialPresentation);
  const [state, setState] = useState<AnswerRequestState | null>(() => initialHydrated);
  const ownerRef = useRef(userId);
  ownerRef.current = userId;
  const requestRef = useRef(requestId);
  requestRef.current = requestId;
  const [loadedIdentity, setLoadedIdentity] = useState<string | null>(
    () => (initialHydrated ? identity : null),
  );
  const loadSequence = useRef(0);
  const optimisticCancellation = useRef<string | null>(null);
  const [pending, setPending] = useState<PendingAnswerRequest | null>(
    () => initialCached?.pending ?? null,
  );
  const [payment, setPayment] = useState<AnswerPaymentView | null>(
    () => initialCached?.payment ?? null,
  );
  const searchableQuestion = state?.question?.trim() || pending?.question?.trim() || null;
  useEffect(() => {
    if (!onSearchTextChange) return;
    onSearchTextChange(searchableQuestion);
    return () => {
      onSearchTextChange(null);
    };
  }, [onSearchTextChange, searchableQuestion]);
  // Payments are a separate rollout gate from request intake, so an approved
  // and priced request can exist in a deployment that cannot charge for it.
  // Offering Pay there is a dead control: checkout 503s. Tri-state keeps
  // "paused" distinct from "we could not ask", which need different words.
  const [payments, setPayments] = useState<"unknown" | "on" | "off">(
    () => initialCached?.payments ?? "unknown",
  );
  const [answer, setAnswer] = useState<
    | {
        kind: "agent";
        userId: string;
        epoch: number;
        value: string;
        photo: { url: string; name: string } | null;
      }
    | {
        kind: "vault_blob";
        userId: string;
        epoch: number;
        document: DecryptedVaultBlobDocument;
        blobUrl: string;
        note?: string | null;
        revision?: number;
      }
    | null
  >(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(() => !initialCached);
  const refreshLease = useRef<RefreshLease | null>(null);
  const projection = useRef<string | null>(null);
  const [manualRefresh, setManualRefresh] = useState<{ lease: RefreshLease; pending: boolean; notice: string } | null>(null);
  const refreshScope = useMemo(() => ({ identity, vaultKey, vaultOwnerToken, isVaultUnlocked, messagesLane }),
    [identity, vaultKey, vaultOwnerToken, isVaultUnlocked, messagesLane]);
  const currentRefreshScope = useRef(refreshScope); currentRefreshScope.current = refreshScope;
  // Local, per-view confirmation of the owner's own last preparation attempt.
  // `requestStatus` legitimately stays "approved" after a successful prepare
  // (it only advances on payment). `state.answerPrepared` is the server's lasting
  // record; this covers the moment before it is reread, and an older backend.
  const [prepareOutcome, setPrepareOutcome] = useState<
    "delivered" | "empty" | "failed" | null
  >(null);
  const [pendingOpen, setPendingOpen] = useState<{ userId: string; requestId: string } | null>(null);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [savingToFiles, setSavingToFiles] = useState(false);
  const [savedToFiles, setSavedToFiles] = useState(false);
  const [saveFilesError, setSaveFilesError] = useState<string | null>(null);
  const [confirmRevokeOpen, setConfirmRevokeOpen] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = useCallback(async () => {
    let refreshOutcome = "Couldn’t refresh. Try again.";
    let inboxFailed = false;
    const projectionStarted = performance.now();
    const sequence = ++loadSequence.current;
    const owner = userId;
    const epoch = snapshotVaultSessionEpoch();
    const authGeneration = getAuthSessionGeneration();
    const valid = () =>
      optimisticCancellation.current !== `${owner ?? ""}:${requestId}` &&
      mounted.current && authGeneration === getAuthSessionGeneration() &&
      sequence === loadSequence.current &&
      ownerRef.current === owner &&
      requestRef.current === requestId &&
      isVaultSessionEpochCurrent(epoch);
    try {
      const token = await AuthService.getIdToken();
      if (!token) throw new Error("Sign in to open this request.");
      // Fetch participant state and gates first, then only fetch the owner
      // inbox when this viewer is actually the owner with an actionable
      // pending request (eliminates N+1 inbox storms for requesters and
      // terminal cards).
      const [requestState, gates] = await Promise.all([
        AnswerRequestService.state(token, requestId),
        // Swallowed on purpose: an unreadable gate must not take down the
        // owner's review of a question, which needs no payment lane at all.
        AnswerRequestService.gates(token).catch(() => null),
      ]);
      const awaitingOwner = requestState.role === "owner" && [
        "awaiting_owner_engagement", "pending_resolution", "awaiting_owner",
      ].includes(requestState.requestStatus);
      const inbox =
        requestState.role === "owner"
          ? await AnswerRequestService.inbox(token).catch(() => { inboxFailed = true; return []; })
          : [];
      const rawPayment =
        requestState.role === "owner"
          ? null
          : await AnswerRequestService.payment(token, requestId).catch(() => null);
      // Participant state applies expiry before the background sweep persists it.
      // Do not let an unswept pending payment row restore expired actions.
      const paid = rawPayment && requestState.requestStatus === "expired" &&
        !["answered", "cancelled", "declined", "expired", "revoked", "not_found"].includes(rawPayment.requestStatus)
        ? { ...rawPayment, requestStatus: "expired" as const }
        : rawPayment;
      const quote =
        requestState.role === "requester" &&
        paid?.requestStatus === "approved" &&
        typeof paid.amountCents === "number" &&
        paid.amountCents > 0 &&
        typeof AnswerRequestService.quoteEscrow === "function"
          ? await AnswerRequestService.quoteEscrow(token, requestId).catch(() => null)
          : null;
      if (!valid()) return;
      const nextProjection = JSON.stringify([requestState, paid]);
      const lease = refreshLease.current;
      if (requestState.role === "owner" ? !inboxFailed : paid && gates !== null) {
        refreshOutcome = lease?.before === nextProjection ? "Up to date." : "Question updated.";
      }
      projection.current = nextProjection;
      if (requestState.role === "owner") answerStageTiming(requestId, "owner_projection", projectionStarted);
      const currentIdentity = `${owner ?? ""}:${requestId}`;
      const nextPending = !awaitingOwner
        ? null
        : !messagesLane || !inboxFailed
          ? inbox.find((entry) => entry.requestId === requestId) ?? null
          : readLedgerAnswerCard(sharedLedgerRef.current, currentIdentity, requestId)?.pending ?? null;
      const nextPayments = gates === null ? "unknown" : gates.payments ? "on" : "off";
      setState(requestState);
      setEscrowQuote(quote);
      setLoadedIdentity(currentIdentity);
      if (!awaitingOwner) {
        setPending(null);
      } else if (!messagesLane || !inboxFailed) {
        setPending(nextPending);
      }
      setPayment(paid);
      setPayments(nextPayments);
      writeLedgerAnswerCard(sharedLedgerRef.current, currentIdentity, requestId, {
        state: requestState,
        pending: nextPending,
        payment: paid,
        payments: nextPayments,
      });
      if (requestState.answerPrepared === true)
        setError((shown) => (shown === PREPARATION_FAILED ? null : shown));
      if (requestState.role === "requester" && !paid)
        setError("Payment status could not be checked. Refresh this question to retry.");
      if (messagesLane && requestState.role === "owner" && inboxFailed)
        setError("Request review could not be checked. Refresh this question to retry.");
    } catch (cause) {
      if (valid()) {
        setLoadedIdentity(`${owner ?? ""}:${requestId}`);
        setError(
          cause instanceof Error
            ? cause.message
            : "This request could not be opened.",
        );
      }
    } finally {
      if (valid()) {
        setLoading(false);
        const lease = refreshLease.current;
        if (messagesLane && lease?.pending && lease.current()) {
          lease.pending = false;
          setManualRefresh({ lease, pending: false, notice: refreshOutcome });
        }
      }
    }
  }, [requestId, userId, messagesLane]);

  const refreshQuestion = () => {
    if (!messagesLane) { void load(); return; }
    if (busy || (refreshLease.current?.pending && refreshLease.current.current())) return;
    const scope = currentRefreshScope.current;
    const epoch = snapshotVaultSessionEpoch();
    const generation = getAuthSessionGeneration();
    const lease: RefreshLease = {
      pending: true,
      before: projection.current,
      current: () => mounted.current && currentRefreshScope.current === scope &&
        getAuthSessionGeneration() === generation && isVaultSessionEpochCurrent(epoch),
    };
    refreshLease.current = lease;
    setManualRefresh({ lease, pending: true, notice: "" });
    setError(null);
    void load();
  };
  const currentManualRefresh = manualRefresh?.lease.current() ? manualRefresh : null;
  const refreshing = currentManualRefresh?.pending === true;
  const refreshLabel = state?.formatPreference === "pdf" ? "Refresh request" : "Refresh question";
  const refreshControl = <div className="min-w-0 space-y-1">
    <Button data-consent-role="compact-action" type="button" size="standard" variant="none"
      data-consent-quiet-action="true"
      className={messagesLane
        ? "min-h-[44px] w-full rounded-full border border-transparent bg-[linear-gradient(180deg,#0062d6,#0058c4_58%,#004eb0)] px-4 py-2 text-center text-[14px] font-semibold text-white shadow-[0_8px_20px_rgba(0,98,214,0.28)] whitespace-normal [@media(hover:hover)_and_(pointer:fine)]:hover:text-white"
        : "w-full rounded-full border border-border/80"}
      disabled={busy || refreshing} aria-busy={refreshing} onClick={refreshQuestion}>
      {refreshing ? "Refreshing" : refreshLabel}
    </Button>
    {currentManualRefresh?.notice ? <HelperText role="status">{currentManualRefresh.notice}</HelperText> : null}
  </div>;

  const detailRefreshActions = onClose ? (
    <div className="flex flex-wrap items-center gap-2">
      <ActionButton variant="secondary" size="action" onClick={onClose}>Close</ActionButton>
      <ActionButton size="flow" disabled={busy} onClick={() => void load()}>Refresh question</ActionButton>
    </div>
  ) : null;

  useEffect(() => {
    if (!messagesLane) return;
    const retire = () => { refreshLease.current = null; setManualRefresh(null); };
    const stopAuth = subscribeAuthSessionGeneration(retire);
    const stopVault = subscribeVaultSessionEpoch(retire);
    return () => { stopAuth(); stopVault(); };
  }, [messagesLane]);

  useEffect(() => {
    const cached = readLedgerAnswerCard(sharedLedgerRef.current, identity, requestId);
    optimisticCancellation.current = null;
    refreshLease.current = null;
    projection.current = cached ? JSON.stringify([cached.state, cached.payment]) : null;
    setManualRefresh(null);
    setLoading(!cached);
    setState(cached?.state ?? null);
    setPending(cached?.pending ?? null);
    setPayment(cached?.payment ?? null);
    setPayments(cached?.payments ?? "unknown");
    setLoadedIdentity(cached ? identity : null);
    setBusy(false);
    setError(null);
    setPendingOpen(null);
    setUnlockOpen(false);
    setPreviewOpen(false);
    setConfirmRevokeOpen(false);
    setPrepareOutcome(null);
    setShowReqCounter(false);
    setReqCounterNote("");
  }, [identity, requestId]);

  useEffect(() => {
    const activeStatus = payment?.requestStatus ?? state?.requestStatus;
    if (activeStatus !== "revoked") return;
    setPreviewOpen(false);
    setConfirmRevokeOpen(false);
    setAnswer((prev) => {
      if (prev?.kind === "vault_blob" && prev.blobUrl) {
        try {
          URL.revokeObjectURL(prev.blobUrl);
        } catch {
          // Best-effort memory release.
        }
      }
      return null;
    });
  }, [payment?.requestStatus, state?.requestStatus]);

  useEffect(() => {
    void load();
    const refresh = () => {
      void load();
    };
    window.addEventListener(CONSENT_STATE_CHANGED_EVENT, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener(CONSENT_STATE_CHANGED_EVENT, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [load, vaultOwnerToken]);


  useEffect(() => {
    if (!state?.role || ["answered", "cancelled", "declined", "expired", "not_found", "revoked"].includes(payment?.requestStatus ?? state.requestStatus)) return;
    let polls = 0;
    const timer = window.setInterval(() => {
      if (++polls >= 40) window.clearInterval(timer);
      void load();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [load, state?.role, state?.requestStatus, payment?.requestStatus]);

  useEffect(() => {
    const retireCancellation = () => {
      if (!optimisticCancellation.current) return;
      optimisticCancellation.current = null;
      setLoadedIdentity(null);
      setLoading(true);
    };
    const stopAuth = subscribeAuthSessionGeneration(retireCancellation);
    const stopVault = subscribeVaultSessionEpoch(retireCancellation);
    return () => { stopAuth(); stopVault(); };
  }, []);

  const run = useAnswerRequestAction({ userId, requestId, load, setBusy, setError });
  const { deviceKeyReady, openCheckout, setupReceiving } = useAnswerRequestReceiving({
    state, requestId, run, coverageVerified: validAnswerCoverage(state?.coverage),
    onUnlock: () => setUnlockOpen(true),
  });

  // Most "Preparation could not finish" failures are a single transient
  // revision conflict (another write landed mid-read) that a fresh reread
  // clears on its own. Retrying here, bounded and automatic, is what turns
  // that into one clean attempt instead of the owner clicking Retry by hand
  // several times before it happens to land between writes.
  const PREPARE_ATTEMPTS = 3;
  const prepare = () => run(async (token, epoch, current) => {
    if (!user || !userId || !vaultKey || !vaultOwnerToken) throw new Error("Unlock your memory to prepare this answer.");
    const latest = await AnswerRequestService.state(token, requestId);
    if (!current()) return;
    if (latest.requesterKeyReady === false) {
      setState(latest);
      throw new Error("The requester needs to open this question and enable secure receiving before you can prepare the answer.");
    }
    if (latest.requestStatus === "approved" && latest.answerPrepared === true) {
      // Already staged, so there is no work left to claim. Trying would read as a failure.
      setState(latest);
      setPrepareOutcome("delivered");
      return;
    }
    setPrepareOutcome(null);
    let result: AnswerSweepResult | null = null;
    for (let attempt = 1; attempt <= PREPARE_ATTEMPTS; attempt += 1) {
      if (!current()) return;
      result = await runAnswerDeliverySweep({ userId, vaultKey, vaultOwnerToken,
        firebaseIdToken: token, requestId, ownerIdentity: { displayName: user.displayName, photoUrl: user.photoURL } }, epoch);
      if (!current()) return;
      if (result.delivered || result.empty) break;
      if (attempt < PREPARE_ATTEMPTS) await new Promise(resolve => window.setTimeout(resolve, 500 * attempt));
    }
    if (!result || (!result.delivered && !result.empty)) {
      if (!current()) return;
      const refreshed = await AnswerRequestService.state(token, requestId);
      if (!current()) return;
      setState(refreshed);
      if (refreshed.requestStatus === "approved" && refreshed.answerPrepared === true) {
        setPrepareOutcome("delivered");
        return;
      }
      if (refreshed.requesterKeyReady === false)
        throw new Error("Waiting for the requester to enable secure receiving. Your approval and price are saved.");
      setPrepareOutcome("failed");
      throw new Error(PREPARATION_FAILED);
    }
    if (result.delivered) setState((shown) => (shown ? { ...shown, answerPrepared: true } : shown));
    setPrepareOutcome(result.delivered ? "delivered" : "empty");
  });

  const [vaultFileMode, setVaultFileMode] = useState(false);

  useEffect(() => {
    setAnswer(null);
    setVaultFileMode(false);
    setSavedToFiles(false);
    setSavingToFiles(false);
    setSaveFilesError(null);
  }, [userId, isVaultUnlocked, vaultOwnerToken, requestId]);

  const handleSaveDecryptedToFiles = useCallback(async () => {
    if (answer?.kind !== "vault_blob" || !answer.document || savingToFiles || savedToFiles) {
      return;
    }
    setSavingToFiles(true);
    setSaveFilesError(null);
    try {
      await saveDecryptedVaultBlobToPrivateFiles({
        blobBytes: answer.document.blobBytes,
        fileName: answer.document.fileName,
        mimeType: answer.document.mimeType,
        userId,
        vaultKey,
        vaultOwnerToken,
      });
      setSavedToFiles(true);
    } catch (err) {
      setSaveFilesError(
        err instanceof Error ? err.message : "Could not save this file to Private Files.",
      );
    } finally {
      setSavingToFiles(false);
    }
  }, [answer, savedToFiles, savingToFiles, userId, vaultKey, vaultOwnerToken]);

  const activeBlobUrl = answer?.kind === "vault_blob" ? answer.blobUrl : null;
  useEffect(() => {
    if (!activeBlobUrl) return;
    return () => {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(activeBlobUrl);
      }
    };
  }, [activeBlobUrl]);

  const openAnswer = useCallback(() =>
    run(async (token, epoch, current) => {
      const owner = userId;
      if (!owner || !isVaultUnlocked)
        throw new Error("Unlock to read your answer.");
      const envelope = await AnswerRequestService.answer(token, requestId);
      if (!current())
        return;
      // Decrypted with this person's own recipient key, held on this device.
      const decrypted = await decryptMarketplaceEnvelope({
        userId: owner,
        envelope: envelope as never,
      });
      if (!current())
        return;
      const value = decrypted as Record<string, unknown>;
      const sharedRef = parseSharedCipherRefPayload(value);
      if (sharedRef) {
        const ciphertext = await AnswerRequestService.downloadSharedCipherObject(token, requestId);
        if (!current()) return;
        const verifiedDoc = await decryptAndVerifySharedCipherObject(sharedRef, ciphertext);
        if (!current()) return;
        const blobUrl =
          typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(
                new Blob([verifiedDoc.blobBytes], {
                  type: verifiedDoc.mimeType || "application/octet-stream",
                }),
              )
            : "";
        setAnswer({
          kind: "vault_blob",
          userId: owner,
          epoch,
          document: verifiedDoc,
          blobUrl,
          revision: state?.fileGrant?.currentRevision ?? 1,
          ...(sharedRef.note ? { note: sharedRef.note } : {}),
        });
        return;
      }
      if (value?.version === 1 && value.answerMode === "unified_reply") {
        const verifiedReply = await verifyDecryptedUnifiedReplyPayload(value);
        if (!current()) return;
        if (verifiedReply.document) {
          const blobUrl =
            typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
              ? URL.createObjectURL(
                  new Blob([verifiedReply.document.blobBytes], {
                    type: verifiedReply.document.mimeType || "application/octet-stream",
                  }),
                )
              : "";
          setAnswer({
            kind: "vault_blob",
            userId: owner,
            epoch,
            document: verifiedReply.document,
            blobUrl,
            revision: state?.fileGrant?.currentRevision ?? 1,
            note: verifiedReply.note,
          });
        } else if (verifiedReply.note) {
          setAnswer({ kind: "agent", userId: owner, epoch, value: verifiedReply.note, photo: null });
        }
        return;
      }
      if (value?.version === 1 && value.answerMode === "vault_blob") {
        const verifiedDoc = await verifyDecryptedVaultBlobPayload(value);
        if (!current()) return;
        const blobUrl =
          typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(
                new Blob([verifiedDoc.blobBytes], {
                  type: verifiedDoc.mimeType || "application/octet-stream",
                }),
              )
            : "";
        setAnswer({
          kind: "vault_blob",
          userId: owner,
          epoch,
          document: verifiedDoc,
          blobUrl,
          revision: state?.fileGrant?.currentRevision ?? 1,
        });
        return;
      }
      if (value?.version !== 1 || value.answerMode !== "agent" ||
          typeof value.answer !== "string" || !value.answer.trim())
        throw new Error("This answer could not be read. Refresh the question and try again.");
      const identity = value.ownerIdentity as { photoUrl?: unknown; displayName?: unknown } | undefined;
      const scopes = Array.isArray(value.approvedScopes) ? value.approvedScopes : [];
      const photoApproved = scopes.some(scope => typeof scope === "string" && isAnswerProfilePhotoScope(scope));
      let photo: { url: string; name: string } | null = null;
      const photoUrl = photoApproved ? answerProfilePhotoUrl(identity?.photoUrl) : null;
      if (photoUrl) photo = { url: photoUrl, name: scopes.some(scope => typeof scope === "string" && isOwnProfileNameScope(scope)) && typeof identity?.displayName === "string" ? identity.displayName : "Profile" };
      setAnswer({ kind: "agent", userId: owner, epoch, value: value.answer, photo });
    }), [isVaultUnlocked, requestId, run, state?.fileGrant?.currentRevision, userId]);

  useEffect(() => {
    if (!pendingOpen) return;
    if (pendingOpen.userId !== userId || pendingOpen.requestId !== requestId) {
      setPendingOpen(null);
      setUnlockOpen(false);
    } else if (isVaultUnlocked) {
      setPendingOpen(null);
      setUnlockOpen(false);
      void openAnswer();
    }
  }, [pendingOpen, userId, requestId, isVaultUnlocked, vaultOwnerToken, openAnswer]);

  if (loading || loadedIdentity !== identity) {
    return (
      <div
        role="status"
        aria-live="polite"
        aria-label="Loading request"
        data-testid="answer-request-loading-skeleton"
        data-embedded={embedded ? "true" : undefined}
        className="min-h-[196px] space-y-4 py-1"
      >
        <div className="space-y-2">
          <div className="h-4 w-3/4 animate-pulse rounded-full bg-foreground/[0.07] motion-reduce:animate-none dark:bg-white/[0.08]" />
          <div className="h-3.5 w-1/2 animate-pulse rounded-full bg-foreground/[0.05] motion-reduce:animate-none dark:bg-white/[0.06]" />
        </div>
        <div className="rounded-[14px] border border-[color:var(--app-separator)]/55 bg-foreground/[0.025] p-3.5 dark:bg-white/[0.03]">
          <div className="space-y-2">
            <div className="h-3.5 w-1/3 animate-pulse rounded-full bg-foreground/[0.06] motion-reduce:animate-none dark:bg-white/[0.07]" />
            <div className="h-3 w-2/3 animate-pulse rounded-full bg-foreground/[0.045] motion-reduce:animate-none dark:bg-white/[0.05]" />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2 pt-2">
          <div className="h-9 animate-pulse rounded-full bg-foreground/[0.05] motion-reduce:animate-none dark:bg-white/[0.06]" />
          <div className="h-9 animate-pulse rounded-full bg-foreground/[0.05] motion-reduce:animate-none dark:bg-white/[0.06]" />
        </div>
        <span className="sr-only">Loading request. Opening this question.</span>
      </div>
    );
  }

  // ---- owner -------------------------------------------------------------
  if (pending) {
    const isOpenEndedVaultLane =
      pending.status === "awaiting_owner_engagement" ||
      pending.engagementMode === "owner_deferred" ||
      Boolean(pending.vaultBlobRef) ||
      vaultFileMode;
    if (isOpenEndedVaultLane) {
      return (
        <div className="w-full min-w-0 space-y-3">
          {state ? (
            <RequestStatusHeader
              state={state}
              effectiveStatus={state.requestStatus}
              fallbackRequesterName={pending.requesterDisplayName}
            />
          ) : null}
          <OpenEndedOwnerFulfillmentCard
            key={pending.requestId}
            request={pending}
            presentation="dialog"
            paymentsEnabled={
              payments === "on" ? true : payments === "off" ? false : undefined
            }
            onLaunchBrowserPrompt={(prompt) => {
              queuePendingChatLaunch({ prompt, requestId: pending.requestId, openBrowser: true });
              router.push("/");
            }}
            onAddMonthlyTaskPrompt={(prompt) => {
              queuePendingChatLaunch({ prompt, requestId: pending.requestId, openBrowser: false });
              router.push("/");
            }}
            onCompleted={() => {
              dispatchConsentStateChanged({ userId, requestId: `answer_request:${requestId}` });
              void load();
            }}
          />
          {vaultFileMode && pending.engagementMode !== "owner_deferred" ? (
            <Button
              data-consent-role="compact-action"
              type="button"
              size="standard"
              variant="none"
              onClick={() => setVaultFileMode(false)}
            >
              Use memory matching instead
            </Button>
          ) : null}
          {messagesLane ? refreshControl : null}
        </div>
      );
    }
    const isMemoryMatched =
      pending.resolutionMode === "agent" && pending.proposedScopes.length > 0;
    return (
      <div className="space-y-3">
        {state ? <RequestStatusHeader state={state} effectiveStatus={state.requestStatus} /> : null}
        <AnswerRequestReview
          key={pending.requestId}
          request={pending}
          requesterLabel={state?.requesterDisplayName || "The requester"}
          onResolved={() => {
            dispatchConsentStateChanged({ userId, requestId: `answer_request:${requestId}` });
            void load();
          }}
          onApproved={() => void prepare()}
        />
        <Button
          data-consent-role="compact-action"
          type="button"
          size="standard"
          variant="none"
          data-testid="switch-to-vault-blob-fulfillment-btn"
          onClick={() => setVaultFileMode(true)}
        >
          {isMemoryMatched
            ? "Share a file from Private Files instead"
            : "Ask One or share a file instead"}
        </Button>
        {messagesLane ? refreshControl : null}
      </div>
    );
  }

  if (state?.role === "owner") {
    const isVaultBlobOwnerStage =
      state.answerSourceKind === "vault_blob" || state.answerSourceKind === "unified_reply";
    const ownerCanRevoke = ["approved", "answering", "answered"].includes(state.requestStatus);
    // Only before payment. A paid request still waiting on the owner must keep Write answer,
    // because nothing releases it on its own before the refund deadline.
    const prepared = state.requestStatus === "approved" && state.requesterKeyReady !== false &&
      (state.answerPrepared ?? prepareOutcome === "delivered");
    return (
      <div
        data-embedded={embedded ? "true" : undefined}
        className={`consent-presentation-surface ${embedded ? "space-y-3" : "space-y-4"}`}
      >
        <RequestStatusHeader state={state} effectiveStatus={state.requestStatus} />
        <BodyText>{state.question}</BodyText>
        {state.requestStatus === "revoked" ? (
          <div
            data-testid="owner-answer-revoked-tombstone"
            className="space-y-1.5 rounded-[14px] border border-[color:var(--app-separator)]/60 bg-foreground/[0.03] p-3.5 dark:bg-white/[0.04]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <RowLabel>Access revoked · shared file disposed</RowLabel>
              <Badge variant="secondary">Revoked</Badge>
            </div>
            <RowDescription>
              The delivered encrypted copy was permanently deleted from the server. Your own copy in Private Files was not modified. Any copy already downloaded to another device stays on that device.
            </RowDescription>
          </div>
        ) : (
          <HelperText as="p" role="status">
            {state.requestStatus === "not_found"
              ? `Closed as not found (zero charge).${state.notFoundReason ? ` ${state.notFoundReason}` : ""}`
              : isVaultBlobOwnerStage && state.requestStatus === "approved"
              ? "Reply sealed and staged. Waiting for the requester to settle with hussh Coins or card."
              : state.requestStatus === "answering"
              ? "Payment verified. Unlock and choose Write answer. Failed attempts can be retried until the 72-hour deadline; then a full refund is due."
              : state.requestStatus === "approved" && state.requesterKeyReady === false
                ? "Waiting for the requester to open this question and enable secure receiving. Your approval and price are saved."
              : prepared
                ? "Answer prepared. They can pay once they see it."
              : state.requestStatus === "approved"
                ? busy
                  ? "Preparing answer"
                  : prepareOutcome === "empty"
                    ? "Answer not present in their memory. They will not be charged."
                    : "Your device prepares the approved answer while your memory is unlocked."
                : state.requestStatus === "answered"
                  ? "Delivered end-to-end encrypted. You can revoke access and dispose the server-side copy anytime."
                  : `Request ${state.requestStatus}.`}
          </HelperText>
        )}
        {!isVaultBlobOwnerStage && !prepared && ["approved", "answering"].includes(state.requestStatus) ? (
          <Button data-consent-role="compact-action" data-voice-control-id="answer-request-prepare"
            disabled={busy || !isVaultUnlocked || state.requesterKeyReady === false}
            onClick={() => void prepare()}
          >
            {busy
              ? "Preparing answer"
              : state.requestStatus === "answering"
                ? "Write answer"
                : prepareOutcome === "failed"
                  ? "Retry preparation"
                  : "Prepare answer"}
          </Button>
        ) : null}
        {ownerCanRevoke && confirmRevokeOpen ? (
          <div
            data-testid="owner-revoke-confirm-box"
            className="space-y-2.5 rounded-xl border border-destructive/30 bg-destructive/[0.04] p-3"
          >
            <HelperText as="p">
              Deletes the delivered encrypted copy immediately so the requester can no longer open it. Your copy in Private Files stays safe. Any copy already downloaded to another device remains local on that device.
            </HelperText>
            <div className={embedded ? "grid w-full grid-cols-1 gap-2" : "grid w-full grid-cols-2 gap-2"} data-symmetric-pair="true">
              <Button
                type="button"
                size="standard"
                variant="none"
                className={embedded ? "h-auto min-h-[44px] w-full rounded-full border border-border/80 py-2 whitespace-normal" : "h-9 min-h-9 w-full rounded-full border border-border/80 [@media(pointer:coarse)]:min-h-10"}
                disabled={busy}
                onClick={() => setConfirmRevokeOpen(false)}
              >
                Keep shared
              </Button>
              <Button
                type="button"
                size="standard"
                variant="destructive"
                className={embedded ? "h-auto min-h-[44px] w-full rounded-full py-2 whitespace-normal" : "h-9 min-h-9 w-full rounded-full [@media(pointer:coarse)]:min-h-10"}
                disabled={busy}
                data-testid="confirm-revoke-and-dispose-btn"
                onClick={() => {
                  setConfirmRevokeOpen(false);
                  void run((token) => AnswerRequestService.revoke(token, requestId));
                }}
              >
                {busy ? "Revoking" : "Revoke & dispose"}
              </Button>
            </div>
          </div>
        ) : null}
        {error ? <HelperText role="alert">{error}</HelperText> : null}
        {ownerCanRevoke && !confirmRevokeOpen ? (
          <div className={embedded ? "grid w-full grid-cols-1 gap-2" : "grid w-full grid-cols-2 gap-2"} data-symmetric-pair="true">
            {messagesLane ? refreshControl : <Button
              data-consent-role="compact-action"
              type="button"
              size="standard"
              variant="none"
              className={embedded ? "h-auto min-h-[44px] w-full rounded-full border border-border/80 py-2 whitespace-normal" : "h-9 min-h-9 w-full rounded-full border border-border/80 [@media(pointer:coarse)]:min-h-10"}
              disabled={busy}
              onClick={() => void load()}
            >
              Refresh question
            </Button>}
            <Button
              type="button"
              size="standard"
              variant="none"
              className={embedded ? "h-auto min-h-[44px] w-full rounded-full border border-destructive/35 py-2 whitespace-normal text-destructive hover:bg-destructive/10 hover:text-destructive [@media(hover:hover)_and_(pointer:fine)]:hover:text-destructive" : "h-9 min-h-9 w-full rounded-full border border-destructive/35 text-destructive hover:bg-destructive/10 hover:text-destructive [@media(hover:hover)_and_(pointer:fine)]:hover:text-destructive [@media(pointer:coarse)]:min-h-10"}
              disabled={busy}
              data-testid="open-revoke-and-dispose-btn"
              onClick={() => setConfirmRevokeOpen(true)}
            >
              Revoke & dispose
            </Button>
          </div>
        ) : (
          messagesLane ? refreshControl : (!ownerCanRevoke && detailRefreshActions) || (
            <Button data-consent-role="compact-action" size="standard" variant="none" disabled={busy} onClick={() => void load()}>Refresh question</Button>
          )
        )}
      </div>
    );
  }

  // ---- requester ---------------------------------------------------------
  if (payment) {
    const proposedCoverage = state?.coverage;
    const coverage = validAnswerCoverage(proposedCoverage) ? proposedCoverage : null;
    const owed =
      payment.requestStatus === "approved" &&
      (payment.orderStatus === null ||
        payment.orderStatus === "awaiting_payment" ||
        payment.orderStatus === "checkout_open");
    const latestOwnerCounterNote = latestNegotiationNote(state?.negotiationHistory, "owner");
    const latestRequesterCounterNote = latestNegotiationNote(
      state?.negotiationHistory,
      "requester",
    );
    const acceptedStatusLabel =
      payment.preparationStatus === "ready" || owed
        ? "Ready to unlock"
        : payment.requestStatus === "answering"
          ? "Preparing reply"
          : "Waiting for reply";

    return (
      <div
        data-embedded={embedded ? "true" : undefined}
        className={`consent-presentation-surface min-w-0 ${embedded ? "space-y-3" : "space-y-4"}`}
      >
        <RequestStatusHeader state={state} effectiveStatus={payment.requestStatus} />
        {state?.question ? <BodyText>{state.question}</BodyText> : null}
        {(state?.requesterKeyReady === false || state?.deliveryRecipientKeyId && state.deliveryRecipientKeyActive === false) && ["pending_resolution", "awaiting_owner", "approved", "answering"].includes(payment.requestStatus) ? (
          <div className="space-y-2" role="status">
            <HelperText as="p">Enable secure receiving on this device so they can prepare your answer. Your request and price are kept.</HelperText>
            <Button data-consent-role="compact-action" data-voice-control-id="answer-request-receive" disabled={busy} onClick={setupReceiving}>
              {isVaultUnlocked ? "Enable secure receiving" : "Unlock to receive"}
            </Button>
          </div>
        ) : null}
        {coverage ? (
          <div className="space-y-1" aria-label="Priced answer coverage">
            <HelperText as="p">Included in this answer: {coverage.included.map(entry => coverageLabel(entry.label)).join(", ")}.</HelperText>
            {coverage.notIncluded.length > 0 ? (
              <HelperText as="p">Not included in this answer: {coverage.notIncluded.map(entry => coverageLabel(entry.label)).join(", ")}.</HelperText>
            ) : null}
          </div>
        ) : null}
        {state?.negotiationState === "countered_by_owner" &&
        typeof state.offeredAmountCents === "number" &&
        !["answered", "cancelled", "declined", "expired", "not_found", "revoked"].includes(payment.requestStatus) ? (
          payments === "off" ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] border border-[color:var(--app-separator)]/60 bg-foreground/[0.025] px-3.5 py-2.5 text-xs dark:bg-white/[0.035]"
              data-testid="requester-paid-coming-soon"
              role="status"
            >
              <span className="font-medium text-foreground">Paid answers</span>
              <Badge variant="secondary" className="rounded-full text-[11px]">
                Coming soon
              </Badge>
            </div>
          ) : (
          <div
            className="space-y-2.5 rounded-[14px] border border-[color:var(--app-separator)]/65 bg-foreground/[0.025] p-3.5 dark:bg-white/[0.035]"
            data-testid="requester-counter-offer-banner"
          >
            <BodyText>
              Counter-offer: {formatHusshCoinAmount(state.offeredAmountCents)}
            </BodyText>
            {latestOwnerCounterNote ? (
              <p
                data-testid="requester-counter-offer-note"
                className="border-l-2 border-[color:var(--app-accent)]/55 pl-2.5 text-[12.5px] leading-[1.45] text-foreground/90"
              >
                &ldquo;{latestOwnerCounterNote}&rdquo;
              </p>
            ) : null}
            <HelperText as="p">
              Round {state.negotiationRound ?? 1}. Accept this amount or send a counter-offer before release.
            </HelperText>
            <div className="grid w-full grid-cols-2 gap-2" data-symmetric-pair="true">
              <Button
                data-consent-role="compact-action"
                type="button"
                size="standard"
                variant="none"
                className="h-9 min-h-9 w-full rounded-full border border-border/80 [@media(pointer:coarse)]:min-h-10"
                disabled={busy}
                onClick={() => {
                  setReqCounterDollars(String(Math.round((state.offeredAmountCents ?? 0) / 100)));
                  setShowReqCounter((v) => !v);
                }}
              >
                {showReqCounter ? "Close counter" : "Counter price"}
              </Button>
              <Button
                data-consent-role="primary-action"
                type="button"
                size="standard"
                className="h-9 min-h-9 w-full rounded-full [@media(pointer:coarse)]:min-h-10"
                disabled={busy}
                onClick={() => void run((token) => AnswerRequestService.acceptOffer(token, requestId))}
              >
                Accept offer
              </Button>
            </div>
            {showReqCounter ? (
              <div
                className="one-card-swap-enter space-y-2 pt-1"
                data-testid="requester-counter-offer-form"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative w-28 shrink-0">
                    <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[13px] font-semibold text-muted-foreground">
                      $
                    </span>
                    <input
                      type="number"
                      inputMode="numeric"
                      min={0}
                      max={500}
                      step={1}
                      value={reqCounterDollars}
                      onChange={(event) => setReqCounterDollars(event.target.value)}
                      disabled={busy}
                      aria-label="Counter price in USD"
                      className="h-10 w-full rounded-full border border-border/70 bg-background pl-7 pr-3 text-[16px] font-semibold tabular-nums sm:h-9 sm:text-[13px]"
                    />
                  </div>
                  <input
                    type="text"
                    value={reqCounterNote}
                    onChange={(event) => setReqCounterNote(event.target.value)}
                    disabled={busy}
                    maxLength={280}
                    aria-label="Optional counter-offer note"
                    placeholder="Optional note"
                    data-testid="requester-counter-note-input"
                    className="h-10 min-w-[160px] flex-1 rounded-full border border-border/70 bg-background px-3.5 text-[16px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring sm:h-9 sm:text-[13px]"
                  />
                </div>
                <Button
                  data-consent-role="primary-action"
                  type="button"
                  size="standard"
                  className="h-10 w-full rounded-full px-4 text-[13px] font-semibold tabular-nums sm:h-9"
                  disabled={busy}
                  onClick={() => {
                    const usd = Math.round(Number(reqCounterDollars));
                    if (!Number.isFinite(usd) || usd < 0 || usd > 500) {
                      setError("Enter $0 or a whole dollar amount up to $500.");
                      return;
                    }
                    const trimmedNote = reqCounterNote.trim();
                    setShowReqCounter(false);
                    setReqCounterNote("");
                    void run((token) =>
                      AnswerRequestService.counterOffer(token, requestId, {
                        amountCents: usd * 100,
                        ...(trimmedNote ? { note: trimmedNote } : {}),
                      }),
                    );
                  }}
                >
                  Offer ${Math.max(0, Math.min(500, Math.round(Number(reqCounterDollars) || 0)))}
                </Button>
              </div>
            ) : null}
          </div>
          )
        ) : null}

        {state?.negotiationState === "accepted" &&
        !["answered", "cancelled", "declined", "expired", "not_found", "revoked"].includes(payment.requestStatus) ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] border border-emerald-500/25 bg-emerald-500/[0.06] px-3.5 py-2.5 text-xs"
            data-testid="requester-offer-accepted-banner"
            role="status"
          >
            <span className="font-medium text-foreground">
              {(state.agreedAmountCents ?? state.offeredAmountCents ?? 0) > 0
                ? `Offer agreed at ${formatHusshCoinAmount(state.agreedAmountCents ?? state.offeredAmountCents ?? 0)}`
                : "Offer agreed (Free)"}
            </span>
            <span className="text-muted-foreground">{acceptedStatusLabel}</span>
          </div>
        ) : null}
        {state?.negotiationState === "countered_by_requester" &&
        typeof state.offeredAmountCents === "number" &&
        !["answered", "cancelled", "declined", "expired", "not_found", "revoked"].includes(payment.requestStatus) ? (
          <div
            className="space-y-1.5 rounded-[14px] border border-[color:var(--app-separator)]/60 bg-foreground/[0.025] px-3.5 py-2.5 text-xs dark:bg-white/[0.035]"
            data-testid="requester-counter-sent-banner"
            role="status"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                Counter sent ({formatHusshCoinAmount(state.offeredAmountCents)})
              </span>
              <span className="text-muted-foreground">Waiting for response</span>
            </div>
            {latestRequesterCounterNote ? (
              <p
                data-testid="requester-counter-sent-note"
                className="border-l-2 border-[color:var(--app-separator)] pl-2.5 text-[12px] leading-[1.45] text-muted-foreground"
              >
                &ldquo;{latestRequesterCounterNote}&rdquo;
              </p>
            ) : null}
          </div>
        ) : null}

        {payment.requestStatus === "not_found" ? (
          <HelperText as="p" role="status">
            No matching information was found. You have not been charged.
            {state?.notFoundReason ? ` ${state.notFoundReason}` : ""}
          </HelperText>
        ) : null}

        {payment.requestStatus === "revoked" ? (
          <div
            data-testid="answer-revoked-tombstone"
            className="space-y-1.5 rounded-[14px] border border-[color:var(--app-separator)]/60 bg-foreground/[0.03] p-3.5 dark:bg-white/[0.04]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <RowLabel>Access revoked · file disposed</RowLabel>
              <Badge variant="secondary">Disposed</Badge>
            </div>
            <RowDescription>
              The owner withdrew access and permanently purged the encrypted copy from the server. Any copy already downloaded to your device remains local in your Downloads folder.
            </RowDescription>
          </div>
        ) : null}

        {owed ? (
          <>
            <BodyText>
              {money(payment.amountCents)} to answer this question.
            </BodyText>
            {escrowQuote && escrowQuote.amountCoins > 0 ? (
              <HelperText as="p">
                Wallet balance: {formatHusshCoinAmount(escrowQuote.availableWalletCoins)}
                {escrowQuote.fullyCoveredByWallet
                  ? " · Covers this reply in full."
                  : ` · ${formatHusshCoinAmount(escrowQuote.stripeShortfallCents)} needed via card checkout.`}
              </HelperText>
            ) : null}
            {payments === "on" && payment.preparationStatus === "ready" && coverage && state?.requesterKeyReady !== false ? (
              <>
                {/* The wait is disclosed BEFORE checkout, not after. */}
                <HelperText as="p">
                  Their answer is prepared. One payment buys this answer to
                  the approved question. It is released after payment confirmation.
                </HelperText>
                {!isVaultUnlocked ? <Button data-consent-role="compact-action" data-voice-control-id="answer-request-unlock-pay" disabled={busy} onClick={() => setUnlockOpen(true)}>Unlock to pay</Button> : !deviceKeyReady ? (
                  <HelperText as="p" role="status">This device cannot receive the prepared answer. Open this question on the device that sent it before paying.</HelperText>
                ) : escrowQuote?.fullyCoveredByWallet ? (
                  <div className="flex w-full flex-col items-center gap-1.5">
                    <Button
                      data-consent-role="primary-action"
                      data-one-type-role="action"
                      type="button"
                      size="prominent"
                      className="min-h-11 w-full rounded-full font-semibold tabular-nums"
                      disabled={busy}
                      data-testid="pay-with-hussh-coins-btn"
                      onClick={() =>
                        void run((token) => AnswerRequestService.payWithEscrow(token, requestId))
                      }
                    >
                      {busy
                        ? "Settling"
                        : `Pay with ${escrowQuote.amountCoins.toLocaleString()} hussh Coins`}
                    </Button>
                    <Button
                      data-consent-role="compact-action"
                      data-voice-control-id="answer-request-pay"
                      type="button"
                      size="standard"
                      variant="none"
                      className="min-h-9 w-full rounded-full text-[12.5px] font-medium text-muted-foreground transition-colors [@media(hover:hover)]:hover:bg-foreground/[0.04] [@media(hover:hover)]:hover:text-foreground"
                      disabled={busy}
                      onClick={() => void openCheckout()}
                    >
                      {busy ? "Opening" : `Pay with card (${money(payment.amountCents)})`}
                    </Button>
                  </div>
                ) : (
                  <Button
                    data-consent-role="primary-action"
                    data-one-type-role="action"
                    data-voice-control-id="answer-request-pay"
                    type="button"
                    size="prominent"
                    className="min-h-11 w-full rounded-full font-semibold tabular-nums"
                    disabled={busy}
                    onClick={() => void openCheckout()}
                  >
                    {busy ? "Opening" : `Pay ${money(payment.amountCents)}`}
                  </Button>
                )}
              </>
            ) : (
              // The price stands and the request is intact; only paying is
              // unavailable. No Pay control, because checkout would 503.
              <HelperText as="p" role="status">
                {state?.requesterKeyReady === false
                  ? "Secure receiving setup is required before they can prepare your answer. You have not been charged."
                  : payment.preparationStatus === "retry_required"
                  ? "Preparation needs another attempt. Ask them to open this request, unlock their memory, and retry. You have not been charged."
                  : payment.preparationStatus === "empty"
                  ? "Answer not found. You have not been charged."
                  : payment.preparationStatus === "ready" && !coverage
                  ? "Answer coverage could not be verified. Refresh this question before paying. You have not been charged."
                  : payments === "on"
                    ? "Their answer is being prepared. Payment opens when it is ready."
                    : payments === "off"
                  ? "Paying for answers is not switched on here yet, so this cannot be paid for or answered. You have not been charged, and you can cancel this request."
                  : "Payment availability could not be checked just now. You have not been charged. Reopen this request to try again."}
              </HelperText>
            )}
          </>
        ) : null}

        {payment.requestStatus === "answering" ? (
          <HelperText as="p" role="status">
            Paid. Waiting for them to write the answer
            {payment.answerDeadlineAt
              ? `, due by ${payment.answerDeadlineAt}`
              : ""}
            . Cancel for a full refund if you no longer need it.
          </HelperText>
        ) : null}

        {payment.requestStatus === "answered" ? (
          answer &&
          isVaultUnlocked &&
          answer.userId === userId &&
          isVaultSessionEpochCurrent(answer.epoch) ? (
            answer.kind === "vault_blob" ? (
              <div
                data-testid="decrypted-vault-blob-reader"
                className="space-y-3 rounded-[14px] border border-[color:var(--app-separator)]/60 bg-foreground/[0.03] p-3.5 dark:bg-white/[0.04]"
              >
                {answer.note ? <AgentMarkdown text={answer.note} /> : null}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <RowLabel>{answer.document.fileName}</RowLabel>
                    <RowDescription>
                      {answer.document.scopeLabel} · {Math.max(1, Math.round(answer.document.bytes / 1024))} KB
                    </RowDescription>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {state?.fileGrant?.mode === "live" ? (
                      <Badge variant="outline" data-testid="live-file-grant-rev-badge">
                        Live sync
                      </Badge>
                    ) : null}
                    <Badge variant="secondary">Verified</Badge>
                  </div>
                </div>
                <details className="text-[11.5px] text-muted-foreground">
                  <summary className="cursor-pointer select-none font-medium transition-colors hover:text-foreground">
                    Details
                  </summary>
                  <div className="mt-1 rounded-lg border border-border/50 bg-muted/25 px-2.5 py-1.5 font-mono text-[11.5px] break-all">
                    <div>SHA-256 {answer.document.sha256.slice(0, 12)}</div>
                    {state?.fileGrant?.mode === "live" ? (
                      <div>Revision {answer.revision ?? state.fileGrant.currentRevision} · Live</div>
                    ) : null}
                  </div>
                </details>
                {state?.fileGrant?.mode === "live" &&
                state.fileGrant.status === "active" &&
                state.fileGrant.currentRevision > (answer.revision ?? 1) ? (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1.5 text-xs">
                    <span className="text-muted-foreground">
                      A newer version is available.
                    </span>
                    <Button
                      type="button"
                      size="compact"
                      variant="none"
                      className="rounded-full border border-border/80"
                      disabled={busy}
                      data-testid="refresh-live-file-revision-btn"
                      onClick={() => void openAnswer()}
                    >
                      Refresh latest
                    </Button>
                  </div>
                ) : null}
                {answer.blobUrl ? (
                  <>
                    <div
                      className={
                        isInlinePreviewableVaultBlob(
                          answer.document.mimeType,
                          answer.document.fileName,
                        )
                          ? "grid w-full grid-cols-1 gap-2 sm:grid-cols-3"
                          : "grid w-full grid-cols-2 gap-2"
                      }
                      data-symmetric-pair={
                        isInlinePreviewableVaultBlob(
                          answer.document.mimeType,
                          answer.document.fileName,
                        )
                          ? "true"
                          : undefined
                      }
                    >
                      {isInlinePreviewableVaultBlob(
                        answer.document.mimeType,
                        answer.document.fileName,
                      ) ? (
                        <Button
                          data-consent-role="compact-action"
                          type="button"
                          size="standard"
                          variant="none"
                          className="h-9 min-h-9 w-full rounded-full border border-border/80 [@media(pointer:coarse)]:min-h-10"
                          data-testid="preview-decrypted-vault-file-btn"
                          onClick={() => setPreviewOpen(true)}
                        >
                          {isPdfVaultBlob(answer.document.fileName, answer.document.mimeType)
                            ? "Preview PDF"
                            : "Preview file"}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        data-consent-role="compact-action"
                        size="standard"
                        variant="none"
                        className="h-9 min-h-9 w-full rounded-full border border-border/80 [@media(pointer:coarse)]:min-h-10"
                        data-testid="save-decrypted-vault-file-btn"
                        disabled={savingToFiles || savedToFiles || !isVaultUnlocked}
                        onClick={() => void handleSaveDecryptedToFiles()}
                      >
                        {savedToFiles
                          ? "Saved to Files"
                          : savingToFiles
                            ? "Saving"
                            : "Save to Files"}
                      </Button>
                      <Button
                        asChild
                        data-consent-role="primary-action"
                        size="standard"
                        className="h-9 min-h-9 w-full rounded-full [@media(pointer:coarse)]:min-h-10"
                      >
                        <a
                          href={answer.blobUrl}
                          download={answer.document.fileName}
                          data-testid="download-decrypted-vault-pdf"
                        >
                          {isPdfVaultBlob(answer.document.fileName, answer.document.mimeType)
                            ? "Download PDF"
                            : "Download file"}
                        </a>
                      </Button>
                    </div>
                    {saveFilesError ? (
                      <HelperText role="alert">{saveFilesError}</HelperText>
                    ) : null}
                    <EncryptedFilePreviewDialog
                      open={previewOpen}
                      onOpenChange={setPreviewOpen}
                      blobUrl={answer.blobUrl}
                      fileName={answer.document.fileName}
                      mimeType={answer.document.mimeType}
                      bytes={answer.document.bytes}
                      sha256={answer.document.sha256}
                      onSaveToFiles={
                        isVaultUnlocked ? () => void handleSaveDecryptedToFiles() : undefined
                      }
                      savingToFiles={savingToFiles}
                      savedToFiles={savedToFiles}
                    />
                  </>
                ) : null}
              </div>
            ) : (
              <div className="space-y-3">
                {answer.photo ? <figure aria-label="Approved profile photo" className="flex items-center gap-3">
                  <Avatar className="size-24">
                    <AvatarImage src={answer.photo.url} alt={`${answer.photo.name}'s profile photo`} referrerPolicy="no-referrer" />
                    <AvatarFallback>{Array.from(answer.photo.name)[0] ?? "P"}</AvatarFallback>
                  </Avatar>
                  <figcaption className="text-sm">{answer.photo.name}</figcaption>
                </figure> : null}
                <AgentMarkdown text={answer.value} />
              </div>
            )
          ) : (
            <Button data-consent-role="primary-action" data-one-type-role="action"
              type="button"
              size="prominent"
              disabled={busy}
              onClick={() => {
                if (isVaultUnlocked) void openAnswer();
                else if (userId) {
                  setPendingOpen({ userId, requestId });
                  setUnlockOpen(true);
                }
              }}
            >
              {busy ? "Opening" : "Open answer"}
            </Button>
          )
        ) : null}

        {payment.refundedAt ? (
          <HelperText as="p" role="status">
            Refunded in full ({payment.refundReason?.replaceAll("_", " ")}).
          </HelperText>
        ) : null}

        {error ? (
          <HelperText as="p" role="alert">
            {error}
          </HelperText>
        ) : null}

        {payment.requestStatus !== "answered" &&
        payment.requestStatus !== "cancelled" &&
        payment.requestStatus !== "declined" &&
        payment.requestStatus !== "expired" &&
        payment.requestStatus !== "revoked" &&
        payment.requestStatus !== "not_found" ? (
          <div className={messagesLane ? "flex flex-wrap items-center gap-[9px] pt-2" : "grid w-full grid-cols-2 gap-2"} data-symmetric-pair="true">
            <Button
              data-consent-role="compact-action"
              type="button"
              size="standard"
              variant="none"
              className={messagesLane
                ? "min-h-[44px] flex-auto rounded-full border-0 bg-[#e8eaef] px-4 py-2 text-center text-[14px] font-semibold text-foreground whitespace-normal dark:bg-[color:var(--chat-surface-2,var(--muted))]"
                : "h-9 min-h-9 w-full rounded-full border border-border/80 [@media(pointer:coarse)]:min-h-10"}
              disabled={busy}
              onClick={() =>
                void run(async (token, _epoch, current) => {
                  const result = await AnswerRequestService.cancel(token, requestId);
                  if (!current()) return;
                  optimisticCancellation.current = null;
                  const cancelledAt = result?.cancelledAt ?? new Date().toISOString();
                  setState((prev) =>
                    prev
                      ? { ...prev, requestStatus: "cancelled", cancelledAt }
                      : prev,
                  );
                  setPayment((prev) =>
                    prev ? { ...prev, requestStatus: "cancelled" } : prev,
                  );
                  if (state) {
                    writeLedgerAnswerCard(sharedLedgerRef.current, identity, requestId, {
                      state: { ...state, requestStatus: "cancelled", cancelledAt },
                      pending: null,
                      payment: payment ? { ...payment, requestStatus: "cancelled" } : null,
                      payments,
                    });
                  }
                }, {
                  optimistic: () => {
                    optimisticCancellation.current = identity;
                    ++loadSequence.current;
                    setState(prev => prev ? { ...prev, requestStatus: "cancelled" } : prev);
                    setPayment(prev => prev ? { ...prev, requestStatus: "cancelled" } : prev);
                  },
                  rollback: () => {
                    optimisticCancellation.current = null;
                    setState(state);
                    setPayment(payment);
                  },
                })
              }
            >
              {busy ? "Cancelling" : "Cancel request"}
            </Button>
            {messagesLane ? refreshControl : <Button
              data-consent-role="compact-action"
              type="button"
              size="standard"
              variant="none"
              className="h-9 min-h-9 w-full rounded-full border border-border/80 [@media(pointer:coarse)]:min-h-10"
              data-consent-quiet-action="true"
              disabled={busy}
              onClick={() => void load()}
            >
              Refresh question
            </Button>}
          </div>
        ) : (
          messagesLane ? refreshControl : (payment.requestStatus !== "answered" && detailRefreshActions) || (
            <Button
              data-consent-role="compact-action"
              type="button"
              size="standard"
              variant="none"
              className="rounded-full border border-border/80"
              data-consent-quiet-action="true"
              disabled={busy}
              onClick={() => void load()}
            >
              Refresh question
            </Button>
          )
        )}
        {user ? <VaultUnlockDialog user={user} open={unlockOpen}
          onOpenChange={(open) => { setUnlockOpen(open); if (!open) setPendingOpen(null); }}
          onSuccess={() => setUnlockOpen(false)} title={pendingOpen ? "Unlock to read your answer" : "Unlock secure receiving"}
          description="Unlock to receive and read your answer securely on this device."
          allowVaultCreation={!pendingOpen} presentationClassName="consent-presentation-surface" /> : null}
      </div>
    );
  }

  return (
    <div className="consent-presentation-surface"><SettingsRow title="Request unavailable" description={error || "Open this question from the list again."} />
      {messagesLane ? refreshControl : detailRefreshActions ?? (
        <Button data-consent-role="compact-action" size="standard" variant="none" data-consent-quiet-action="true" onClick={() => void load()}>Refresh question</Button>
      )}
    </div>
  );
}
