"use client";
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Native People composer dialogs for initiating hussh-native requests and
 * shares directly inside a People conversation (#10600 Phase 1a):
 * - Scoped answer or document request (`AnswerRequestService.create`)
 * - Scoped information / consent request (`PersonInformationRequestDialog`)
 * - Live encrypted Location share (`OneLocationService.createGrantWithEnvelope`)
 * - Plane C governed Wallet card lease (`WalletCardAccessService.share`,
 *   strictly restricted to cards with `VaultItemGovernance.shareable === true`)
 *
 * All flows preserve client-generated idempotency keys so retries never create
 * duplicate backend grants/requests or duplicate opaque thread messages.
 */

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FlowActionGroup } from "@/components/app-ui/flow-actions";
import { HelperText } from "@/components/app-ui/typography";
import { MessageWalletCardSetup } from "./message-wallet-card-setup";
import {
  IllustratedRequestContent,
  IllustratedRequestBody,
  IllustratedRequestActions,
} from "@/components/app-ui/illustrated-request-dialog";
import { useAuth } from "@/hooks/use-auth";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration, snapshotValidatedAuthSessionOwner, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { bootstrapCurrentUserMarketplaceRecipientKey } from "@/lib/one-marketplace/key-bootstrap";
import { useVault } from "@/lib/vault/vault-context";
import {
  snapshotVaultSessionEpoch,
  isVaultSessionEpochCurrent,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";
import {
  AnswerRequestService,
  AnswerRequestAlreadyPendingError,
  ANSWER_REQUEST_HELPER,
  type AnswerFormatPreference,
} from "@/lib/services/answer-request-service";
import type { DirectMessageAnswerRequestPresentation } from "@/lib/services/direct-messages-service";
import {
  PersonProfileService,
  type InformationRequestPrice,
  type RequestablePersonScope,
} from "@/lib/services/person-profile-service";
import { usePersonInformationRequest } from "@/lib/consent/use-person-information-request";
import { PersonInformationRequestDialog } from "@/components/connections/person-information-request-dialog";
import { messageInformationField, messageInformationGroup } from "@/lib/direct-messages/information-field-presentation";
import { useLocationAccountSettings } from "@/lib/location/account-settings";
import { coarsenPoint } from "@/lib/location/coarsen";
import { encryptLocationForRecipient } from "@/lib/one-location/encryption";
import { OneLocationService } from "@/lib/one-location/service";
import type {
  OneLocationEncryptedEnvelope,
  OneLocationRecipient,
} from "@/lib/one-location/types";
import { apiErrorCode } from "@/lib/services/api-client";
import { normalizeVaultGovernance } from "@/lib/pkm/vault-governance";
import {
  WalletService,
  type WalletCardSummary,
} from "@/lib/services/wallet-service";
import {
  CardAccessUnavailableError,
  WalletCardAccessService,
} from "@/lib/services/wallet-card-access-service";
import {
  CardRecipientKeyUnavailableError,
  prepareTemporaryCardShares,
  type CardShareContext,
} from "@/lib/services/wallet-card-share-service";
import { Dialog } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@hushh/morphy/ui/button";
import { SegmentedControl } from "@hushh/morphy/ui/segmented-control";
import {
  formatAnswerRequestReference,
  peopleShareMessageId,
  formatInfoRequestReference,
  formatLocationShareReference,
} from "@/lib/direct-messages/shared-content-contract";

function defaultDateWindow(): { start: string; end: string } {
  const end = new Date();
  const start = new Date(end.getTime() - 90 * 24 * 60 * 60 * 1000);
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  return { start: fmt(start), end: fmt(end) };
}

function stableUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function newLocationOperationId(): string {
  return `loc_share_${stableUuid().replace(/-/g, "")}`;
}

function tagEnvelopePrecision(
  envelope: OneLocationEncryptedEnvelope,
  precision: "precise" | "approximate",
): OneLocationEncryptedEnvelope {
  return {
    ...envelope,
    publicationContext: "private_foreground",
    metadata: { ...(envelope.metadata ?? {}), precision },
  };
}

const FORMAT_OPTIONS: Array<{ value: AnswerFormatPreference; label: string }> = [
  { value: "either", label: "Either" },
  { value: "pdf", label: "Document" },
  { value: "structured", label: "Answer" },
];

type LocationDurationChoice = "1" | "4" | "24" | "until_stopped";

const LOCATION_DURATION_OPTIONS: Array<{
  value: LocationDurationChoice;
  label: string;
}> = [
  { value: "1", label: "1 hr" },
  { value: "4", label: "4 hrs" },
  { value: "24", label: "24 hrs" },
  { value: "until_stopped", label: "Until stopped" },
];

type WalletDurationMinutes = 5 | 10 | 15 | 60 | 120;

const WALLET_DURATION_OPTIONS: Array<{
  value: string;
  label: string;
  minutes: WalletDurationMinutes;
}> = [
  { value: "5", label: "5 min", minutes: 5 },
  { value: "15", label: "15 min", minutes: 15 },
  { value: "60", label: "1 hr", minutes: 60 },
  { value: "120", label: "2 hrs", minutes: 120 },
];

export function DirectMessageAnswerRequestDialog({
  open,
  onOpenChange,
  peerPersonRef,
  peerDisplayName,
  onSendOpaqueMessage,
  presentation,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  peerPersonRef: string;
  peerDisplayName: string;
  onSendOpaqueMessage: (
    content: string,
    clientMessageId: string,
    requestPresentation?: DirectMessageAnswerRequestPresentation,
  ) => Promise<void>;
  /** Messages exposes a single-purpose card; existing callers retain format choice. */
  presentation?: "question" | "document";
}) {
  const { user, userId } = useAuth();
  const { isVaultUnlocked, vaultKey, vaultOwnerToken } = useVault();
  const scope = useRef({ user, userId, peerPersonRef, open, isVaultUnlocked, vaultOwnerToken, presentation });
  scope.current = { user, userId, peerPersonRef, open, isVaultUnlocked, vaultOwnerToken, presentation };
  const lifetime = useRef(0);
  const inFlight = useRef<symbol | null>(null);
  const questionId = useId();
  const questionHintId = useId();
  const [question, setQuestion] = useState("");
  const [chosenFormat, setFormatPreference] =
    useState<AnswerFormatPreference>("either");
  const formatPreference = presentation === "document" ? "pdf" : presentation === "question" ? "either" : chosenFormat;
  const [submitting, setSubmitting] = useState(false);
  const [alreadyRequested, setAlreadyRequested] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Keep one idempotent request+message pair per unchanged draft so retry never duplicates.
  const idempotencyRef = useRef<{
    fingerprint: string;
    clientRequestId: string;
    period: { start: string; end: string };
  } | null>(null);

  useEffect(() => {
    const retire = () => { lifetime.current += 1; inFlight.current = null; setSubmitting(false); };
    retire();
    const stopAuth = subscribeAuthSessionGeneration(retire);
    const stopVault = subscribeVaultSessionEpoch(retire);
    return () => { lifetime.current += 1; inFlight.current = null; stopAuth(); stopVault(); };
  }, [user, userId, peerPersonRef, open, isVaultUnlocked, vaultOwnerToken, presentation]);

  useEffect(() => {
    if (!open) {
      setError(null);
      setAlreadyRequested(false);
      return;
    }
  }, [open]);
  useEffect(() => { setAlreadyRequested(false); }, [peerPersonRef, userId]);

  const trimmed = question.trim();
  const canSubmit = Boolean(user && userId && isVaultUnlocked && vaultOwnerToken && trimmed.length >= 8 && trimmed.length <= 500 && !submitting && !alreadyRequested);

  const handleSubmit = async () => {
    if (!user || !userId || !canSubmit || inFlight.current || !vaultOwnerToken) return;
    const principal = snapshotValidatedAuthSessionOwner();
    if (!principal || principal.userId !== userId || !isValidatedAuthSessionOwnerCurrent(principal)) return;
    const revision = lifetime.current;
    const generation = getAuthSessionGeneration();
    const epoch = snapshotVaultSessionEpoch();
    const operation = Symbol();
    inFlight.current = operation;
    const isCurrent = () => lifetime.current === revision && inFlight.current === operation &&
      scope.current.open && scope.current.user === user && scope.current.userId === userId &&
      scope.current.peerPersonRef === peerPersonRef && scope.current.presentation === presentation &&
      scope.current.isVaultUnlocked && scope.current.vaultOwnerToken === vaultOwnerToken &&
      isValidatedAuthSessionOwnerCurrent(principal) &&
      getAuthSessionGeneration() === generation && isVaultSessionEpochCurrent(epoch);
    const fingerprint = JSON.stringify([userId, peerPersonRef, formatPreference, trimmed]);
    if (idempotencyRef.current?.fingerprint !== fingerprint) {
      idempotencyRef.current = {
        fingerprint,
        clientRequestId: stableUuid(),
        period: defaultDateWindow(),
      };
    }
    const { clientRequestId, period: { start, end } } = idempotencyRef.current;
    setSubmitting(true);
    setError(null);
    try {
      if (presentation === "question") {
        await bootstrapCurrentUserMarketplaceRecipientKey({ userId, vaultOwnerToken, vaultKey, isCurrent });
        if (!isCurrent()) return;
      }
      const idToken = await user.getIdToken();
      if (!isCurrent()) return;
      const { requestId } = await AnswerRequestService.create(
        idToken,
        peerPersonRef,
        {
          question: trimmed,
          ...(presentation === "question" ? {} : { periodStart: start, periodEnd: end }),
          engagementMode: "owner_deferred",
          formatPreference,
        },
        { clientRequestId, preventPendingDuplicate: true, isEffectCurrent: isCurrent },
      );
      if (!isCurrent()) return;
      await onSendOpaqueMessage(
        formatAnswerRequestReference(requestId),
        peopleShareMessageId(userId, peerPersonRef, formatAnswerRequestReference(requestId)),
        {
          kind: "answer",
          requestId,
          role: "requester",
          requestStatus: "awaiting_owner_engagement",
          question: trimmed,
          formatPreference,
          ownerDisplayName: peerDisplayName,
        },
      );
      if (!isCurrent()) return;
      idempotencyRef.current = null;
      setQuestion("");
      onOpenChange(false);
    } catch (caught) {
      if (!isCurrent()) return;
      if (caught instanceof AnswerRequestAlreadyPendingError) {
        idempotencyRef.current = null;
        setAlreadyRequested(true);
      }
      setError(
        caught instanceof Error && caught.message
          ? caught.message
          : "Could not send this request. Retry to safely check the same request.",
      );
    } finally {
      if (inFlight.current === operation) { inFlight.current = null; setSubmitting(false); }
    }
  };

  return (
    <Dialog modal open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <IllustratedRequestContent
        className="consent-presentation-surface"
        intent={formatPreference === "pdf" ? "files" : "question"}
        title={formatPreference === "pdf" ? "Request a document" : "Ask a question"}
        description={`To ${peerDisplayName}`}
        showCloseButton={!submitting}
      >
        <IllustratedRequestBody>
          {!isVaultUnlocked ? <p role="status" className="text-sm text-muted-foreground">Unlock your vault to send this request.</p> : null}
          <div className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor={questionId} className="block font-medium">
                {formatPreference === "pdf" ? "Which document do you need?" : "Your question"}
              </label>
              <Textarea
                id={questionId}
                value={question}
                onChange={(event) => {
                  setQuestion(event.target.value);
                  setError(null);
                  setAlreadyRequested(false);
                }}
                disabled={submitting}
                rows={3}
                minLength={8}
                maxLength={500}
                placeholder={formatPreference === "pdf" ? "For example, your latest statement." : "What is the best way to contact you?"}
                aria-describedby={trimmed.length < 8 && (trimmed.length > 0 || isVaultUnlocked) ? questionHintId : undefined}
                data-testid="dm-answer-request-input"
              />
              {trimmed.length === 0 && isVaultUnlocked ? (
                <p id={questionHintId} className="text-xs text-muted-foreground">Enter at least 8 characters to send.</p>
              ) : trimmed.length > 0 && trimmed.length < 8 ? (
                <p id={questionHintId} className="text-xs text-destructive" role="alert">Use at least 8 characters.</p>
              ) : null}
            </div>

            {!presentation ? <fieldset disabled={submitting} className="space-y-1.5">
              <legend className="font-medium">Response</legend>
              <SegmentedControl
                ariaLabel="Preferred format"
                value={formatPreference}
                options={FORMAT_OPTIONS}
                onValueChange={(value) => {
                  setFormatPreference(value as AnswerFormatPreference);
                  setAlreadyRequested(false);
                  setError(null);
                }}
                className="h-auto w-full [&>button]:min-h-11"
              />
            </fieldset> : null}

            {presentation === "question" ? <HelperText as="p">{ANSWER_REQUEST_HELPER}</HelperText> : (
              <div className="space-y-1">
                <p className="text-sm text-muted-foreground">They choose what to share.</p>
                {presentation === "document" ? (
                  <p className="text-xs text-muted-foreground">
                    They can send a PDF, DOCX, or TXT file (up to 5 MB) or decline anytime.
                  </p>
                ) : null}
              </div>
            )}
            {presentation === "question" ? <HelperText as="p">
              Nothing is charged when you ask. {peerDisplayName} sets any fee and chooses whether to reply.
            </HelperText> : null}

            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </div>
        </IllustratedRequestBody>
        <IllustratedRequestActions>
          <FlowActionGroup
            secondary={
              <Button
                type="button"
                data-consent-role="primary-action"
                variant="none"
                effect="fade"
                disabled={submitting}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
            }
            primary={
              <Button
                type="button"
                data-consent-role="primary-action"
                variant={canSubmit ? "blue-gradient" : "muted"}
                effect="fill"
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
                data-testid="dm-answer-request-submit"
              >
                {submitting ? <span role="status">Sending</span> : "Send request"}
              </Button>
            }
          />
        </IllustratedRequestActions>
      </IllustratedRequestContent>
    </Dialog>
  );
}

export function DirectMessageInfoRequestLauncher({
  open,
  onOpenChange,
  peerPersonRef,
  peerDisplayName,
  onSendOpaqueMessage,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  peerPersonRef: string;
  peerDisplayName: string;
  onSendOpaqueMessage: (
    content: string,
    clientMessageId: string,
    requestPresentation?: DirectMessageAnswerRequestPresentation,
  ) => Promise<void>;
}) {
  const { user, userId } = useAuth();
  const { isVaultUnlocked } = useVault();
  const infoRequest = usePersonInformationRequest(peerPersonRef, { preventPendingDuplicate: true });
  const resetDuplicate = infoRequest.resetDuplicate;
  const [availableScopes, setAvailableScopes] = useState<RequestablePersonScope[]>([]);
  const [visibleScopeCount, setVisibleScopeCount] = useState(12);
  const [selectedScopeRefs, setSelectedScopeRefs] = useState<string[]>([]);
  const [loadingScopes, setLoadingScopes] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [purpose, setPurpose] = useState("");
  const [durationHours, setDurationHours] = useState(24);
  const [price, setPrice] = useState<InformationRequestPrice | null>(null);
  const [sendingMessage, setSendingMessage] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  // Persists `{ fingerprint, bundleId, clientMessageId }` once bundle creation succeeds
  // so retrying after a message-send failure reuses the same bundle without duplicating it.
  const pendingSubmissionRef = useRef<{
    fingerprint: string;
    bundleId: string;
    clientMessageId: string;
  } | null>(null);

  useEffect(() => {
    if (!open) {
      setVisibleScopeCount(12);
      pendingSubmissionRef.current = null;
      resetDuplicate?.();
      setSendError(null);
      setSendingMessage(false);
      return;
    }
    if (!user || !peerPersonRef) return;
    let active = true;
    setLoadingScopes(true);
    setLoadError(null);
    void (async () => {
      try {
        const idToken = await user.getIdToken();
        const viewer = await PersonProfileService.getViewer(peerPersonRef, idToken);
        if (!active) return;
        const scopes = viewer.requestableScopes ?? [];
        setAvailableScopes(scopes);
        setSelectedScopeRefs((prev) =>
          prev.length ? prev : scopes.slice(0, 1).map((s) => s.scopeRef),
        );
      } catch {
        if (active) setLoadError("Could not load requestable fields right now.");
      } finally {
        if (active) setLoadingScopes(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [open, peerPersonRef, user, resetDuplicate]);

  const displayScopes = useMemo(() => availableScopes.map(messageInformationField), [availableScopes]);
  const selectedScopes = useMemo(
    () => displayScopes.filter((s) => selectedScopeRefs.includes(s.scopeRef)),
    [displayScopes, selectedScopeRefs],
  );
  const scopeGroups = useMemo(() => {
    const groups = new Map<string, RequestablePersonScope[]>();
    for (const scope of displayScopes.slice(0, visibleScopeCount)) {
      const label = messageInformationGroup(scope);
      const group = groups.get(label);
      if (group) group.push(scope);
      else groups.set(label, [scope]);
    }
    return [...groups];
  }, [displayScopes, visibleScopeCount]);

  const toggleScope = (scopeRef: string) => {
    resetDuplicate?.();
    setSendError(null);
    setSelectedScopeRefs((prev) =>
      prev.includes(scopeRef)
        ? prev.filter((item) => item !== scopeRef)
        : [...prev, scopeRef],
    );
  };

  const busy = infoRequest.pending || sendingMessage;

  const canSubmit = Boolean(
    isVaultUnlocked &&
      infoRequest.available &&
      selectedScopes.length > 0 &&
      selectedScopes.length <= 50 &&
      purpose.trim().length >= 8 &&
      purpose.trim().length <= 500 &&
      !infoRequest.isAlreadyRequested?.({ scopeRefs: selectedScopes.map(scope => scope.scopeRef), purpose, durationHours }) &&
      !busy,
  );

  const handleSubmit = async () => {
    if (!canSubmit || !userId) return;
    setSendError(null);
    const scopeRefs = selectedScopes.map((s) => s.scopeRef);
    const fingerprint = JSON.stringify([
      userId,
      peerPersonRef,
      [...scopeRefs].sort(),
      purpose.trim(),
      durationHours,
    ]);

    let pending =
      pendingSubmissionRef.current?.fingerprint === fingerprint
        ? pendingSubmissionRef.current
        : null;

    if (!pending) {
      const submitted = await infoRequest.submitWithReceipt({
        scopeRefs,
        purpose,
        durationHours,
        priceBinding: price?.binding,
      });
      if (!submitted) return;
      pending = {
        fingerprint,
        bundleId: submitted.bundle.bundleId,
        clientMessageId: peopleShareMessageId(userId, peerPersonRef, formatInfoRequestReference(submitted.bundle.bundleId)),
      };
      pendingSubmissionRef.current = pending;
    }

    setSendingMessage(true);
    try {
      await onSendOpaqueMessage(
        formatInfoRequestReference(pending.bundleId),
        pending.clientMessageId,
      );
      pendingSubmissionRef.current = null;
      setSendError(null);
      setPurpose("");
      onOpenChange(false);
    } catch (caught) {
      setSendError(
        caught instanceof Error && caught.message
          ? caught.message
          : "Request created, but posting the chat card failed. Try sending again to retry safely without creating a duplicate request.",
      );
    } finally {
      setSendingMessage(false);
    }
  };

  return (
    <PersonInformationRequestDialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
      displayName={peerDisplayName}
      scopes={selectedScopes}
      personRef={peerPersonRef}
      onPriceChange={setPrice}
      purpose={purpose}
      durationHours={durationHours}
      onPurposeChange={(next) => {
        resetDuplicate?.();
        setPurpose(next);
        setSendError(null);
      }}
      onDurationChange={(next) => {
        resetDuplicate?.();
        setDurationHours(next);
        setSendError(null);
      }}
      requesting={busy}
      canSubmit={canSubmit}
      onSubmit={() => void handleSubmit()}
      testIdPrefix="dm-info-request"
    >
      {!isVaultUnlocked ? (
        <p role="status" className="text-sm text-muted-foreground">
          Unlock your vault before sending an information request.
        </p>
      ) : loadingScopes ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading available information fields
        </p>
      ) : loadError ? (
        <p role="alert" className="text-sm text-destructive">
          {loadError}
        </p>
      ) : availableScopes.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {peerDisplayName} has not listed any requestable profile scopes yet. Use &ldquo;Ask or request doc&rdquo; instead.
        </p>
      ) : (
        <div className="mt-3 space-y-2.5">
          <p className="text-xs font-medium text-muted-foreground">
            Choose fields to request
          </p>
          {scopeGroups.map(([group, scopes]) => <section key={group} aria-label={group} className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">{group}</p>
            <div className="flex flex-wrap gap-1.5">
            {scopes.map((scope) => {
              const active = selectedScopeRefs.includes(scope.scopeRef);
              return (
                <button
                  key={scope.scopeRef}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleScope(scope.scopeRef)}
                  className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                    active
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card text-foreground hover:bg-muted"
                  }`}
                >
                  {scope.label}
                </button>
              );
            })}
            </div>
          </section>)}
          {visibleScopeCount < displayScopes.length ? (
            <Button type="button" variant="none" effect="fade" onClick={() => setVisibleScopeCount(count => count + 12)}>
              Show more fields
            </Button>
          ) : null}
        </div>
      )}
      {infoRequest.error ? (
        <p role="alert" className="text-sm text-destructive">
          {infoRequest.error}
        </p>
      ) : null}
      {sendError ? (
        <p
          role="alert"
          data-testid="dm-info-request-send-error"
          className="text-sm text-destructive"
        >
          {sendError}
        </p>
      ) : null}
    </PersonInformationRequestDialog>
  );
}

/**
 * In-thread encrypted Location share dialog (#10600 Phase 1a).
 *
 * Captures the current position, coarsens it to the owner's persisted
 * precision setting, encrypts for the connected peer's public key, calls
 * `OneLocationService.createGrantWithEnvelope`, and posts the live opaque
 * `[location-share:<grantId>]` card into the active People conversation.
 */
export function DirectMessageLocationShareDialog({
  open,
  onOpenChange,
  peerPersonRef,
  peerDisplayName,
  onSendOpaqueMessage,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  peerPersonRef: string;
  peerDisplayName: string;
  onSendOpaqueMessage: (
    content: string,
    clientMessageId: string,
    requestPresentation?: DirectMessageAnswerRequestPresentation,
  ) => Promise<void>;
}) {
  const { userId } = useAuth();
  const { vaultOwnerToken, isVaultUnlocked } = useVault();
  const account = useLocationAccountSettings();
  const currentScope = useRef({ userId, vaultOwnerToken, isVaultUnlocked, peerPersonRef, open });
  currentScope.current = { userId, vaultOwnerToken, isVaultUnlocked, peerPersonRef, open };
  const lifetime = useRef(0);

  const [recipient, setRecipient] = useState<OneLocationRecipient | null>(null);
  const [loadingRecipient, setLoadingRecipient] = useState(false);
  const [duration, setDuration] = useState<LocationDurationChoice>("1");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pendingShareRef = useRef<{
    fingerprint: string;
    clientOperationId: string;
    clientMessageId: string;
    grantId: string | null;
  } | null>(null);

  useEffect(() => {
    const retire = () => {
      lifetime.current += 1;
      pendingShareRef.current = null;
      setSubmitting(false);
      setError(null);
    };
    retire();
    const stopAuth = subscribeAuthSessionGeneration(retire);
    const stopVault = subscribeVaultSessionEpoch(retire);
    return () => {
      lifetime.current += 1;
      stopAuth();
      stopVault();
    };
  }, [isVaultUnlocked, open, peerPersonRef, userId, vaultOwnerToken]);

  const precision: "precise" | "approximate" =
    account.settings?.precision === "approximate" ? "approximate" : "precise";
  const sharingOff = account.settings?.sharing_state === "off";

  useEffect(() => {
    if (!open) {
      pendingShareRef.current = null;
      setError(null);
      setSubmitting(false);
      return;
    }
    if (!vaultOwnerToken || !isVaultUnlocked || !peerPersonRef) {
      setRecipient(null);
      return;
    }
    let active = true;
    setLoadingRecipient(true);
    setError(null);
    void (async () => {
      try {
        let matched: OneLocationRecipient | null = null;
        for (let page = 1; ; page += 1) {
          const result = await OneLocationService.listRecipientsPage({
            vaultOwnerToken,
            page,
            limit: 50,
          });
          if (!active) return;
          matched =
            result.items.find(
              (item) =>
                item.publicPersonRef === peerPersonRef &&
                item.userId !== userId,
            ) ?? null;
          if (matched || !result.hasMore) break;
          if (result.page !== page || !result.items.length) break;
        }
        if (active) setRecipient(matched);
      } catch {
        if (active) {
          setRecipient(null);
          setError("Could not check location encryption readiness right now.");
        }
      } finally {
        if (active) setLoadingRecipient(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [isVaultUnlocked, open, peerPersonRef, userId, vaultOwnerToken]);

  const recipientReady = Boolean(
    recipient &&
      recipient.canReceiveLocation &&
      recipient.keyId &&
      recipient.publicKeyJwk,
  );

  const canSubmit = Boolean(
    isVaultUnlocked &&
      vaultOwnerToken &&
      userId &&
      !loadingRecipient &&
      recipientReady &&
      !sharingOff &&
      !submitting,
  );

  const handleSubmit = async () => {
    if (!canSubmit || !vaultOwnerToken || !userId || !recipient) return;
    const generation = lifetime.current;
    const authGeneration = getAuthSessionGeneration();
    const vaultEpoch = snapshotVaultSessionEpoch();
    const isCurrent = () => lifetime.current === generation && currentScope.current.open &&
      getAuthSessionGeneration() === authGeneration && isVaultSessionEpochCurrent(vaultEpoch) &&
      currentScope.current.userId === userId && currentScope.current.vaultOwnerToken === vaultOwnerToken &&
      currentScope.current.isVaultUnlocked && currentScope.current.peerPersonRef === peerPersonRef;
    const fingerprint = `${peerPersonRef}:${recipient.userId}:${recipient.keyId}:${duration}:${precision}`;
    if (pendingShareRef.current?.fingerprint !== fingerprint) {
      pendingShareRef.current = {
        fingerprint,
        clientOperationId: newLocationOperationId(),
        clientMessageId: stableUuid(),
        grantId: null,
      };
    }
    const pending = pendingShareRef.current;
    setSubmitting(true);
    setError(null);
    try {
      let grantId = pending.grantId;
      if (!grantId) {
        const point = await OneLocationService.captureCurrentPosition({
          fresh: true,
        });
        if (!isCurrent()) return;
        const coarsened = coarsenPoint(point, precision);
        const envelope = tagEnvelopePrecision(
          await encryptLocationForRecipient({
            point: coarsened,
            recipientPublicKeyJwk: recipient.publicKeyJwk!,
            recipientKeyId: recipient.keyId!,
          }),
          precision,
        );
        if (!isCurrent()) return;
        const durationFields =
          duration === "until_stopped"
            ? { durationMode: "until_stopped" as const }
            : {
                durationMode: "timed" as const,
                durationHours: Number(duration),
              };
        const created = await OneLocationService.createGrantWithEnvelope({
          vaultOwnerToken,
          recipientUserId: recipient.userId,
          recipientKeyId: recipient.keyId!,
          ...durationFields,
          clientOperationId: pending.clientOperationId,
          confirmedAt: new Date().toISOString(),
          envelope,
          shareKind: "share",
          isEffectCurrent: isCurrent,
        });
        if (!isCurrent()) return;
        grantId = created.grant.id;
        pending.grantId = grantId;
        // The service publishes the receipt under its captured actor/epoch.
        // Mounted cards observe that resource; this callback must not replay
        // an older active result over a newer replacement or Stop response.
      }

      await onSendOpaqueMessage(
        formatLocationShareReference(grantId),
        pending.clientMessageId,
      );
      if (!isCurrent()) return;
      pendingShareRef.current = null;
      onOpenChange(false);
    } catch (caught) {
      if (!isCurrent()) return;
      const code = apiErrorCode(caught);
      if (code === "LOCATION_SHARING_OFF") {
        setError(
          "Location sharing is currently turned off in your Location settings.",
        );
      } else {
        setError(
          caught instanceof Error && caught.message
            ? caught.message
            : "Could not share your location right now. Please try again.",
        );
      }
    } finally {
      if (isCurrent()) setSubmitting(false);
    }
  };

  return (
    <Dialog
      modal
      open={open}
      onOpenChange={(next) => !submitting && onOpenChange(next)}
    >
      <IllustratedRequestContent
        intent="location"
        title="Share live location"
        description={`To ${peerDisplayName}`}
        showCloseButton={!submitting}
        data-one-type-scale="16-14-12"
        data-messages-type-scale
        className="consent-presentation-surface"
      >
        <IllustratedRequestBody>
          <div className="space-y-3">
            {!isVaultUnlocked ? (
              <p role="status" className="text-sm text-muted-foreground">
                Unlock your vault to share your location.
              </p>
            ) : sharingOff ? (
              <p role="alert" className="text-sm text-destructive">
                Turn on location sharing in Location settings first.
              </p>
            ) : loadingRecipient ? (
              <p role="status" className="text-sm text-muted-foreground">
                Checking if {peerDisplayName} can receive your location
              </p>
            ) : !recipientReady ? (
              <p role="status" className="text-sm text-muted-foreground">
                {peerDisplayName} needs to unlock their vault before receiving your location.
              </p>
            ) : (
              <fieldset disabled={submitting} className="space-y-2">
                <legend className="text-sm font-medium">Duration</legend>
                <SegmentedControl
                  ariaLabel="Location share duration"
                  mobileColumns={2}
                  className="w-full max-sm:rounded-[25px] max-sm:[&_[role=radio]]:rounded-[22px]"
                  value={duration}
                  options={LOCATION_DURATION_OPTIONS}
                  onValueChange={(value) => {
                    setDuration(value as LocationDurationChoice);
                    setError(null);
                  }}
                  size="sm"
                />
                <p className="text-sm text-muted-foreground">
                  {precision === "approximate" ? "Approximate area." : "Precise location."} You can stop sharing anytime.
                </p>
                <p className="text-xs text-muted-foreground">
                  If you already have an active live share with {peerDisplayName}, starting a new one replaces it.
                </p>
              </fieldset>
            )}

            {error ? (
              <p
                role="alert"
                data-testid="dm-location-share-error"
                className="text-sm text-destructive"
              >
                {error}
              </p>
            ) : null}
          </div>
        </IllustratedRequestBody>
        <IllustratedRequestActions>
          <FlowActionGroup
            secondary={
              <Button
                type="button"
                variant="none"
                effect="fade"
                disabled={submitting}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
            }
            primary={
              <Button
                type="button"
                variant={canSubmit ? "blue-gradient" : "muted"}
                effect="fill"
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
                data-testid="dm-location-share-submit"
              >
                {submitting ? <span role="status">Sharing</span> : "Share location"}
              </Button>
            }
          />
        </IllustratedRequestActions>
      </IllustratedRequestContent>
    </Dialog>
  );
}

/**
 * In-thread Plane C governed Wallet card sharing dialog (#10600 Phase 1a).
 *
 * Strictly enforces `VaultItemGovernance.shareable === true` (default `false`):
 * non-shareable cards and raw card secrets are never offered. Issues a
 * time-bounded, revocable encrypted lease via `WalletCardAccessService.share`,
 * which atomically posts `[wallet-access:<grantId>]` into the People thread.
 */
export function DirectMessageWalletShareDialog({
  open,
  onOpenChange,
  peerPersonRef,
  peerDisplayName,
  onShared,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  peerPersonRef: string;
  peerDisplayName: string;
  onShared: (grantId: string | null) => void;
}) {
  const { user, userId } = useAuth();
  const { vaultKey, vaultOwnerToken, isVaultUnlocked } = useVault();

  const [shareableCards, setShareableCards] = useState<WalletCardSummary[]>([]);
  const walletVisit = useMemo(() => ({ open, userId, vaultKey, vaultOwnerToken, isVaultUnlocked, peerPersonRef }),
    [open, userId, vaultKey, vaultOwnerToken, isVaultUnlocked, peerPersonRef]);
  const currentWalletVisit = useRef(walletVisit); currentWalletVisit.current = walletVisit;
  const [setup, setSetup] = useState<{ visit: object; mode: "add" | "configure" } | null>(null);
  const setupMode = setup?.visit === walletVisit ? setup.mode : null;
  const setupWrite = useRef<{ visit: object; pending: boolean } | null>(null);
  const setupTrigger = useRef<HTMLButtonElement | null>(null);
  const walletPicker = useRef<HTMLDivElement | null>(null);
  const pendingSetupFocus = useRef<object | null>(null);
  const previousSetup = useRef<{ visit: object; mode: "add" | "configure" | null } | null>(null);
  const [cardRevision, setCardRevision] = useState(0);
  const [totalCardCount, setTotalCardCount] = useState(0);
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [durationValue, setDurationValue] = useState<string>("15");
  const [loadingCardRead, setLoadingCards] = useState(false);
  const [cardSnapshot, setCardSnapshot] = useState<{ visit: object; revision: number } | null>(null);
  const loadingCards = loadingCardRead || cardSnapshot?.visit !== walletVisit || cardSnapshot.revision !== cardRevision;
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const attemptRef = useRef<{ fingerprint: string; requestId: string } | null>(null);

  useLayoutEffect(() => {
    const previous = previousSetup.current;
    previousSetup.current = { visit: walletVisit, mode: setupMode };
    if (previous?.visit !== walletVisit) pendingSetupFocus.current = null;
    else if (previous.mode && !setupMode) pendingSetupFocus.current = walletVisit;
    if (pendingSetupFocus.current === walletVisit && !setupMode && !loadingCards) {
      pendingSetupFocus.current = null;
      const target = setupTrigger.current ?? walletPicker.current?.querySelector<HTMLElement>('button[aria-pressed="true"],button:not([disabled])');
      target?.focus();
    }
  }, [walletVisit, setupMode, loadingCards]);

  useEffect(() => {
    if (!open) {
      attemptRef.current = null;
      setError(null);
      setSubmitting(false);
      return;
    }
    if (!userId || !vaultKey || !vaultOwnerToken || !isVaultUnlocked) {
      setShareableCards([]);
      setTotalCardCount(0);
      setSelectedCardId(null);
      return;
    }
    let active = true;
    setLoadingCards(true);
    setError(null);
    void (async () => {
      try {
        const summaries = await WalletService.listCardSummaries({
          userId,
          vaultKey,
          vaultOwnerToken,
        });
        if (!active) return;
        const eligible = summaries.filter(
          (card) => normalizeVaultGovernance(card.governance, "card").shareable === true,
        );
        setTotalCardCount(summaries.length);
        setShareableCards(eligible);
        setCardSnapshot({ visit: walletVisit, revision: cardRevision });
        setSelectedCardId((prev) =>
          prev && eligible.some((card) => card.cardId === prev)
            ? prev
            : (eligible[0]?.cardId ?? null),
        );
      } catch {
        if (active) {
          setShareableCards([]);
          setTotalCardCount(0);
          setSelectedCardId(null);
          setCardSnapshot({ visit: walletVisit, revision: cardRevision });
          setError("Could not load your shareable Wallet cards right now.");
        }
      } finally {
        if (active) setLoadingCards(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [isVaultUnlocked, open, userId, vaultKey, vaultOwnerToken, cardRevision, walletVisit]);

  const selectedCard = useMemo(
    () => shareableCards.find((card) => card.cardId === selectedCardId) ?? null,
    [selectedCardId, shareableCards],
  );

  const selectedDuration = useMemo(
    () =>
      WALLET_DURATION_OPTIONS.find((item) => item.value === durationValue) ??
      WALLET_DURATION_OPTIONS[1]!,
    [durationValue],
  );

  const canSubmit = Boolean(
    user &&
      userId &&
      vaultKey &&
      vaultOwnerToken &&
      isVaultUnlocked &&
      !loadingCards &&
      selectedCard &&
      normalizeVaultGovernance(selectedCard.governance, "card").shareable === true &&
      !submitting,
  );

  const handleSubmit = async () => {
    if (!canSubmit || !user || !userId || !vaultKey || !vaultOwnerToken || !selectedCard) {
      return;
    }
    // Fail-closed re-check of Plane C governance posture before creating a lease.
    if (normalizeVaultGovernance(selectedCard.governance, "card").shareable !== true) {
      setError("Only cards you allow for sharing in your vault can be sent.");
      return;
    }

    const fingerprint = `${peerPersonRef}:${selectedCard.cardId}:${selectedDuration.minutes}`;
    if (attemptRef.current?.fingerprint !== fingerprint) {
      attemptRef.current = { fingerprint, requestId: stableUuid() };
    }
    const { requestId } = attemptRef.current;

    const epoch = snapshotVaultSessionEpoch();
    const context: CardShareContext = {
      userId,
      vaultKey,
      vaultOwnerToken,
      getIdToken: () => user.getIdToken(),
      isCurrent: () => isVaultSessionEpochCurrent(epoch),
    };

    setSubmitting(true);
    setError(null);
    try {
      const state = await WalletCardAccessService.state(context, selectedCard.cardId);
      if (!context.isCurrent()) return;
      if (!state.eligible) {
        await WalletService.prepareCardSharing({
          ...context,
          cardId: selectedCard.cardId,
        });
      }
      if (!context.isCurrent()) return;
      const encryptedCards = await prepareTemporaryCardShares(
        context,
        selectedCard.cardId,
        [peerPersonRef],
      );
      if (!context.isCurrent()) return;
      const result = await WalletCardAccessService.share(
        context,
        selectedCard.cardId,
        [peerPersonRef],
        selectedDuration.minutes,
        requestId,
        encryptedCards,
      );
      attemptRef.current = null;
      onShared(result.grants[0]?.id ?? null);
      onOpenChange(false);
    } catch (caught) {
      if (
        caught instanceof CardRecipientKeyUnavailableError ||
        caught instanceof CardAccessUnavailableError
      ) {
        setError(caught.message);
      } else {
        setError(
          caught instanceof Error && caught.message
            ? caught.message
            : "Could not share this Wallet card right now. Please try again.",
        );
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      modal
      open={open}
      onOpenChange={(next) => {
        if (!next && setupMode) {
          if (setupWrite.current?.visit !== walletVisit || !setupWrite.current.pending) setSetup(null);
          return;
        }
        if (!submitting) onOpenChange(next);
      }}
    >
      <IllustratedRequestContent
        intent="card"
        title={setupMode ? "Set up card sharing" : `Share a Wallet card with ${peerDisplayName}`}
        description={setupMode ? "Nothing is sent until you share." : "Encrypted access. Stop sharing anytime."}
        showCloseButton={!submitting}
        data-one-type-scale="16-14-12"
        data-messages-type-scale
        className="consent-presentation-surface"
      >
        <IllustratedRequestBody>
          {setupMode ? <MessageWalletCardSetup initialMode={setupMode} peerPersonRef={peerPersonRef}
            onCancel={() => setSetup(null)} onRetire={() => onOpenChange(false)}
            onBusyChange={pending => {
              if (currentWalletVisit.current === walletVisit) setupWrite.current = { visit: walletVisit, pending };
            }}
            onConfigured={cardId => {
              if (currentWalletVisit.current !== walletVisit) return;
              setSelectedCardId(cardId);
              setSetup(null);
              setCardRevision(value => value + 1);
            }} /> : <div ref={walletPicker} className="space-y-3">
            {!isVaultUnlocked ? (
              <p role="status" className="text-sm text-muted-foreground">
                Unlock your vault to share a card.
              </p>
            ) : loadingCards ? (
              <p role="status" className="text-sm text-muted-foreground">
                Loading cards
              </p>
            ) : shareableCards.length === 0 ? (
              <><p
                role="status"
                data-testid="dm-wallet-share-empty"
                className="text-sm text-muted-foreground"
              >
                {totalCardCount > 0
                  ? "Cards are private by default. Allow sharing on one first."
                  : "Add a card to your wallet first."}
              </p>
              {error ? <Button ref={setupTrigger} type="button" variant="none" size="compact" className="rounded-full border border-border/80 bg-background/80 px-4" onClick={() => setCardRevision(value => value + 1)}>Retry loading cards</Button>
                : <Button ref={setupTrigger} type="button" variant="none" size="compact" className="rounded-full border border-border/80 bg-background/80 px-4" disabled={!userId || !vaultKey || !vaultOwnerToken}
                  onClick={() => {
                    setSetup({ visit: walletVisit, mode: totalCardCount ? "configure" : "add" });
                  }}>
                  {totalCardCount ? "Choose a card" : "Add a card"}
                </Button>}
              </>
            ) : (
              <>
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-muted-foreground">
                    Choose a card
                  </p>
                  <div className="space-y-1.5">
                    {shareableCards.map((card) => {
                      const active = card.cardId === selectedCardId;
                      const label =
                        card.nickname ||
                        `${card.brand.toUpperCase()} •••• ${card.last4}`;
                      return (
                        <button
                          key={card.cardId}
                          type="button"
                          disabled={submitting}
                          data-testid={`dm-wallet-share-card-${card.cardId}`}
                          aria-pressed={active}
                          onClick={() => {
                            setSelectedCardId(card.cardId);
                            setError(null);
                          }}
                          className={`flex w-full items-center justify-between rounded-xl border px-3 py-2 text-left text-sm transition-colors ${
                            active
                              ? "border-primary bg-primary/10 text-foreground"
                              : "border-border bg-card text-foreground hover:bg-muted"
                          }`}
                        >
                          <span className="font-medium">{label}</span>
                          <span className="text-xs text-muted-foreground">
                            •••• {card.last4}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <fieldset disabled={submitting} className="space-y-1.5">
                  <legend className="text-sm font-medium">Access duration</legend>
                  <SegmentedControl
                    ariaLabel="Wallet card lease duration"
                    value={durationValue}
                    options={WALLET_DURATION_OPTIONS.map(({ value, label }) => ({
                      value,
                      label,
                    }))}
                    onValueChange={(value) => {
                      setDurationValue(value);
                      setError(null);
                    }}
                    size="sm"
                  />
                </fieldset>
              </>
            )}

            {error ? (
              <p
                role="alert"
                data-testid="dm-wallet-share-error"
                className="text-sm text-destructive"
              >
                {error}
              </p>
            ) : null}
          </div>}
        </IllustratedRequestBody>
        {!setupMode ? <IllustratedRequestActions>
          <FlowActionGroup
            secondary={
              <Button
                type="button"
                variant="none"
                effect="fade"
                disabled={submitting}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
            }
            primary={
              <Button
                type="button"
                variant={canSubmit ? "blue-gradient" : "muted"}
                effect="fill"
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
                data-testid="dm-wallet-share-submit"
              >
                {submitting ? <span role="status">Sharing</span> : "Share card"}
              </Button>
            }
          />
        </IllustratedRequestActions> : null}
      </IllustratedRequestContent>
    </Dialog>
  );
}
