"use client";

import type { PortfolioData } from "@/components/finance/views/portfolio-review-view";
import { ApiService } from "@/lib/services/api-service";
import { KAI_PORTFOLIO_IMPORT_IDLE_TIMEOUT_MS } from "@/lib/services/finance-import-stream-config";
import { VaultService } from "@/lib/services/vault-service";
import { consumeCanonicalKaiStream } from "@/lib/streaming/finance-stream-client";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { commitStatementPortfolio } from "./commit-statement-portfolio";
import { MAX_STATEMENT_FILE_SIZE_MESSAGE, readStatementImportResult, statementFileError, statementImportForm } from "./statement-upload";

type ImportPhase =
  | { phase: "processing" | "saved" }
  | { phase: "failed"; message: string }
  | {
      phase: "review";
      reviewId: number;
      portfolio: PortfolioData;
      fileName: string;
      stagedArtifactId?: string | null;
      stagedContentSha256?: string | null;
    };

type ImportState = ImportPhase & { userId: string; offerId: string };
export type ChatStatementImportMeta = {
  userId: string;
  offerId: string;
  reviewId?: number;
  fileName?: string;
  stageLabel?: string;
  holdingsCount?: number;
  stagedArtifactId?: string | null;
  stagedContentSha256?: string | null;
  reviewRequestedAt?: number;
};
type ImportRequest = {
  userId: string;
  offerId: string;
  file: File;
  vaultKey: string;
  vaultOwnerToken: string;
  replaceReview?: boolean;
  onStarted?: () => void;
};

const listeners = new Set<() => void>();
let state: ImportState | null = null;
let stateMeta: ChatStatementImportMeta | null = null;
let releaseEpoch: (() => void) | undefined;
let activeAbortController: AbortController | null = null;
let nextReviewId = 0;
let activeImportRunId = 0;
let commitInFlight: Promise<{ snapshotId?: string; holdingsCount: number; artifactId?: string | null }> | null = null;

function publish(value: ImportState | null, meta: ChatStatementImportMeta | null = null) {
  state = value;
  stateMeta = value ? meta : null;
  for (const listener of listeners) listener();
}

export function subscribeChatStatementImport(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function readChatStatementImport(): ImportState | null {
  return state;
}

export function readChatStatementImportMeta(): ChatStatementImportMeta | null {
  return stateMeta;
}

export function isChatStatementImportBusy(): boolean {
  return state?.phase === "processing" || state?.phase === "review";
}

export function tryStartAttachedPortfolioImport(
  request: ImportRequest,
): { started: boolean; busy: boolean; promise: Promise<boolean> } {
  if (isChatStatementImportBusy()) {
    return { started: false, busy: true, promise: Promise.resolve(false) };
  }
  let started = false;
  const promise = startChatStatementImport({
    ...request,
    onStarted: () => {
      started = true;
      request.onStarted?.();
    },
  });
  return { started, busy: false, promise };
}

export function cancelChatStatementImport(userId: string, offerId: string): void {
  if (state?.userId === userId && state.offerId === offerId && state.phase === "processing") {
    activeAbortController?.abort();
    activeAbortController = null;
    publish(null);
  }
}

export function markChatStatementSaved(
  userId: string,
  offerId: string,
  holdingsCount?: number,
  expectedReviewId?: number,
): void {
  if (
    state?.userId === userId &&
    state.offerId === offerId &&
    state.phase === "review" &&
    (expectedReviewId === undefined || state.reviewId === expectedReviewId)
  ) {
    publish(
      { userId, offerId, phase: "saved" },
      {
        userId,
        offerId,
        fileName: state.fileName,
        holdingsCount: holdingsCount ?? state.portfolio.holdings?.length,
      },
    );
  }
}

export function discardChatStatementReview(userId: string, offerId: string): void {
  if (state?.userId === userId && state.offerId === offerId && state.phase === "review") {
    activeImportRunId += 1;
    publish(null);
  }
}

export function discardActiveChatStatementReview(
  userId: string,
  artifactId?: string | null,
): boolean {
  if (!state || state.userId !== userId || state.phase !== "review") {
    return false;
  }
  const expectedArtifact = artifactId?.trim() || "";
  if (expectedArtifact && state.stagedArtifactId && state.stagedArtifactId !== expectedArtifact) {
    return false;
  }
  activeImportRunId += 1;
  publish(null);
  return true;
}

/**
 * Signal the single holdings review card to open for an uploaded statement
 * waiting in browser memory (no hub/pod shared memory required).
 */
export function requestOpenChatStatementReview(userId: string): boolean {
  if (!state || state.userId !== userId || state.phase !== "review") {
    return false;
  }
  const nextRequestedAt = Math.max(Date.now(), (stateMeta?.reviewRequestedAt ?? 0) + 1);
  publish(state, {
    userId: state.userId,
    offerId: state.offerId,
    reviewId: state.reviewId,
    fileName: state.fileName,
    holdingsCount: state.portfolio.holdings?.length,
    ...(state.stagedArtifactId ? { stagedArtifactId: state.stagedArtifactId } : {}),
    ...(state.stagedContentSha256 ? { stagedContentSha256: state.stagedContentSha256 } : {}),
    reviewRequestedAt: nextRequestedAt,
  });
  return true;
}

export async function commitStagedChatStatementImport(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  artifactId?: string | null;
  contentSha256?: string | null;
  portfolio?: Record<string, unknown> | null;
  fileName?: string | null;
  offerId?: string | null;
  expectedReviewId?: number | null;
  reviewIsCurrent?: () => boolean;
}): Promise<{ snapshotId?: string; holdingsCount: number; artifactId?: string | null }> {
  const { userId, vaultKey, vaultOwnerToken } = params;
  if (!userId || !vaultKey || !vaultOwnerToken) {
    throw new Error("Unlock your vault before saving this portfolio.");
  }
  if (commitInFlight) {
    throw new Error("A portfolio save is already in progress.");
  }
  if (params.reviewIsCurrent && !params.reviewIsCurrent()) {
    throw new Error("This statement review has expired. Nothing was saved.");
  }

  // Strictly require the reviewed statement to remain selected in browser memory.
  // Never fall back to an external or explicit portfolio payload on mismatch or decline.
  const activeReview =
    state && state.userId === userId && state.phase === "review" ? state : null;
  if (!activeReview) {
    throw new Error("No staged brokerage statement is ready to save to your vault.");
  }

  const requestedOfferId = params.offerId?.trim() || null;
  if (requestedOfferId && activeReview.offerId !== requestedOfferId) {
    throw new Error("The selected statement review no longer matches this confirmation.");
  }
  if (params.expectedReviewId != null && activeReview.reviewId !== params.expectedReviewId) {
    throw new Error("The selected statement review has been replaced. Nothing was saved.");
  }

  const requestedArtifact = params.artifactId?.trim() || null;
  const activeArtifact = activeReview.stagedArtifactId?.trim() || null;
  if (requestedArtifact && activeArtifact !== requestedArtifact) {
    throw new Error("The staged statement artifact does not match the currently selected review.");
  }

  const requestedSha = params.contentSha256?.trim().toLowerCase() || null;
  const activeSha = activeReview.stagedContentSha256?.trim().toLowerCase() || null;
  if (requestedSha && activeSha !== requestedSha) {
    throw new Error("The staged statement digest does not match the currently selected review.");
  }

  const candidatePortfolio = activeReview.portfolio as unknown as Record<string, unknown>;
  const holdingsList = Array.isArray(candidatePortfolio.holdings)
    ? candidatePortfolio.holdings
    : [];
  if (holdingsList.length === 0) {
    throw new Error("No reviewed holdings are available to save to your vault.");
  }

  const capturedEpoch = snapshotVaultSessionEpoch();
  const capturedReviewId = activeReview.reviewId;
  const capturedOfferId = activeReview.offerId;
  const resolvedFileName = activeReview.fileName || params.fileName?.trim() || undefined;
  const resolvedArtifactId = activeArtifact;

  const isCommitCurrent = (): boolean =>
    isVaultSessionEpochCurrent(capturedEpoch) &&
    state !== null &&
    state.phase === "review" &&
    state.userId === userId &&
    state.offerId === capturedOfferId &&
    state.reviewId === capturedReviewId &&
    (state.stagedArtifactId?.trim() || null) === activeArtifact &&
    (state.stagedContentSha256?.trim().toLowerCase() || null) === activeSha &&
    (params.reviewIsCurrent ? params.reviewIsCurrent() : true);

  const task = (async () => {
    const snapshotId = await commitStatementPortfolio({
      userId,
      vaultKey,
      vaultOwnerToken,
      portfolio: candidatePortfolio,
      fileName: resolvedFileName,
      beforeEffect: async () => {
        if (!isCommitCurrent()) {
          throw new Error("The selected statement review is no longer active. Nothing was saved.");
        }
      },
      mayPublish: isCommitCurrent,
    });

    if (!isCommitCurrent()) {
      throw new Error("The selected statement review changed before saving completed.");
    }

    try {
      const { PkmDomainResourceService } = await import("@/lib/pkm/pkm-domain-resource");
      PkmDomainResourceService.invalidateDomain(userId, "financial");
    } catch {
      // Non-fatal in minimal test environments without full resource registry.
    }

    markChatStatementSaved(userId, capturedOfferId, holdingsList.length, capturedReviewId);

    return {
      snapshotId,
      holdingsCount: holdingsList.length,
      artifactId: resolvedArtifactId,
    };
  })();

  commitInFlight = task;
  try {
    return await task;
  } finally {
    if (commitInFlight === task) {
      commitInFlight = null;
    }
  }
}

export async function startChatStatementImport(request: ImportRequest): Promise<boolean> {
  const { userId, offerId, file } = request;
  if (state?.phase === "processing") return false;
  if (state?.phase === "review" && !request.replaceReview) return false;
  releaseEpoch?.();
  const epoch = snapshotVaultSessionEpoch();
  const runId = ++activeImportRunId;
  const controller = new AbortController();
  activeAbortController = controller;
  const mayPublish = () =>
    activeImportRunId === runId && isVaultSessionEpochCurrent(epoch) && !controller.signal.aborted;
  const requireCurrent = async () => {
    if (!mayPublish()) throw new DOMException("Import session ended", "AbortError");
  };
  const update = (phase: ImportPhase, meta?: Omit<ChatStatementImportMeta, "userId" | "offerId">) => {
    if (mayPublish()) {
      publish(
        { userId, offerId, ...phase },
        meta ? { userId, offerId, ...meta } : null,
      );
    }
  };
  releaseEpoch = subscribeVaultSessionEpoch(() => {
    activeImportRunId += 1;
    controller.abort();
    releaseEpoch?.();
    releaseEpoch = undefined;
    publish(null);
  });

  const fileError = statementFileError(file);
  if (fileError) {
    update({ phase: "failed", message: fileError });
    return false;
  }
  update({ phase: "processing" }, { fileName: file.name, stageLabel: "Uploading & reading brokerage statement…" });
  request.onStarted?.();
  const deadline = setTimeout(() => controller.abort(), 6 * 60_000);
  let vaultOwnerToken = request.vaultOwnerToken;
  const formData = statementImportForm(file, userId);
  const extract = () => ApiService.importPortfolioStream({
    formData, vaultOwnerToken, signal: controller.signal,
  });
  let failureMessage = "Couldn’t process this statement. Try uploading it again.";
  try {
    let response = await extract();
    if (response.status === 401) {
      await requireCurrent();
      vaultOwnerToken = (await VaultService.getOrIssueVaultOwnerToken(userId, null, null)).token;
      await requireCurrent();
      response = await extract();
    }
    if (!response.ok) {
      if (response.status === 409) failureMessage = "Another statement is still processing. Try again when it finishes.";
      if (response.status === 413) failureMessage = MAX_STATEMENT_FILE_SIZE_MESSAGE;
      if (response.status === 422) failureMessage = "We couldn’t read this as a brokerage statement.";
      throw new Error("Statement upload rejected");
    }
    let portfolio: PortfolioData | undefined;
    let stagedArtifactId: string | null = null;
    let stagedContentSha256: string | null = null;
    await consumeCanonicalKaiStream(response, ({ event, payload }) => {
      if (!mayPublish()) return;
      if (event === "complete") {
        portfolio = readStatementImportResult(payload);
        const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
        if (typeof record?.staged_artifact_id === "string" && record.staged_artifact_id.trim()) {
          stagedArtifactId = record.staged_artifact_id.trim();
        }
        if (typeof record?.staged_content_sha256 === "string" && record.staged_content_sha256.trim()) {
          stagedContentSha256 = record.staged_content_sha256.trim();
        }
      } else if (event === "aborted" || event === "error") {
        throw new Error("Statement extraction did not complete");
      } else {
        const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
        const message = typeof record?.message === "string" && record.message.trim() ? record.message.trim() : null;
        const stage = typeof record?.stage === "string" ? record.stage.toLowerCase() : event.toLowerCase();
        const stageLabel =
          message ??
          (stage.includes("extract") || stage.includes("parse")
            ? "Extracting holdings, shares & cost basis…"
            : stage.includes("valid") || stage.includes("quality") || stage.includes("enrich")
              ? "Verifying holdings & portfolio totals…"
              : "Processing your portfolio statement…");
        update({ phase: "processing" }, { fileName: file.name, stageLabel });
      }
    }, { signal: controller.signal, idleTimeoutMs: KAI_PORTFOLIO_IMPORT_IDLE_TIMEOUT_MS, requireTerminal: true });
    clearTimeout(deadline);
    await requireCurrent();
    if (!portfolio?.holdings?.length) throw new Error("No holdings in statement");

    // Always present the same holdings review step in Chat as in the Finance tab
    // so the user can inspect and edit any extracted number before saving to Vault.
    const reviewId = ++nextReviewId;
    update(
      {
        phase: "review",
        reviewId,
        portfolio,
        fileName: file.name,
        ...(stagedArtifactId ? { stagedArtifactId } : {}),
        ...(stagedContentSha256 ? { stagedContentSha256 } : {}),
      },
      {
        reviewId,
        fileName: file.name,
        holdingsCount: portfolio.holdings.length,
        ...(stagedArtifactId ? { stagedArtifactId } : {}),
        ...(stagedContentSha256 ? { stagedContentSha256 } : {}),
      },
    );
    return true;
  } catch {
    if (mayPublish()) {
      publish({ phase: "failed", userId, offerId, message: failureMessage });
    }
    return true;
  } finally {
    if (activeAbortController === controller) activeAbortController = null;
    clearTimeout(deadline);
  }
}
