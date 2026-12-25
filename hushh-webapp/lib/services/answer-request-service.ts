/**
 * Client for the paid-answer lane: ask a connected person's private agent a
 * question, then pay for the answer once they approve the scopes and price.
 *
 * Browser calls use the same-origin One API proxy with a Firebase bearer.
 * Stripe webhook settlement remains a separate signed provider boundary.
 *
 * Responses are validated here rather than trusted. A paid flow that renders
 * an unvalidated `status` would let a malformed response look like a settled
 * payment.
 */

import { dispatchConsentStateChanged } from "@/lib/consent/consent-events";
import { ApiService } from "@/lib/services/api-service";
import { AuthService } from "@/lib/services/auth-service";
import { AnswerPayoutService } from "./answer-payout-service";
import { AnswerPreparationError } from "@/lib/answers/answer-preparation-error";
import { snapshotValidatedAuthSessionPrincipal, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { snapshotVaultSessionEpoch, isVaultSessionEpochCurrent } from "@/lib/vault/session-epoch";
import { ownerContentIsPrivate } from "./private-agent-specialist-chat";

const REQUEST_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MIN_ANSWER_PRICE_CENTS = 100;
export const MAX_ANSWER_PRICE_CENTS = 50_000;

export class AnswerRequestAlreadyPendingError extends Error {
  readonly code = "ANSWER_REQUEST_ALREADY_PENDING";
  constructor() {
    super("This request is already waiting for a response.");
    this.name = "AnswerRequestAlreadyPendingError";
  }
}

export const ANSWER_REQUEST_HELPER =
  "They approve the question, the exact information it uses, and the price before you pay.";

export interface AnswerProcessingRuntime {
  version: 1;
  provider: "gemini" | "azure_openai" | "openai";
  model: string;
  mode: "private" | "shared";
  fingerprint: string;
}

export function answerProcessorLabel(runtime: AnswerProcessingRuntime): string {
  const provider = { gemini: "Google Gemini", azure_openai: "Azure OpenAI", openai: "OpenAI" }[runtime.provider];
  return `${provider} · ${runtime.model}`;
}

function processingRuntime(value: unknown): AnswerProcessingRuntime {
  const runtime = value as AnswerProcessingRuntime | null;
  if (!runtime || Object.keys(runtime).sort().join() !== "fingerprint,mode,model,provider,version" || runtime.version !== 1 ||
      !["gemini", "azure_openai", "openai"].includes(runtime.provider) || !["private", "shared"].includes(runtime.mode) ||
      typeof runtime.model !== "string" || !/^[A-Za-z0-9._:/-]{1,128}$/.test(runtime.model) ||
      typeof runtime.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(runtime.fingerprint))
    throw new AnswerPreparationError("Could not verify the connected model. Update your agent or try again.");
  return runtime;
}

export type AnswerRequestStatus =
  | "awaiting_owner_engagement"
  | "pending_resolution"
  | "awaiting_owner"
  | "approved"
  | "declined"
  | "answering"
  | "answered"
  | "not_found"
  | "revoked"
  | "expired"
  | "cancelled";

export type AnswerNegotiationState =
  | "none"
  | "proposed"
  | "countered_by_owner"
  | "countered_by_requester"
  | "accepted"
  | "declined";

export interface AnswerNegotiationTurn {
  round: number;
  actor: "owner" | "requester";
  action?: "accepted";
  amountCents: number;
  note?: string | null;
  at: string;
}

export interface AnswerEscrowQuote {
  requestId: string;
  requestStatus: AnswerRequestStatus;
  currencyLabel: string;
  amountCoins: number;
  amountUsd: string;
  availableWalletCoins: number;
  walletFundedCoins: number;
  stripeShortfallCents: number;
  stripeShortfallUsd: string;
  fullyCoveredByWallet: boolean;
  requiresStripeCheckout: boolean;
  stripeMode?: "test" | "live";
}

export interface AnswerEscrowPayResult {
  requestId: string;
  status: AnswerRequestStatus;
  paid: boolean;
  currencyLabel: string;
  amountCoins: number;
  escrowId: string;
  escrowStatus: string;
}

export const HUSSH_COIN_LABEL = "hussh Coin";
export const HUSSH_COIN_PLURAL_LABEL = "hussh Coins";

export function formatHusshCoinAmount(coins: number): string {
  const safe = Math.max(0, Math.round(Number(coins || 0)));
  const unit = safe === 1 ? HUSSH_COIN_LABEL : HUSSH_COIN_PLURAL_LABEL;
  return `${safe.toLocaleString()} ${unit} ($${(safe / 100).toFixed(2)})`;
}

export type AnswerEngagementMode = "immediate" | "owner_deferred";
export type AnswerFormatPreference = "pdf" | "structured" | "either";
export type AnswerDeliverySourceKind = "pkm_answer" | "vault_blob" | "unified_reply";

export interface OpenEndedVaultBlobRef {
  fileId: string;
  fileName: string;
  sha256: string;
  bytes: number;
  institution?: string | null;
  scopeLabel?: string;
}

export interface RecipientPublicKeyInfo {
  keyId: string;
  publicKeyJwk: JsonWebKey;
  algorithm?: string | null;
}

export interface DeliveredAnswerEnvelope {
  recipientKeyId: string;
  ciphertext: string;
  iv: string;
  senderEphemeralPublicKeyJwk: JsonWebKey;
  algorithm: string;
  sourceRevisions?: Record<string, unknown>;
  hasContent?: boolean;
  sourceKind?: AnswerDeliverySourceKind;
  vaultBlobRef?: OpenEndedVaultBlobRef | null;
}

export type AnswerOrderStatus =
  "awaiting_payment" | "checkout_open" | "paid" | "refunded" | "expired";

export interface AnswerRequestTerms {
  question: string;
  /** Optional ISO dates; a supplied range must be complete. */
  periodStart?: string | null;
  periodEnd?: string | null;
  /** owner_deferred holds arrival at 0 LLM tokens until the owner taps Check with One. */
  engagementMode?: AnswerEngagementMode;
  formatPreference?: AnswerFormatPreference;
  offeredAmountCents?: number;
  remindMonthly?: boolean;
}

/**
 * The lane's rollout gates, read once per surface.
 *
 * Independent on purpose: `payments` false with `requests` true is the
 * supported state where questions are accepted and nothing can be charged.
 */
export interface AnswerLaneGates {
  requests: boolean;
  payments: boolean;
  /** Payout setup reachability; its own Connect-mode rule, not `payments`. */
  payouts: boolean;
}

export interface AnswerPaymentView {
  requestStatus: AnswerRequestStatus;
  orderStatus: AnswerOrderStatus | null;
  amountCents: number | null;
  currency: "usd";
  checkoutUrl: string | null;
  paidAt: string | null;
  refundedAt: string | null;
  refundReason: string | null;
  preparationStatus: "preparing" | "ready" | "empty" | "retry_required";
  reconciliationRequired: boolean;
  /** Quoted BEFORE checkout: the answer is produced on the owner's device. */
  fulfilment: "owner_device";
  answerDeadlineAt: string | null;
  answerDeadlineHours: number;
}

export interface AnswerRequestCoverage {
  included: { scope: string; label: string | null }[];
  notIncluded: { scope: string; label: string | null }[];
}

export interface AnswerRequestState {
  role: string;
  requestStatus: string;
  question: string;
  /** Present only after the owner fixes the priced scope set. No values or absence claim. */
  coverage?: AnswerRequestCoverage;
  answerSourceKind?: AnswerDeliverySourceKind;
  engagementMode?: AnswerEngagementMode;
  formatPreference?: AnswerFormatPreference;
  remindMonthly?: boolean;
  amountCents?: number | null;
  offeredAmountCents?: number | null;
  agreedAmountCents?: number | null;
  negotiationState?: AnswerNegotiationState;
  negotiationRound?: number;
  negotiationHistory?: AnswerNegotiationTurn[];
  escrowId?: string | null;
  steeringPrompt?: string | null;
  linkedBrowserTaskId?: string | null;
  notFoundReason?: string | null;
  revokedAt?: string | null;
  disposedAt?: string | null;
  disposed?: boolean;
  revocationReason?: string | null;
  createdAt?: string | null;
  expiresAt?: string | null;
  answeredAt?: string | null;
  cancelledAt?: string | null;
  declinedAt?: string | null;
  ownerDisplayName?: string | null;
  requesterDisplayName?: string | null;
  currencyLabel?: string;
  /** Participant-scoped receiving readiness; never contains a key or PKM value. */
  requesterKeyReady?: boolean;
  deliveryRecipientKeyId?: string | null;
  deliveryRecipientKeyActive?: boolean;
  /** Server-verified: content is staged for the approved terms and an active receiving key. */
  answerPrepared?: boolean;
  fileGrant?: FileGrantSummary | null;
}

const CHECKOUT_HOSTS = new Set(["checkout.stripe.com", "checkout.stripe.dev"]);

export function isValidAnswerPriceCents(value: unknown): boolean {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_ANSWER_PRICE_CENTS &&
    value <= MAX_ANSWER_PRICE_CENTS &&
    value % 100 === 0
  );
}

/** A period is either absent entirely or complete and correctly ordered. */
export function validAnswerPeriod(
  start?: string | null,
  end?: string | null,
): boolean {
  const absent = (value: unknown) => value == null || value === "";
  if (absent(start) && absent(end)) return true;
  if (!start || !end) return false;
  const isoDate = (value: string) => {
    if (typeof value !== "string" || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value))
      return false;
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };
  return isoDate(start) && isoDate(end) && start <= end;
}

export function validAnswerRequest(terms: AnswerRequestTerms): boolean {
  const question = terms.question.trim();
  return (
    question.length >= 8 &&
    question.length <= 2000 &&
    validAnswerPeriod(terms.periodStart, terms.periodEnd)
  );
}

function requestPath(requestId: string): string {
  if (!REQUEST_UUID.test(requestId)) throw new Error("Invalid request ID");
  return `/api/one/answer-requests/${requestId}`;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const value: unknown = await response.json();
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid response");
  }
  return value as Record<string, unknown>;
}

/** An expired request says so: "try again" would send the person in a circle. */
async function refusedAction(response: Response, fallback: string): Promise<Error> {
  if (response.status !== 409) return new Error(fallback);
  const body = await readJson(response).catch(() => null);
  const detail = body?.detail as { code?: unknown } | null | undefined;
  return new Error(
    detail?.code === "ANSWER_REQUEST_EXPIRED"
      ? "This request has expired. A new request is needed."
      : fallback,
  );
}

/** A question awaiting this owner's review, with the scopes validation allowed. */
export interface PendingAnswerRequest {
  requestId: string;
  requesterUserId: string;
  requesterDisplayName?: string;
  question: string;
  status?: AnswerRequestStatus;
  engagementMode?: AnswerEngagementMode;
  formatPreference?: AnswerFormatPreference;
  offeredAmountCents?: number | null;
  agreedAmountCents?: number | null;
  negotiationState?: AnswerNegotiationState;
  negotiationRound?: number;
  negotiationHistory?: AnswerNegotiationTurn[];
  escrowId?: string | null;
  steeringPrompt?: string | null;
  linkedBrowserTaskId?: string | null;
  notFoundReason?: string | null;
  revokedAt?: string | null;
  disposedAt?: string | null;
  disposed?: boolean;
  revocationReason?: string | null;
  createdAt?: string | null;
  expiresAt?: string | null;
  answeredAt?: string | null;
  cancelledAt?: string | null;
  declinedAt?: string | null;
  ownerDisplayName?: string | null;
  currencyLabel?: string;
  remindMonthly?: boolean;
  vaultBlobRef?: OpenEndedVaultBlobRef | null;
  fileGrant?: FileGrantSummary | null;
  institutionName?: string;
  recipientKey?: RecipientPublicKeyInfo | null;
  arrivalSurface?: unknown;
  periodStart: string | null;
  periodEnd: string | null;
  /** 'skipped' means the semantic resolver did not run; the owner picks by hand. */
  resolutionMode: "agent" | "skipped" | null;
  resolutionSkippedReason: string | null;
  proposedScopes: { scope: string; label: string | null }[];
}

export interface EngageAnswerRequestResult {
  accepted: boolean;
  requestId: string;
  status: AnswerRequestStatus;
  institutionName?: string;
  recipientKey?: RecipientPublicKeyInfo | null;
  fulfillmentSurface?: unknown;
}

export type FileGrantMode = "snapshot" | "live";

export interface FileGrantSummary {
  grantId: string;
  requestId: string;
  ownerUserId: string;
  recipientUserId: string;
  sourceFileId?: string | null;
  mode: FileGrantMode;
  currentRevision: number;
  currentObjectId?: string | null;
  currentSha256?: string | null;
  currentFileName?: string | null;
  currentBytes?: number | null;
  dekEpoch: number;
  needsDekRotation: boolean;
  status: "active" | "revoked" | "expired";
  expiresAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  revokedAt?: string | null;
}

export interface OwnerLiveFileGrant extends FileGrantSummary {
  recipientKey?: RecipientPublicKeyInfo | null;
}

export interface SharedCipherCapabilities {
  sharedCipherEnabled: boolean;
  liveFileGrantsEnabled: boolean;
  maxFileBytes: number;
  ownerQuotaBytes: number;
  maxRecipientsPerObject: number;
}

export interface UploadedSharedCipherObject {
  objectId: string;
  sha256: string;
  plaintextBytes: number;
  ciphertextBytes: number;
  mimeType: string;
  state: string;
  stagingExpiresAt: string;
  expiresAt: string;
  quotaUsedBytes: number;
  quotaLimitBytes: number;
}

export interface VaultBlobReleaseResult {
  requestId: string;
  status: AnswerRequestStatus;
  amountCents: number;
  termsDigest: string;
  vaultBlobRef: OpenEndedVaultBlobRef;
  sharedObjectId?: string | null;
  sharedObjectRefCount?: number | null;
  fileGrant?: FileGrantSummary | null;
  remindMonthly: boolean;
  monthlyReminderPrompt: string | null;
}

/** One approved preparation or historical paid recovery for the owner's device. */
export interface AnswerableWork {
  requestId: string;
  question: string;
  periodStart: string | null;
  periodEnd: string | null;
  approvedScopes: string[];
  scopeLabels: Record<string, string>;
  answerDeadlineAt: string | null;
  requesterUserId: string;
  /** The requester's published ECDH key, so the device can seal in one pass. */
  recipientKey: {
    keyId: string;
    publicKeyJwk: JsonWebKey;
    algorithm?: string | null;
  };
  /**
   * The owner's own public identity, as the requester already sees it on the
   * profile. Carried so the answer's memory document is a record of a person
   * rather than a bag of fields.
   */
  ownerIdentity?: {
    displayName?: string | null;
    email?: string | null;
    photoUrl?: string | null;
  } | null;
}

export class AnswerRequestService {
  /**
   * The lane's two independent gates.
   *
   * `requests` admits the question form and the owner's review; `payments`
   * admits checkout. They are separate because asking a connected person a
   * question moves no money: a deployment with payments still paused can
   * take questions, and reading one flag for both is what previously hid the
   * form behind the paywall.
   *
   * Throws rather than returning all-false on a transport or HTTP failure.
   * "We could not ask" and "the answer was no" need different words on
   * screen, and collapsing them told people a feature was switched off when
   * their connection had simply dropped. Both gates still fail closed: an
   * absent or non-boolean field is `false`, so an older backend that reports
   * only `enabled` never reads as permission.
   */
  static async gates(firebaseIdToken: string): Promise<AnswerLaneGates> {
    if (!firebaseIdToken) throw new Error("Sign in to send this request.");
    const response = await ApiService.apiFetch(
      "/api/one/answer-requests/availability",
      {
        method: "GET",
        cache: "no-store",
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
      },
    );
    if (!response.ok) throw new Error("Could not check whether this can be sent.");
    const value = await readJson(response);
    return {
      requests: value.requests === true,
      payments: value.payments === true,
      payouts: value.payouts === true,
    };
  }

  static payoutAccount = AnswerPayoutService.account;
  static payoutLink = AnswerPayoutService.link;
  static payoutOnboarding = AnswerPayoutService.onboarding;

  /** Questions awaiting owner review (plus recent settled owner-deferred items when `includeSettled` is true). */
  static async inbox(
    firebaseIdToken: string,
    options?: { includeSettled?: boolean; settledLimit?: number },
  ): Promise<PendingAnswerRequest[]> {
    if (!firebaseIdToken) return [];
    const params = new URLSearchParams();
    if (options?.includeSettled) {
      params.set("include_settled", "true");
      if (typeof options.settledLimit === "number" && options.settledLimit > 0) {
        params.set("settled_limit", String(Math.min(50, Math.round(options.settledLimit))));
      }
    }
    const qs = params.toString();
    const response = await ApiService.apiFetch(
      qs ? `/api/one/answer-requests/inbox?${qs}` : "/api/one/answer-requests/inbox",
      {
        method: "GET",
        cache: "no-store",
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
      },
    );
    if (!response.ok) throw new Error("Could not load requests");
    const value = await readJson(response);
    return (
      Array.isArray(value.requests) ? value.requests : []
    ) as PendingAnswerRequest[];
  }

  static async state(
    token: string,
    requestId: string,
  ): Promise<AnswerRequestState> {
    const response = await ApiService.apiFetch(
      `${requestPath(requestId)}/state`,
      { cache: "no-store", headers: { Authorization: `Bearer ${token}` } },
    );
    if (!response.ok) throw new Error("Request unavailable");
    const value = await readJson(response);
    if (typeof value.role !== "string" || typeof value.requestStatus !== "string" || typeof value.question !== "string")
      throw new Error("Invalid request response");
    if ((value.requesterKeyReady !== undefined && typeof value.requesterKeyReady !== "boolean") ||
        (value.answerPrepared !== undefined && typeof value.answerPrepared !== "boolean") ||
        (value.deliveryRecipientKeyActive !== undefined && typeof value.deliveryRecipientKeyActive !== "boolean") ||
        (value.deliveryRecipientKeyId !== undefined && value.deliveryRecipientKeyId !== null &&
          (typeof value.deliveryRecipientKeyId !== "string" || !value.deliveryRecipientKeyId || value.deliveryRecipientKeyId.length > 256)))
      throw new Error("Invalid secure receiving status");
    if (value.coverage !== undefined) {
      const coverage = value.coverage as Partial<AnswerRequestCoverage> | null;
      const validRows = (rows: unknown): rows is AnswerRequestCoverage["included"] =>
        Array.isArray(rows) && rows.length <= 12 && rows.every(row =>
          row && typeof row === "object" && typeof row.scope === "string" &&
          /^attr\.[a-z0-9_]+(?:\.[a-z0-9_*]+)+$/.test(row.scope) &&
          (row.label === null || typeof row.label === "string" && row.label.length <= 160));
      if (!coverage || !validRows(coverage.included) || !validRows(coverage.notIncluded))
        throw new Error("Invalid request coverage");
    }
    return value as unknown as AnswerRequestState;
  }

  static async retryResolution(token: string, requestId: string): Promise<void> {
    const response = await ApiService.apiFetch(`${requestPath(requestId)}/resolve`, {
      method: "POST", cache: "no-store", headers: { Authorization: `Bearer ${token}` },
    });
    if (!response.ok) throw new Error("This question could not be matched. Try again.");
  }

  /** Approve the exact question, the exact scopes and a whole-dollar price. */
  static async approve(
    firebaseIdToken: string,
    requestId: string,
    scopes: string[],
    amountCents: number,
    modelProcessingConsent: boolean,
    processingRuntime?: AnswerProcessingRuntime,
  ): Promise<{ termsDigest: string }> {
    if (!firebaseIdToken) throw new Error("Sign in to approve");
    if (!modelProcessingConsent)
      throw new Error("Agree to model processing for this question.");
    if (!scopes.length) throw new Error("Choose the information to share");
    if (!isValidAnswerPriceCents(amountCents))
      throw new Error("Choose a whole-dollar price");
    const response = await ApiService.apiFetch(
      `${requestPath(requestId)}/approve`,
      {
        method: "POST",
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${firebaseIdToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ scopes, amountCents, modelProcessingConsent, ...(processingRuntime ? { processingRuntime } : {}) }),
      },
    );
    if (!response.ok) throw await refusedAction(response, "This request could not be approved");
    const value = await readJson(response);
    dispatchConsentStateChanged({ requestId: `answer_request:${requestId}` });
    return { termsDigest: String(value.termsDigest || "") };
  }

  /** Provider/model metadata from the same runtime that will prepare this answer. */
  static async runtime(firebaseIdToken: string): Promise<AnswerProcessingRuntime> {
    const principal = snapshotValidatedAuthSessionPrincipal();
    const epoch = snapshotVaultSessionEpoch();
    const current = () => Boolean(principal && isValidatedAuthSessionOwnerCurrent(principal) && AuthService.getCurrentUser()?.uid === principal.firebaseUid && isVaultSessionEpochCurrent(epoch));
    if (!firebaseIdToken || !current()) throw new AnswerPreparationError("Sign in and unlock to check the connected model.");
    const privateOwner = await ownerContentIsPrivate();
    if (!current()) throw new AnswerPreparationError("Your account changed.");
    const response = privateOwner
      ? await ApiService.ownerPodRequest("ai-selection", { method: "GET", cache: "no-store" }, false, undefined, undefined, current)
      : await ApiService.apiFetch("/api/one/answer-requests/runtime", { cache: "no-store", headers: { Authorization: `Bearer ${firebaseIdToken}` }, isEffectCurrent: current });
    const body = await readJson(response);
    if (!response.ok || !current()) throw new AnswerPreparationError("Could not verify the connected model.");
    const result = processingRuntime(privateOwner ? body.answerRuntime : body.processingRuntime);
    if (result.mode !== (privateOwner ? "private" : "shared")) throw new AnswerPreparationError("Your agent hosting changed. Review this question again.");
    return result;
  }

  static async decline(
    firebaseIdToken: string,
    requestId: string,
  ): Promise<void> {
    if (!firebaseIdToken) throw new Error("Sign in to decline");
    const response = await ApiService.apiFetch(
      `${requestPath(requestId)}/decline`,
      {
        method: "POST",
        cache: "no-store",
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
      },
    );
    if (!response.ok) throw new Error("This request could not be declined");
  }

  /** The requester withdraws before delivery; a paid request refunds in full. */
  static async cancel(
    firebaseIdToken: string,
    requestId: string,
  ): Promise<{ cancelled: boolean; requestStatus?: string; cancelledAt?: string | null }> {
    if (!firebaseIdToken) throw new Error("Sign in to cancel");
    const response = await ApiService.apiFetch(
      `${requestPath(requestId)}/cancel`,
      {
        method: "POST",
        cache: "no-store",
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
      },
    );
    if (!response.ok) throw new Error("This request could not be cancelled");
    const payload = await response.json().catch(() => null) as {
      cancelled?: boolean;
      requestStatus?: string;
      cancelledAt?: string | null;
    } | null;
    return {
      cancelled: payload?.cancelled !== false,
      requestStatus: payload?.requestStatus ?? "cancelled",
      cancelledAt: payload?.cancelledAt ?? null,
    };
  }

  /** Preparation and paid recovery awaiting this owner's device. Scope handles only. */
  static async answerable(firebaseIdToken: string): Promise<AnswerableWork[]> {
    if (!firebaseIdToken) return [];
    const response = await ApiService.apiFetch(
      "/api/one/answer-requests/answerable",
      {
        method: "GET",
        cache: "no-store",
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
      },
    );
    if (!response.ok) throw new Error("Could not load pending answers");
    const value = await readJson(response);
    const rows = Array.isArray(value.requests) ? value.requests : [];
    // Refuse a row without a usable recipient key rather than attempting to
    // seal against nothing.
    return rows.filter(
      (row: AnswerableWork) =>
        row?.recipientKey?.keyId &&
        row?.recipientKey?.publicKeyJwk &&
        Array.isArray(row.approvedScopes),
    ) as AnswerableWork[];
  }

  /**
   * Have the answer written from the projection this device just built.
   *
   * The projection is the approved scopes and dates only, and nothing is
   * persisted server-side. A successful model answer carries a request-bound
   * composition receipt for staging; a model failure remains retryable.
   */
  static async compose(
    firebaseIdToken: string,
    requestId: string,
    projection: {
      memory: string;
      values: Record<string, unknown>;
      sourceFreshness?: import("@/lib/pkm/memory-scope-retrieval").ApprovedMemoryRetrieval["sourceFreshness"];
    },
  ): Promise<{
    answerMode: "agent" | "projection";
    answer: string | null;
    covers?: string[];
    gaps?: string[];
    compositionReceipt?: string;
  }> {
    if (!firebaseIdToken) throw new Error("Sign in to compose this answer");
    const principal = snapshotValidatedAuthSessionPrincipal();
    const epoch = snapshotVaultSessionEpoch();
    const current = () => Boolean(principal && isValidatedAuthSessionOwnerCurrent(principal) && AuthService.getCurrentUser()?.uid === principal.firebaseUid && isVaultSessionEpochCurrent(epoch));
    if (!current()) throw new AnswerPreparationError("Unlock your memory to prepare this answer.");
    const privateOwner = await ownerContentIsPrivate();
    if (!current()) throw new AnswerPreparationError("Your account or memory changed. Preparation stopped.");
    const init = {
        method: "POST",
        cache: "no-store" as const,
        authRefreshRetry: "never" as const,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(privateOwner ? { requestId, projection } : { projection }),
    };
    let response: Response;
    try {
      response = privateOwner
        ? await ApiService.ownerPodRequest("answers/compose", init, false, undefined, undefined, current)
        : await ApiService.apiFetch(`${requestPath(requestId)}/compose`, {
            ...init, headers: { ...init.headers, Authorization: `Bearer ${firebaseIdToken}` },
            isEffectCurrent: current, authRefreshRetry: "never",
          });
    } catch {
      throw new AnswerPreparationError("Preparation was not confirmed. Check the question before trying again.");
    }
    if (!current()) throw new AnswerPreparationError("Your account or memory changed. Preparation stopped.");
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      if (body?.detail?.code === "ANSWER_PROCESSOR_APPROVAL_REQUIRED" || body?.detail?.code === "ANSWER_RUNTIME_CHANGED")
        throw new AnswerPreparationError("This request needs fresh model consent. Ask the requester to send a new question.");
      if (privateOwner && response.status === 404)
        throw new AnswerPreparationError("Update your private agent to prepare paid answers.");
      throw new AnswerPreparationError("Preparation was not confirmed. Check the question before trying again.");
    }
    try {
      const value = await readJson(response);
      if (!current()) throw new AnswerPreparationError("Your account or memory changed. Preparation stopped.");
      if (value.answerMode !== "agent" || typeof value.answer !== "string" || !value.answer.trim() ||
          !Array.isArray(value.gaps) || value.gaps.length !== 0 ||
          !Array.isArray(value.covers) || !value.covers.every((item: unknown) => typeof item === "string") ||
          typeof value.compositionReceipt !== "string" || !value.compositionReceipt.trim())
        throw new AnswerPreparationError("An answer was not prepared. Check this question before trying again.");
      return {
        answerMode: "agent", answer: value.answer,
        compositionReceipt: value.compositionReceipt, covers: value.covers as string[], gaps: [],
      };
    } catch (error) {
      if (error instanceof AnswerPreparationError) throw error;
      throw new AnswerPreparationError("Preparation was not confirmed. Check the question before trying again.");
    }
  }

  /** Post the sealed answer. Ciphertext only; the server cannot read it. */
  static async deliver(
    firebaseIdToken: string,
    requestId: string,
    body: { envelope: unknown; sourceRevisions?: unknown; hasContent: boolean; compositionReceipt?: string },
  ): Promise<void> {
    if (!firebaseIdToken) throw new Error("Sign in to deliver this answer");
    try {
      const response = await ApiService.apiFetch(
        `${requestPath(requestId)}/deliver`,
        {
          method: "POST", cache: "no-store", authRefreshRetry: "never",
          headers: { Authorization: `Bearer ${firebaseIdToken}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (!response.ok) throw new Error("Unconfirmed delivery");
    } catch {
      throw new AnswerPreparationError("Delivery was not confirmed. Refresh this question before trying again.");
    }
    dispatchConsentStateChanged({ requestId: `answer_request:${requestId}` });
  }

  /** Submit a question. An unchanged retry can reuse the existing request id. */
  static async create(
    firebaseIdToken: string,
    personRef: string,
    terms: AnswerRequestTerms,
    options?: { clientRequestId: string; isEffectCurrent?: () => boolean; preventPendingDuplicate?: boolean },
  ): Promise<{ requestId: string }> {
    if (!firebaseIdToken) throw new Error("Sign in to send this request");
    if (!validAnswerRequest(terms))
      throw new Error("Check the request details");
    const response = await ApiService.apiFetch("/api/one/answer-requests", {
      isEffectCurrent: options?.isEffectCurrent,
      method: "POST",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...(options ? { clientRequestId: options.clientRequestId } : {}),
        ...(options?.preventPendingDuplicate === true ? { preventPendingDuplicate: true } : {}),
        personRef,
        question: terms.question.trim(),
        periodStart: terms.periodStart,
        periodEnd: terms.periodEnd,
        ...(terms.engagementMode ? { engagementMode: terms.engagementMode } : {}),
        ...(terms.formatPreference ? { formatPreference: terms.formatPreference } : {}),
        ...(typeof terms.offeredAmountCents === "number"
          ? { offeredAmountCents: Math.max(0, Math.round(terms.offeredAmountCents)) }
          : {}),
        ...(typeof terms.remindMonthly === "boolean"
          ? { remindMonthly: terms.remindMonthly }
          : {}),
      }),
    });
    if (!response.ok) {
      const code = response.status;
      if (code === 403)
        throw new Error("You need an active connection with this person.");
      if (code === 422) throw new Error("Check the request details.");
      if (code === 409 && options?.preventPendingDuplicate === true) {
        const body = await readJson(response);
        if (body.detail && typeof body.detail === "object" &&
            (body.detail as Record<string, unknown>).code === "ANSWER_REQUEST_ALREADY_PENDING") {
          throw new AnswerRequestAlreadyPendingError();
        }
        throw new Error("The request choices changed. Close this form and try again.");
      }
      throw new Error("This request could not be sent. Try again.");
    }
    const value = await readJson(response);
    const requestId = String(value.requestId || "");
    if (!REQUEST_UUID.test(requestId)) throw new Error("Invalid response");
    dispatchConsentStateChanged({ requestId: `answer_request:${requestId}` });
    return { requestId };
  }

  /** Owner explicitly taps Check with One to unlock intelligence on a 0-token arrival. */
  static async engage(
    firebaseIdToken: string,
    requestId: string,
    options?: {
      requesterName?: string;
      institutionName?: string;
      steeringPrompt?: string;
    },
  ): Promise<EngageAnswerRequestResult> {
    if (!firebaseIdToken) throw new Error("Sign in to review this request");
    const response = await ApiService.apiFetch(`${requestPath(requestId)}/engage`, {
      method: "POST",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...(options?.requesterName ? { requesterName: options.requesterName } : {}),
        ...(options?.institutionName ? { institutionName: options.institutionName } : {}),
        ...(options?.steeringPrompt?.trim()
          ? { steeringPrompt: options.steeringPrompt.trim().slice(0, 1000) }
          : {}),
      }),
    });
    if (!response.ok) {
      throw await refusedAction(response, "Could not start fulfillment review. Please retry.");
    }
    const value = await readJson(response);
    dispatchConsentStateChanged({ requestId: `answer_request:${requestId}` });
    return {
      accepted: value.accepted === true,
      requestId: String(value.requestId || requestId),
      status: String(value.status || "pending_resolution") as AnswerRequestStatus,
      institutionName:
        typeof value.institutionName === "string" ? value.institutionName : undefined,
      recipientKey:
        value.recipientKey && typeof value.recipientKey === "object"
          ? (value.recipientKey as RecipientPublicKeyInfo)
          : null,
      fulfillmentSurface: value.fulfillmentSurface,
    };
  }

  /** Read unified Shared Ciphertext Object Store availability & size limits (fails closed). */
  static async sharedCipherCapabilities(
    firebaseIdToken: string,
  ): Promise<SharedCipherCapabilities> {
    const fallback: SharedCipherCapabilities = {
      sharedCipherEnabled: false,
      liveFileGrantsEnabled: false,
      maxFileBytes: 12 * 1024 * 1024,
      ownerQuotaBytes: 250 * 1024 * 1024,
      maxRecipientsPerObject: 50,
    };
    if (!firebaseIdToken) return fallback;
    try {
      const response = await ApiService.apiFetch("/api/one/answer-requests/availability", {
        method: "GET",
        cache: "no-store",
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
      });
      if (!response.ok) return fallback;
      const value = await readJson(response);
      const enabled = value.sharedCipherEnabled === true;
      const liveGrants = value.liveFileGrantsEnabled === true;
      const maxFileBytes =
        typeof value.maxFileBytes === "number" && value.maxFileBytes > 0
          ? value.maxFileBytes
          : enabled
            ? 25 * 1024 * 1024
            : fallback.maxFileBytes;
      return {
        sharedCipherEnabled: enabled,
        liveFileGrantsEnabled: liveGrants,
        maxFileBytes,
        ownerQuotaBytes:
          typeof value.ownerQuotaBytes === "number" && value.ownerQuotaBytes > 0
            ? value.ownerQuotaBytes
            : fallback.ownerQuotaBytes,
        maxRecipientsPerObject:
          typeof value.maxRecipientsPerObject === "number" && value.maxRecipientsPerObject > 0
            ? value.maxRecipientsPerObject
            : fallback.maxRecipientsPerObject,
      };
    } catch {
      return fallback;
    }
  }

  /** Upload raw client-encrypted binary ciphertext (`AES-256-GCM`) into the staging object store. */
  static async uploadSharedCipherObject(
    firebaseIdToken: string,
    params: {
      ciphertext: Uint8Array;
      sha256: string;
      plaintextBytes: number;
      mimeType?: string | null;
      ttlSeconds?: number;
    },
  ): Promise<UploadedSharedCipherObject> {
    if (!firebaseIdToken) throw new Error("Sign in to upload an encrypted file.");
    const headers: Record<string, string> = {
      Authorization: `Bearer ${firebaseIdToken}`,
      "Content-Type": "application/octet-stream",
      "X-Cipher-Sha256": params.sha256,
      "X-Cipher-Plaintext-Bytes": String(params.plaintextBytes),
    };
    if (params.mimeType) headers["X-Cipher-Mime-Type"] = params.mimeType;
    if (typeof params.ttlSeconds === "number" && params.ttlSeconds > 0) {
      headers["X-Cipher-Ttl-Seconds"] = String(Math.round(params.ttlSeconds));
    }
    const rawBody = params.ciphertext.buffer.slice(
      params.ciphertext.byteOffset,
      params.ciphertext.byteOffset + params.ciphertext.byteLength,
    ) as ArrayBuffer;
    const response = await ApiService.apiFetch("/api/one/answer-requests/shared-objects", {
      method: "POST",
      cache: "no-store",
      headers,
      body: rawBody,
    });
    if (!response.ok) {
      if (response.status === 413) {
        throw new Error("File exceeds the 25 MB maximum encrypted share size.");
      }
      if (response.status === 429) {
        throw new Error(
          "Active encrypted share quota reached. Revoke an older share and try again.",
        );
      }
      throw new Error("Could not upload encrypted file. Please try again.");
    }
    const value = await readJson(response);
    return {
      objectId: String(value.objectId || ""),
      sha256: String(value.sha256 || params.sha256),
      plaintextBytes: Number(value.plaintextBytes ?? params.plaintextBytes),
      ciphertextBytes: Number(value.ciphertextBytes ?? params.ciphertext.byteLength),
      mimeType: String(value.mimeType || params.mimeType || "application/octet-stream"),
      state: String(value.state || "staging"),
      stagingExpiresAt: String(value.stagingExpiresAt || ""),
      expiresAt: String(value.expiresAt || ""),
      quotaUsedBytes: Number(value.quotaUsedBytes ?? 0),
      quotaLimitBytes: Number(value.quotaLimitBytes ?? 250 * 1024 * 1024),
    };
  }

  /** Download opaque raw binary ciphertext for an already-delivered shared-object request. */
  static async downloadSharedCipherObject(
    firebaseIdToken: string,
    requestId: string,
  ): Promise<Uint8Array<ArrayBuffer>> {
    if (!firebaseIdToken) throw new Error("Sign in to read your shared file.");
    const response = await ApiService.apiFetch(
      `${requestPath(requestId)}/shared-object`,
      {
        method: "GET",
        cache: "no-store",
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
      },
    );
    if (!response.ok) {
      if (response.status === 410) {
        throw new Error("This shared file has expired.");
      }
      if (response.status === 404) {
        throw new Error("This shared file is no longer available or has been revoked.");
      }
      throw new Error("Could not download the encrypted file. Please try again.");
    }
    const buf = await response.arrayBuffer();
    const copy = new ArrayBuffer(buf.byteLength);
    const out = new Uint8Array(copy);
    out.set(new Uint8Array(buf));
    return out;
  }

  /** Stage or release an encrypted artifact or unified reply ($0 free or priced). */
  static async releaseVaultBlob(
    firebaseIdToken: string,
    requestId: string,
    body: {
      vaultBlobRef: OpenEndedVaultBlobRef;
      releasePriceCents: number;
      remindMonthly?: boolean;
      sourceKind?: "vault_blob" | "unified_reply";
      linkedBrowserTaskId?: string | null;
      sharedObjectId?: string | null;
      shareMode?: FileGrantMode;
      sourceFileId?: string | null;
      envelope?: Record<string, unknown>;
    },
  ): Promise<VaultBlobReleaseResult> {
    if (!firebaseIdToken) throw new Error("Sign in to release this reply");
    const response = await ApiService.apiFetch(
      `${requestPath(requestId)}/vault-blob-release`,
      {
        method: "POST",
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${firebaseIdToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      if (response.status === 413) {
        throw new Error("File exceeds the maximum encrypted share size.");
      }
      if (response.status === 429) {
        throw new Error("Maximum recipient limit reached for this shared object.");
      }
      throw await refusedAction(
        response,
        "Could not release this reply. Check the terms and try again.",
      );
    }
    const value = await readJson(response);
    dispatchConsentStateChanged({ requestId: `answer_request:${requestId}` });
    return {
      requestId: String(value.requestId || requestId),
      status: String(value.status || "approved") as AnswerRequestStatus,
      amountCents: Number(value.amountCents ?? body.releasePriceCents),
      termsDigest: String(value.termsDigest || ""),
      vaultBlobRef: (value.vaultBlobRef as OpenEndedVaultBlobRef) ?? body.vaultBlobRef,
      sharedObjectId:
        typeof value.sharedObjectId === "string" ? value.sharedObjectId : body.sharedObjectId ?? null,
      sharedObjectRefCount:
        typeof value.sharedObjectRefCount === "number" ? value.sharedObjectRefCount : null,
      fileGrant:
        value.fileGrant && typeof value.fileGrant === "object"
          ? (value.fileGrant as FileGrantSummary)
          : null,
      remindMonthly: Boolean(value.remindMonthly),
      monthlyReminderPrompt:
        typeof value.monthlyReminderPrompt === "string" ? value.monthlyReminderPrompt : null,
    };
  }

  /** List active `live` file grants owned by this user (optionally for one Private File ID). */
  static async listLiveFileGrants(
    firebaseIdToken: string,
    sourceFileId?: string | null,
  ): Promise<OwnerLiveFileGrant[]> {
    if (!firebaseIdToken) return [];
    const qs = sourceFileId?.trim()
      ? `?source_file_id=${encodeURIComponent(sourceFileId.trim())}`
      : "";
    const response = await ApiService.apiFetch(`/api/one/file-grants${qs}`, {
      method: "GET",
      cache: "no-store",
      headers: { Authorization: `Bearer ${firebaseIdToken}` },
    });
    if (!response.ok) return [];
    const value = await readJson(response);
    return Array.isArray(value.grants) ? (value.grants as OwnerLiveFileGrant[]) : [];
  }

  /** Publish a monotonic CAS revision (`Rev N -> Rev N+1`) for an active `live` file grant. */
  static async publishFileGrantRevision(
    firebaseIdToken: string,
    grantId: string,
    body: {
      expectedRevision: number;
      dekEpoch: number;
      vaultBlobRef: OpenEndedVaultBlobRef;
      sharedObjectId?: string | null;
      envelope: Record<string, unknown>;
    },
  ): Promise<FileGrantSummary> {
    if (!firebaseIdToken) throw new Error("Sign in to publish an updated revision.");
    if (!REQUEST_UUID.test(grantId)) throw new Error("Invalid file grant identifier.");
    const response = await ApiService.apiFetch(
      `/api/one/file-grants/${encodeURIComponent(grantId)}/revisions`,
      {
        method: "POST",
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${firebaseIdToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) {
      if (response.status === 409) {
        const errBody = await response.json().catch(() => ({}));
        const msg =
          typeof errBody?.detail === "string" && errBody.detail
            ? errBody.detail
            : "Revision conflict. Refresh before publishing.";
        const conflictErr = new Error(msg) as Error & { status?: number };
        conflictErr.status = 409;
        throw conflictErr;
      }
      if (response.status === 413) {
        throw new Error("Updated file exceeds the 25 MB maximum encrypted share size.");
      }
      throw new Error("Could not publish the updated file revision.");
    }
    const value = await readJson(response);
    const summary = value as unknown as FileGrantSummary;
    if (summary.requestId) {
      dispatchConsentStateChanged({ requestId: `answer_request:${summary.requestId}` });
    }
    return summary;
  }

  /** Propose a counter-offer (0 or $1..$500 whole USD / hussh Coins). */
  static async counterOffer(
    firebaseIdToken: string,
    requestId: string,
    body: { amountCents: number; note?: string },
  ): Promise<{
    requestId: string;
    negotiationState: AnswerNegotiationState;
    negotiationRound: number;
    offeredAmountCents: number;
    negotiationHistory: AnswerNegotiationTurn[];
  }> {
    if (!firebaseIdToken) throw new Error("Sign in to counter-offer");
    const response = await ApiService.apiFetch(`${requestPath(requestId)}/counter-offer`, {
      method: "POST",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw await refusedAction(
        response,
        response.status === 409
          ? "Waiting for the other person to respond to your last offer."
          : "Enter $0 or a whole-dollar offer up to $500.",
      );
    }
    const value = await readJson(response);
    dispatchConsentStateChanged({ requestId: `answer_request:${requestId}` });
    return value as unknown as {
      requestId: string;
      negotiationState: AnswerNegotiationState;
      negotiationRound: number;
      offeredAmountCents: number;
      negotiationHistory: AnswerNegotiationTurn[];
    };
  }

  /** Accept the counterpart's latest hussh Coin offer. */
  static async acceptOffer(
    firebaseIdToken: string,
    requestId: string,
  ): Promise<{
    requestId: string;
    negotiationState: AnswerNegotiationState;
    negotiationRound: number;
    agreedAmountCents: number;
    negotiationHistory: AnswerNegotiationTurn[];
  }> {
    if (!firebaseIdToken) throw new Error("Sign in to accept this offer");
    const response = await ApiService.apiFetch(`${requestPath(requestId)}/accept-offer`, {
      method: "POST",
      cache: "no-store",
      headers: { Authorization: `Bearer ${firebaseIdToken}` },
    });
    if (!response.ok) {
      throw await refusedAction(response, "Could not accept this offer right now.");
    }
    const value = await readJson(response);
    dispatchConsentStateChanged({ requestId: `answer_request:${requestId}` });
    return value as unknown as {
      requestId: string;
      negotiationState: AnswerNegotiationState;
      negotiationRound: number;
      agreedAmountCents: number;
      negotiationHistory: AnswerNegotiationTurn[];
    };
  }

  /** Read requester's live hussh Coin balance split versus Stripe shortfall. */
  static async quoteEscrow(
    firebaseIdToken: string,
    requestId: string,
  ): Promise<AnswerEscrowQuote> {
    if (!firebaseIdToken) throw new Error("Sign in to view your hussh Coin balance");
    const response = await ApiService.apiFetch(`${requestPath(requestId)}/escrow/quote`, {
      method: "GET",
      cache: "no-store",
      headers: { Authorization: `Bearer ${firebaseIdToken}` },
    });
    if (!response.ok) throw new Error("Could not check hussh Coin balance.");
    return (await readJson(response)) as unknown as AnswerEscrowQuote;
  }

  /** Settle an approved staged reply directly with hussh Coin wallet escrow. */
  static async payWithEscrow(
    firebaseIdToken: string,
    requestId: string,
  ): Promise<AnswerEscrowPayResult> {
    if (!firebaseIdToken) throw new Error("Sign in to pay with hussh Coins");
    const response = await ApiService.apiFetch(`${requestPath(requestId)}/escrow/pay`, {
      method: "POST",
      cache: "no-store",
      headers: { Authorization: `Bearer ${firebaseIdToken}` },
    });
    if (!response.ok) {
      throw new Error(
        response.status === 402
          ? "Not enough hussh Coins. Continue with card checkout instead."
          : "Could not settle with hussh Coins. Try again.",
      );
    }
    const value = await readJson(response);
    dispatchConsentStateChanged({ requestId: `answer_request:${requestId}` });
    return value as unknown as AnswerEscrowPayResult;
  }

  /** Close a request honestly as not_found with zero charge and full escrow refund. */
  static async markNotFound(
    firebaseIdToken: string,
    requestId: string,
    reason?: string,
  ): Promise<{ requestId: string; status: "not_found"; notFoundReason: string; charged: boolean }> {
    if (!firebaseIdToken) throw new Error("Sign in to update this request");
    const response = await ApiService.apiFetch(`${requestPath(requestId)}/not-found`, {
      method: "POST",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(reason?.trim() ? { reason: reason.trim().slice(0, 280) } : {}),
    });
    if (!response.ok) throw new Error("Could not mark this request as not found.");
    const value = await readJson(response);
    dispatchConsentStateChanged({ requestId: `answer_request:${requestId}` });
    return value as unknown as {
      requestId: string;
      status: "not_found";
      notFoundReason: string;
      charged: boolean;
    };
  }

  /** Revoke an approved or delivered answer and purge server-side ciphertext (owner copy stays intact). */
  static async revoke(
    firebaseIdToken: string,
    requestId: string,
    reason?: string,
  ): Promise<{
    revoked: boolean;
    disposed: boolean;
    alreadyRevoked?: boolean;
    requestId: string;
    status: "revoked";
    revokedAt: string | null;
    disposedAt: string | null;
    ownerFilePreserved: boolean;
  }> {
    if (!firebaseIdToken) throw new Error("Sign in to revoke this share");
    const response = await ApiService.apiFetch(`${requestPath(requestId)}/revoke`, {
      method: "POST",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(reason?.trim() ? { reason: reason.trim().slice(0, 280) } : {}),
    });
    if (!response.ok) {
      throw new Error(
        response.status === 404
          ? "This shared item is unavailable."
          : "Could not revoke access right now.",
      );
    }
    const value = await readJson(response);
    dispatchConsentStateChanged({ action: "revoke", requestId: `answer_request:${requestId}` });
    return value as unknown as {
      revoked: boolean;
      disposed: boolean;
      alreadyRevoked?: boolean;
      requestId: string;
      status: "revoked";
      revokedAt: string | null;
      disposedAt: string | null;
      ownerFilePreserved: boolean;
    };
  }

  /** Link an owner's Sandbox Browser task to a pending open-ended request. */
  static async linkBrowserTask(
    firebaseIdToken: string,
    requestId: string,
    browserTaskId: string,
  ): Promise<{ requestId: string; linkedBrowserTaskId: string; status: string }> {
    if (!firebaseIdToken) throw new Error("Sign in to link a browser task");
    const response = await ApiService.apiFetch(`${requestPath(requestId)}/link-browser-task`, {
      method: "POST",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${firebaseIdToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ browserTaskId }),
    });
    if (!response.ok) throw new Error("Could not link browser task.");
    return (await readJson(response)) as unknown as {
      requestId: string;
      linkedBrowserTaskId: string;
      status: string;
    };
  }

  /** Payment and fulfilment state, including the wait the requester is accepting. */
  static async payment(
    firebaseIdToken: string,
    requestId: string,
  ): Promise<AnswerPaymentView> {
    if (!firebaseIdToken) throw new Error("Sign in to view this payment");
    const response = await ApiService.apiFetch(
      `${requestPath(requestId)}/payment`,
      {
        method: "GET",
        cache: "no-store",
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
      },
    );
    if (!response.ok) throw new Error("Payment is unavailable. Try again.");
    const value = await readJson(response);
    if (value.currency !== "usd" || value.fulfilment !== "owner_device") {
      throw new Error("Invalid payment response");
    }
    if (
      value.amountCents !== null &&
      value.amountCents !== 0 &&
      !isValidAnswerPriceCents(value.amountCents)
    ) {
      throw new Error("Invalid payment response");
    }
    const statuses = new Set([
      "awaiting_owner_engagement",
      "pending_resolution",
      "awaiting_owner",
      "approved",
      "declined",
      "answering",
      "answered",
      "not_found",
      "revoked",
      "expired",
      "cancelled",
    ]);
    const orders = new Set(["awaiting_payment", "checkout_open", "paid", "refunded", "expired"]);
    if (!statuses.has(String(value.requestStatus)) ||
        (value.orderStatus !== null && !orders.has(String(value.orderStatus)))) {
      throw new Error("Invalid payment response");
    }
    // Older deployments cannot prove preparation; never offer checkout from an absent field.
    value.preparationStatus = ["preparing", "ready", "empty", "retry_required"].includes(String(value.preparationStatus))
      ? value.preparationStatus : "preparing";
    value.reconciliationRequired = value.reconciliationRequired !== false;
    if (["paid", "refunded"].includes(String(value.orderStatus)) &&
        (typeof value.paidAt !== "string" || !Number.isFinite(Date.parse(value.paidAt)))) {
      throw new Error("Invalid payment response");
    }
    return value as unknown as AnswerPaymentView;
  }

  /** The sealed answer envelope. Ciphertext; only the requester can read it. */
  static async answer(
    firebaseIdToken: string,
    requestId: string,
  ): Promise<DeliveredAnswerEnvelope> {
    if (!firebaseIdToken) throw new Error("Sign in to open this answer");
    const response = await ApiService.apiFetch(
      `${requestPath(requestId)}/answer`,
      {
        method: "GET",
        cache: "no-store",
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
      },
    );
    if (!response.ok) throw new Error("This answer is not available yet");
    const value = await readJson(response);
    if (!value.ciphertext || !value.iv || !value.recipientKeyId) {
      throw new Error("Invalid answer envelope");
    }
    return value as unknown as DeliveredAnswerEnvelope;
  }

  /** Open hosted Checkout. Only ever returns a Stripe-hosted URL. */
  static async checkout(
    firebaseIdToken: string,
    requestId: string,
  ): Promise<string> {
    if (!firebaseIdToken) throw new Error("Sign in to pay");
    const response = await ApiService.apiFetch(
      `${requestPath(requestId)}/payment/checkout`,
      {
        method: "POST",
        cache: "no-store",
        headers: { Authorization: `Bearer ${firebaseIdToken}` },
      },
    );
    if (!response.ok) throw new Error("Checkout is unavailable. Try again.");
    const value = await readJson(response);
    const url = String(value.checkoutUrl || "");
    // Never follow a redirect target the backend did not intend.
    let host = "";
    try {
      host = new URL(url).host;
    } catch {
      throw new Error("Invalid checkout response");
    }
    if (!CHECKOUT_HOSTS.has(host)) throw new Error("Invalid checkout response");
    return url;
  }
}
