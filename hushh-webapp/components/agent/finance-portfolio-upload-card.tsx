"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent } from "react";
import { ONE_CHAT_MUSE_CARD_CLASSNAME } from "@/components/agent/chat-message-styles";
import { SurfaceCardContent } from "@/components/app-ui/surfaces";
import { Building2, CheckCircle2, FileUp, Loader2 } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useAuth } from "@/hooks/use-auth";
import {
  cancelChatStatementImport,
  discardChatStatementReview,
  markChatStatementSaved,
  readChatStatementImport,
  readChatStatementImportMeta,
  startChatStatementImport,
  subscribeChatStatementImport,
} from "@/lib/finance/import/chat-statement-import";
import { STATEMENT_FILE_ACCEPT } from "@/lib/finance/import/statement-upload";
import { connectVaultPlaid } from "@/lib/finance/plaid-vault/vault-sync";
import { syncPlaidPostureToPersonalWikiBestEffort } from "@/lib/finance/plaid-vault/wiki-posture-sync";
import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { ROUTES } from "@/lib/navigation/routes";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { cn } from "@/lib/utils";
import { Button } from "@hushh/morphy/ui/button";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { useVault } from "@/lib/vault/vault-context";

const PortfolioReviewView = dynamic(
  () => import("@/components/finance/views/portfolio-review-view").then(module => module.PortfolioReviewView),
);

const POST_IMPORT_CHIPS = [
  { label: "Show my holdings", prompt: "Show my portfolio holdings" },
  { label: "Portfolio health & score", prompt: "Review my portfolio performance, score, and risk" },
  { label: "Find a matching advisor", prompt: "Recommend a verified financial advisor for my portfolio" },
] as const;

export function FinancePortfolioUploadCard({ offerId, allowUpload, onFollowUpPrompt }: {
  offerId: string;
  allowUpload?: boolean;
  onFollowUpPrompt?: (prompt: string) => void;
}) {
  const { userId } = useAuth();
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const fileInput = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const plaidPendingRef = useRef(false);
  const plaidRequestRef = useRef(0);
  const [reviewOpen, setReviewOpen] = useState(false);
  const autoOpenedOfferRef = useRef<string | null>(null);
  const consumedReviewRequestRef = useRef<number | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [plaidBusy, setPlaidBusy] = useState(false);
  const [plaidState, setPlaidState] = useState<{
    kind: "connected" | "error";
    message: string;
    userId: string;
    offerId: string;
    epoch: number;
    vaultKey: string;
    vaultOwnerToken: string;
  } | null>(null);
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const current = useSyncExternalStore(subscribeChatStatementImport, readChatStatementImport, () => null);
  const currentMeta = useSyncExternalStore(subscribeChatStatementImport, readChatStatementImportMeta, () => null);
  const unlocked = Boolean(userId && isVaultUnlocked && vaultKey && vaultOwnerToken);
  const state = unlocked && current?.userId === userId && current.offerId === offerId ? current : null;
  const meta = unlocked && currentMeta?.userId === userId && currentMeta.offerId === offerId ? currentMeta : null;
  const activePlaidState =
    unlocked &&
    plaidState &&
    plaidState.userId === userId &&
    plaidState.offerId === offerId &&
    plaidState.epoch === epoch &&
    plaidState.vaultKey === vaultKey &&
    plaidState.vaultOwnerToken === vaultOwnerToken
      ? plaidState
      : null;
  const isPlaidBusy = unlocked && plaidBusy;
  const busy = current?.phase === "processing" || current?.phase === "review" || isPlaidBusy;

  useEffect(() => {
    if (state?.phase === "review") {
      const key = `${state.userId}:${state.offerId}:${state.reviewId}:${state.fileName}`;
      if (autoOpenedOfferRef.current !== key) {
        autoOpenedOfferRef.current = key;
        setReviewOpen(true);
      }
    } else {
      autoOpenedOfferRef.current = null;
      consumedReviewRequestRef.current = null;
      setReviewOpen(false);
    }
  }, [state]);

  useEffect(() => {
    const requestedAt = meta?.reviewRequestedAt;
    if (
      state?.phase === "review" &&
      typeof requestedAt === "number" &&
      consumedReviewRequestRef.current !== requestedAt
    ) {
      consumedReviewRequestRef.current = requestedAt;
      setReviewOpen(true);
    }
  }, [meta?.reviewRequestedAt, state?.phase]);

  useEffect(() => {
    mountedRef.current = true;
    const unsubscribeEpoch = subscribeVaultSessionEpoch(() => {
      plaidRequestRef.current += 1;
      plaidPendingRef.current = false;
      setPlaidBusy(false);
      setPlaidState(null);
    });
    return () => {
      mountedRef.current = false;
      plaidRequestRef.current += 1;
      plaidPendingRef.current = false;
      unsubscribeEpoch();
    };
  }, []);

  const beginFileImport = (file: File | undefined | null) => {
    if (!file || !unlocked || !userId || !vaultKey || !vaultOwnerToken || busy) return;
    setPlaidState(null);
    void startChatStatementImport({ offerId, userId, file, vaultKey, vaultOwnerToken });
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragOver(false);
    if (!allowUpload || !unlocked || busy) return;
    beginFileImport(event.dataTransfer.files?.[0]);
  };

  const handlePlaidConnect = async () => {
    if (!unlocked || !userId || !vaultKey || !vaultOwnerToken || busy || plaidPendingRef.current) return;
    const capturedEpoch = snapshotVaultSessionEpoch();
    const capturedUserId = userId;
    const capturedOfferId = offerId;
    const capturedVaultKey = vaultKey;
    const capturedVaultOwnerToken = vaultOwnerToken;
    const requestId = ++plaidRequestRef.current;
    const isCurrent = () =>
      mountedRef.current &&
      plaidRequestRef.current === requestId &&
      isVaultSessionEpochCurrent(capturedEpoch);

    plaidPendingRef.current = true;
    setPlaidBusy(true);
    setPlaidState(null);
    try {
      const result = await connectVaultPlaid({
        userId: capturedUserId,
        vaultKey: capturedVaultKey,
        vaultOwnerToken: capturedVaultOwnerToken,
        originSurface: "agentone_chat",
      });
      if (!isCurrent()) return;
      if (result.status === "connected") {
        void syncPlaidPostureToPersonalWikiBestEffort({
          userId: capturedUserId,
          vaultKey: capturedVaultKey,
          vaultOwnerToken: capturedVaultOwnerToken,
          financial: PkmDomainResourceService.peek({ userId: capturedUserId, domain: "financial" })?.data?.data ?? null,
        }).catch(() => undefined);
        const label = result.institutionName
          ? `${result.institutionName} connected and synced to your encrypted vault.`
          : "Brokerage account connected and synced to your encrypted vault.";
        setPlaidState({
          kind: "connected",
          message: label,
          userId: capturedUserId,
          offerId: capturedOfferId,
          epoch: capturedEpoch,
          vaultKey: capturedVaultKey,
          vaultOwnerToken: capturedVaultOwnerToken,
        });
      } else if (result.status === "blocked") {
        setPlaidState({
          kind: "error",
          message: result.reason,
          userId: capturedUserId,
          offerId: capturedOfferId,
          epoch: capturedEpoch,
          vaultKey: capturedVaultKey,
          vaultOwnerToken: capturedVaultOwnerToken,
        });
      }
    } catch {
      if (isCurrent()) {
        setPlaidState({
          kind: "error",
          message: "Could not open Plaid Link right now. Please try again.",
          userId: capturedUserId,
          offerId: capturedOfferId,
          epoch: capturedEpoch,
          vaultKey: capturedVaultKey,
          vaultOwnerToken: capturedVaultOwnerToken,
        });
      }
    } finally {
      if (plaidRequestRef.current === requestId) {
        plaidPendingRef.current = false;
        if (mountedRef.current) setPlaidBusy(false);
      }
    }
  };

  const isSaved = state?.phase === "saved" || activePlaidState?.kind === "connected";

  return (
    <div className={ONE_CHAT_MUSE_CARD_CLASSNAME}>
      <SurfaceCardContent className="space-y-3 py-3.5">
        {state?.phase === "processing" ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <p role="status" className="flex items-start gap-2 ui-text-row-description text-foreground">
                <Loader2 aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary motion-safe:animate-spin" />
                <span>{meta?.stageLabel ?? "Processing your portfolio. You can keep using the app."}</span>
              </p>
              {meta?.fileName ? (
                <p className="break-words pl-6 text-xs text-muted-foreground">{meta.fileName}</p>
              ) : null}
            </div>
            {userId ? (
              <Button
                type="button"
                variant="plain"
                size="sm"
                onClick={() => cancelChatStatementImport(userId, offerId)}
              >
                Cancel
              </Button>
            ) : null}
          </div>
        ) : isSaved ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p role="status" className="flex items-center gap-2 ui-text-row-description text-foreground">
                <CheckCircle2 aria-hidden="true" className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <span>
                  {activePlaidState?.kind === "connected"
                    ? activePlaidState.message
                    : state?.phase === "saved" && meta?.holdingsCount
                      ? `Portfolio saved to your vault (${meta.holdingsCount} holdings).`
                      : "Portfolio saved to your vault."}
                </span>
              </p>
              <Button
                type="button"
                variant="blue"
                size="sm"
                onClick={() => requestInternalAppNavigation({ href: ROUTES.KAI_DASHBOARD, scroll: false })}
              >
                View portfolio
              </Button>
            </div>
            {onFollowUpPrompt ? (
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Next portfolio actions">
                {POST_IMPORT_CHIPS.map((chip) => (
                  <Button
                    key={chip.label}
                    type="button"
                    variant="muted"
                    size="sm"
                    onClick={() => onFollowUpPrompt(chip.prompt)}
                  >
                    {chip.label}
                  </Button>
                ))}
              </div>
            ) : null}
          </div>
        ) : state?.phase === "review" && userId && vaultKey && vaultOwnerToken ? (
          <>
            <p role="status" className="ui-text-row-description">Check the extracted holdings before saving.</p>
            <Button type="button" variant="blue" size="standard" onClick={() => setReviewOpen(true)}>
              Review portfolio
            </Button>
            <Dialog modal open={reviewOpen} onOpenChange={setReviewOpen}>
              <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-3xl">
                <DialogTitle>Review portfolio</DialogTitle>
                <DialogDescription>Check the statement details before saving to your vault.</DialogDescription>
                <PortfolioReviewView
                  portfolioData={state.portfolio}
                  importFileName={state.fileName}
                  userId={userId}
                  vaultKey={vaultKey}
                  vaultOwnerToken={vaultOwnerToken}
                  publishOptimistically={false}
                  onSaveComplete={(savedPortfolio) => {
                    // Immediately refresh the encrypted financial domain cache so the very next
                    // chat turn in this conversation reads the freshly saved holdings right away.
                    PkmDomainResourceService.invalidateDomain(userId, "financial");
                    void PkmDomainResourceService.getStaleFirst({
                      userId,
                      domain: "financial",
                      vaultKey,
                      vaultOwnerToken,
                      forceRefresh: true,
                    }).catch(() => undefined);
                    markChatStatementSaved(userId, offerId, savedPortfolio?.holdings?.length, state.reviewId);
                    setReviewOpen(false);
                  }}
                  onReimport={() => {
                    discardChatStatementReview(userId, offerId);
                    setReviewOpen(false);
                  }}
                />
              </DialogContent>
            </Dialog>
          </>
        ) : allowUpload ? (
          <div
            onDragOver={(event) => {
              event.preventDefault();
              if (unlocked && !busy) setIsDragOver(true);
            }}
            onDragLeave={() => setIsDragOver(false)}
            onDrop={handleDrop}
            className={cn(
              "space-y-3 rounded-xl border border-dashed p-3 transition-colors",
              isDragOver
                ? "border-primary bg-primary/[0.06]"
                : "border-border/70 bg-foreground/[0.02] dark:bg-white/[0.02]",
            )}
          >
            {state?.phase === "failed" ? (
              <p role="alert" className="ui-text-row-description text-destructive">{state.message}</p>
            ) : null}
            {activePlaidState?.kind === "error" ? (
              <p role="alert" className="ui-text-row-description text-destructive">{activePlaidState.message}</p>
            ) : null}
            <div className="space-y-0.5">
              <p className="ui-text-row-label-emphasized text-foreground">Import your portfolio</p>
              <p className="ui-text-row-description text-muted-foreground">
                {unlocked
                  ? "Drop or upload a PDF, CSV, or XLSX brokerage statement, or link your brokerage directly via Plaid. Your holdings stay encrypted in your vault."
                  : "Unlock your vault to upload a statement or link a brokerage account."}
              </p>
              {unlocked ? (
                <p
                  role="note"
                  data-testid="finance-upload-replace-warning"
                  className="mt-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-900 dark:text-amber-200"
                >
                  Heads up: Confirming a new import replaces your active portfolio. Earlier saved statements remain available under Sources.
                </p>
              ) : null}
            </div>
            <input ref={fileInput} hidden type="file" accept={STATEMENT_FILE_ACCEPT} onChange={event => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              beginFileImport(file);
            }} />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="blue"
                size="standard"
                className="gap-2"
                disabled={!unlocked || busy}
                onClick={() => fileInput.current?.click()}
              >
                <FileUp aria-hidden="true" className="size-4 shrink-0" />
                <span>Upload your portfolio</span>
              </Button>
              <Button
                type="button"
                variant="muted"
                size="standard"
                className="gap-2"
                disabled={!unlocked || busy}
                onClick={() => void handlePlaidConnect()}
              >
                {isPlaidBusy ? (
                  <Loader2 aria-hidden="true" className="size-4 shrink-0 motion-safe:animate-spin" />
                ) : (
                  <Building2 aria-hidden="true" className="size-4 shrink-0" />
                )}
                <span>{isPlaidBusy ? "Opening Plaid" : "Link via Plaid"}</span>
              </Button>
            </div>
          </div>
        ) : (
          <p className="ui-text-row-description text-muted-foreground">Portfolio upload offered.</p>
        )}
      </SurfaceCardContent>
    </div>
  );
}
