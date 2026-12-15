"use client";

import type { PortfolioData } from "@/components/kai/views/portfolio-review-view";
import { ApiService } from "@/lib/services/api-service";
import { KAI_PORTFOLIO_IMPORT_IDLE_TIMEOUT_MS } from "@/lib/services/kai-import-stream-config";
import { VaultService } from "@/lib/services/vault-service";
import { consumeCanonicalKaiStream } from "@/lib/streaming/kai-stream-client";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch, subscribeVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { commitStatementPortfolio } from "./commit-statement-portfolio";
import { MAX_STATEMENT_FILE_SIZE_MESSAGE, readStatementImportResult, statementFileError, statementImportForm } from "./statement-upload";

type ImportPhase =
  | { phase: "processing" | "saved" }
  | { phase: "failed"; message: string }
  | {
      phase: "review";
      portfolio: PortfolioData;
      fileName: string;
      stagedArtifactId?: string | null;
      stagedContentSha256?: string | null;
    };

type ImportState = ImportPhase & { userId: string; offerId: string };
export type ChatStatementImportMeta = {
  userId: string;
  offerId: string;
  fileName?: string;
  stageLabel?: string;
  holdingsCount?: number;
  stagedArtifactId?: string | null;
  reviewRequestedAt?: number;
};
type ImportRequest = {
  userId: string;
  offerId: string;
  file: File;
  vaultKey: string;
  vaultOwnerToken: string;
  onStarted?: () => void;
};

const listeners = new Set<() => void>();
let state: ImportState | null = null;
let stateMeta: ChatStatementImportMeta | null = null;
let releaseEpoch: (() => void) | undefined;
let activeAbortController: AbortController | null = null;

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

export function markChatStatementSaved(userId: string, offerId: string, holdingsCount?: number): void {
  if (state?.userId === userId && state.offerId === offerId && state.phase === "review") {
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
  publish(state, {
    userId: state.userId,
    offerId: state.offerId,
    fileName: state.fileName,
    holdingsCount: state.portfolio.holdings?.length,
    ...(state.stagedArtifactId ? { stagedArtifactId: state.stagedArtifactId } : {}),
    reviewRequestedAt: Date.now(),
  });
  return true;
}

export async function commitStagedChatStatementImport(params: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  artifactId?: string | null;
  portfolio?: Record<string, unknown> | null;
  fileName?: string | null;
  offerId?: string | null;
}): Promise<{ snapshotId?: string; holdingsCount: number; artifactId?: string | null }> {
  const { userId, vaultKey, vaultOwnerToken } = params;
  if (!userId || !vaultKey || !vaultOwnerToken) {
    throw new Error("Unlock your vault before saving this portfolio.");
  }

  const requestedArtifact = params.artifactId?.trim() || null;
  const activeReview =
    state && state.userId === userId && state.phase === "review" ? state : null;
  const reviewMatchesArtifact =
    activeReview !== null &&
    (!requestedArtifact ||
      !activeReview.stagedArtifactId ||
      activeReview.stagedArtifactId === requestedArtifact);

  const explicitPortfolio =
    params.portfolio &&
    typeof params.portfolio === "object" &&
    Array.isArray((params.portfolio as { holdings?: unknown[] }).holdings) &&
    ((params.portfolio as { holdings: unknown[] }).holdings.length > 0)
      ? params.portfolio
      : null;

  const candidatePortfolio = reviewMatchesArtifact
    ? (activeReview.portfolio as unknown as Record<string, unknown>)
    : explicitPortfolio;

  if (!candidatePortfolio) {
    if (activeReview && requestedArtifact && !reviewMatchesArtifact) {
      throw new Error("The staged statement no longer matches the pending review.");
    }
    throw new Error("No staged brokerage statement is ready to save to your vault.");
  }

  const holdingsList = Array.isArray(candidatePortfolio.holdings)
    ? candidatePortfolio.holdings
    : [];
  const resolvedFileName =
    (reviewMatchesArtifact ? activeReview.fileName : null) ||
    params.fileName?.trim() ||
    undefined;
  const resolvedArtifactId =
    requestedArtifact || (reviewMatchesArtifact ? activeReview.stagedArtifactId ?? null : null);

  const snapshotId = await commitStatementPortfolio({
    userId,
    vaultKey,
    vaultOwnerToken,
    portfolio: candidatePortfolio,
    fileName: resolvedFileName,
  });

  try {
    const { PkmDomainResourceService } = await import("@/lib/pkm/pkm-domain-resource");
    PkmDomainResourceService.invalidateDomain(userId, "financial");
  } catch {
    // Non-fatal in minimal test environments without full resource registry.
  }

  const offerIdToMark =
    params.offerId?.trim() || (reviewMatchesArtifact ? activeReview.offerId : null);
  if (offerIdToMark) {
    markChatStatementSaved(userId, offerIdToMark, holdingsList.length);
  }

  return {
    snapshotId,
    holdingsCount: holdingsList.length,
    artifactId: resolvedArtifactId,
  };
}

export async function startChatStatementImport(request: ImportRequest): Promise<boolean> {
  const { userId, offerId, file } = request;
  if (isChatStatementImportBusy()) return false;
  releaseEpoch?.();
  const epoch = snapshotVaultSessionEpoch();
  const controller = new AbortController();
  activeAbortController = controller;
  const mayPublish = () => isVaultSessionEpochCurrent(epoch) && !controller.signal.aborted;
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
    update(
      {
        phase: "review",
        portfolio,
        fileName: file.name,
        ...(stagedArtifactId ? { stagedArtifactId } : {}),
        ...(stagedContentSha256 ? { stagedContentSha256 } : {}),
      },
      {
        fileName: file.name,
        holdingsCount: portfolio.holdings.length,
        ...(stagedArtifactId ? { stagedArtifactId } : {}),
      },
    );
    return true;
  } catch {
    if (isVaultSessionEpochCurrent(epoch) && !controller.signal.aborted) {
      publish({ phase: "failed", userId, offerId, message: failureMessage });
    }
    return true;
  } finally {
    if (activeAbortController === controller) activeAbortController = null;
    clearTimeout(deadline);
  }
}
