"use client";
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Native People composer dialogs for initiating hussh-native requests directly
 * inside a People conversation (#10600 Phase 1):
 * - Scoped answer or document request (`AnswerRequestService.create`)
 * - Scoped information / consent request (`PersonInformationRequestDialog`)
 *
 * Both flows preserve client-generated idempotency keys so retries never create
 * duplicate requests or duplicate opaque reference messages in the thread.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import {
  AnswerRequestService,
  type AnswerFormatPreference,
} from "@/lib/services/answer-request-service";
import {
  PersonProfileService,
  type InformationRequestPrice,
  type RequestablePersonScope,
} from "@/lib/services/person-profile-service";
import { usePersonInformationRequest } from "@/lib/consent/use-person-information-request";
import { PersonInformationRequestDialog } from "@/components/connections/person-information-request-dialog";
import { Dialog, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/lib/morphy-ux/button";
import { SegmentedControl } from "@/lib/morphy-ux/ui/segmented-control";
import {
  TaskDialogContent,
  TaskSurfaceBody,
  TaskSurfaceFooter,
  TaskSurfaceHeader,
} from "@/lib/morphy-ux/ui/task-surfaces";
import {
  formatAnswerRequestReference,
  formatInfoRequestReference,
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

const FORMAT_OPTIONS: Array<{ value: AnswerFormatPreference; label: string }> = [
  { value: "either", label: "Answer or doc" },
  { value: "pdf", label: "Document / PDF" },
  { value: "structured", label: "Scoped answer" },
];

export function DirectMessageAnswerRequestDialog({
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
  onSendOpaqueMessage: (content: string, clientMessageId: string) => Promise<void>;
}) {
  const { user } = useAuth();
  const [question, setQuestion] = useState("");
  const [formatPreference, setFormatPreference] =
    useState<AnswerFormatPreference>("either");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Keep one idempotent request+message pair per unchanged draft so retry never duplicates.
  const idempotencyRef = useRef<{
    fingerprint: string;
    clientRequestId: string;
    clientMessageId: string;
  } | null>(null);

  useEffect(() => {
    if (!open) {
      setError(null);
      return;
    }
  }, [open]);

  const trimmed = question.trim();
  const canSubmit = trimmed.length >= 6 && trimmed.length <= 500 && !submitting;

  const handleSubmit = async () => {
    if (!user || !canSubmit) return;
    const fingerprint = `${peerPersonRef}:${formatPreference}:${trimmed}`;
    if (idempotencyRef.current?.fingerprint !== fingerprint) {
      idempotencyRef.current = {
        fingerprint,
        clientRequestId: stableUuid(),
        clientMessageId: stableUuid(),
      };
    }
    const { clientRequestId, clientMessageId } = idempotencyRef.current;
    setSubmitting(true);
    setError(null);
    try {
      const idToken = await user.getIdToken();
      const { start, end } = defaultDateWindow();
      const { requestId } = await AnswerRequestService.create(
        idToken,
        peerPersonRef,
        {
          question: trimmed,
          periodStart: start,
          periodEnd: end,
          engagementMode: "owner_deferred",
          formatPreference,
        },
        { clientRequestId },
      );
      await onSendOpaqueMessage(
        formatAnswerRequestReference(requestId),
        clientMessageId,
      );
      idempotencyRef.current = null;
      setQuestion("");
      onOpenChange(false);
    } catch (caught) {
      setError(
        caught instanceof Error && caught.message
          ? caught.message
          : "Could not send this request. Retry to safely check the same request.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog modal open={open} onOpenChange={(next) => !submitting && onOpenChange(next)}>
      <TaskDialogContent className="consent-presentation-surface">
        <TaskSurfaceHeader>
          <DialogTitle>Request answer or document from {peerDisplayName}</DialogTitle>
          <DialogDescription>
            {peerDisplayName} reviews your request first and taps Prepare with One when ready. No background wake-ups or silent access.
          </DialogDescription>
        </TaskSurfaceHeader>
        <TaskSurfaceBody>
          <div className="space-y-3">
            <label className="block space-y-1.5 text-sm font-medium">
              What do you need?
              <Textarea
                value={question}
                onChange={(event) => {
                  setQuestion(event.target.value);
                  setError(null);
                }}
                disabled={submitting}
                rows={3}
                minLength={6}
                maxLength={500}
                placeholder="e.g. Please share your latest W-9 PDF or confirm your current billing address."
                data-testid="dm-answer-request-input"
              />
              <span className="text-xs font-normal text-muted-foreground">
                At least 6 characters. Shared as a live encrypted card in this thread.
              </span>
            </label>

            <fieldset disabled={submitting} className="space-y-1.5">
              <legend className="text-sm font-medium">Preferred format</legend>
              <SegmentedControl
                ariaLabel="Preferred format"
                value={formatPreference}
                options={FORMAT_OPTIONS}
                onValueChange={(value) =>
                  setFormatPreference(value as AnswerFormatPreference)
                }
                size="sm"
              />
            </fieldset>

            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </div>
        </TaskSurfaceBody>
        <TaskSurfaceFooter>
          <Button
            type="button"
            variant="none"
            effect="fade"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="blue-gradient"
            effect="fill"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            data-testid="dm-answer-request-submit"
          >
            {submitting ? "Sending…" : "Send request"}
          </Button>
        </TaskSurfaceFooter>
      </TaskDialogContent>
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
  onSendOpaqueMessage: (content: string, clientMessageId: string) => Promise<void>;
}) {
  const { user } = useAuth();
  const { isVaultUnlocked } = useVault();
  const infoRequest = usePersonInformationRequest(peerPersonRef);
  const [availableScopes, setAvailableScopes] = useState<RequestablePersonScope[]>([]);
  const [selectedScopeRefs, setSelectedScopeRefs] = useState<string[]>([]);
  const [loadingScopes, setLoadingScopes] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [purpose, setPurpose] = useState("");
  const [durationHours, setDurationHours] = useState(24);
  const [price, setPrice] = useState<InformationRequestPrice | null>(null);
  const messageIdRef = useRef<{ bundleId: string; clientMessageId: string } | null>(null);

  useEffect(() => {
    if (!open || !user || !peerPersonRef) return;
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
  }, [open, peerPersonRef, user]);

  const selectedScopes = useMemo(
    () => availableScopes.filter((s) => selectedScopeRefs.includes(s.scopeRef)),
    [availableScopes, selectedScopeRefs],
  );

  const toggleScope = (scopeRef: string) => {
    setSelectedScopeRefs((prev) =>
      prev.includes(scopeRef)
        ? prev.filter((item) => item !== scopeRef)
        : [...prev, scopeRef],
    );
  };

  const canSubmit = Boolean(
    isVaultUnlocked &&
      infoRequest.available &&
      selectedScopes.length > 0 &&
      selectedScopes.length <= 50 &&
      purpose.trim().length >= 8 &&
      purpose.trim().length <= 500 &&
      !infoRequest.pending,
  );

  const handleSubmit = async () => {
    const submitted = await infoRequest.submitWithReceipt({
      scopeRefs: selectedScopes.map((s) => s.scopeRef),
      purpose,
      durationHours,
      priceBinding: price?.binding,
    });
    if (!submitted) return;
    const bundleId = submitted.bundle.bundleId;
    if (messageIdRef.current?.bundleId !== bundleId) {
      messageIdRef.current = { bundleId, clientMessageId: stableUuid() };
    }
    try {
      await onSendOpaqueMessage(
        formatInfoRequestReference(bundleId),
        messageIdRef.current.clientMessageId,
      );
      messageIdRef.current = null;
      setPurpose("");
      onOpenChange(false);
    } catch {
      // Leave dialog open so user can retry safely without creating a second request.
    }
  };

  return (
    <PersonInformationRequestDialog
      open={open}
      onOpenChange={onOpenChange}
      displayName={peerDisplayName}
      scopes={selectedScopes}
      personRef={peerPersonRef}
      onPriceChange={setPrice}
      purpose={purpose}
      durationHours={durationHours}
      onPurposeChange={setPurpose}
      onDurationChange={setDurationHours}
      requesting={infoRequest.pending}
      canSubmit={canSubmit}
      onSubmit={() => void handleSubmit()}
      testIdPrefix="dm-info-request"
    >
      {!isVaultUnlocked ? (
        <p role="status" className="text-sm text-muted-foreground">
          Unlock your vault before sending a scoped information request.
        </p>
      ) : loadingScopes ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading available information fields…
        </p>
      ) : loadError ? (
        <p role="alert" className="text-sm text-destructive">
          {loadError}
        </p>
      ) : availableScopes.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {peerDisplayName} has not listed any requestable profile scopes yet. Use &ldquo;Ask or request document&rdquo; instead.
        </p>
      ) : (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted-foreground">
            Choose fields to request
          </p>
          <div className="flex flex-wrap gap-1.5">
            {availableScopes.slice(0, 12).map((scope) => {
              const active = selectedScopeRefs.includes(scope.scopeRef);
              return (
                <button
                  key={scope.scopeRef}
                  type="button"
                  onClick={() => toggleScope(scope.scopeRef)}
                  className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
                    active
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-card text-foreground hover:bg-muted"
                  }`}
                >
                  {scope.label || scope.scopeRef}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {infoRequest.error ? (
        <p role="alert" className="text-sm text-destructive">
          {infoRequest.error}
        </p>
      ) : null}
    </PersonInformationRequestDialog>
  );
}
