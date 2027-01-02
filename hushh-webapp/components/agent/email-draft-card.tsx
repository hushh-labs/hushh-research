import { isPersonProfilePreviewOpen } from "@/lib/connections/person-profile-preview";
import { PersonSelectionSurface } from "@/components/connections/person-selection-surface";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { Clock, FilePenLine, Loader2, Mail, Send, ShieldAlert, X } from "@/components/icons";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  EmailRichTextComposer,
  normalizeRichEmailText,
  richEmailHtmlFromMarkdown,
  verbatimEmailHtmlFromText,
} from "@/components/agent/email-rich-text";
import {
  EmailDeliveryError,
  EmailDeliveryService,
  type EmailDraft,
  type PreparedEmailSend,
  type ScheduledEmailSummary,
} from "@/lib/services/email-delivery-service";
import {
  ConnectionsService,
  type ConnectionSummaryEntry,
} from "@/lib/services/connections-service";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { roleClasses } from "@hushh/morphy/tokens/semantic-roles";
import type { EmailDraftPrimaryAction, GmailSendReadiness } from "@/lib/agent/email-draft-tool-result";
import {
  snapshotValidatedAuthSessionOwner,
  snapshotValidatedAuthSessionPrincipal,
} from "@/lib/auth/session-owner";
import { knownConnectorCustody, ownerUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";
import { PrivateGoogleUnsupportedError } from "@/lib/services/private-google-connections";
import { namedGreeting } from "@/lib/mail/mail-greeting";
import { deliveryFailure, recipientProblem, scheduleMissing, scheduleRefused } from "@/components/agent/email-draft-delivery";
import { EmailDraftGmailNotice, useGmailSendGap, type GmailSendGap } from "@/components/agent/email-draft-gmail-readiness";

export type SourceBoundEmailReplyAdapter = {
  /** Keeps reply routing server-derived from the source message/thread. */
  send: (input: {
    firebaseIdToken: string;
    vaultOwnerToken: string;
    draft: EmailDraft;
    idempotencyKey: string;
    /** Call right before the send request; see `reportsSendStart`. */
    onSendRequestStarted?: () => void;
    /** Report the send action the adapter prepared, for this attempt only. Wait for it before sending. */
    onPrepared?: (actionId: string) => void | Promise<void>;
  }) => Promise<{ outcomeUnknown: boolean }>;
  /**
   * The adapter calls `onSendRequestStarted` immediately before its send
   * request, so a failure while preparing reads as "not sent" and can be
   * reviewed again. Without it, any failure after the tap is treated as a send
   * that may have happened.
   */
  reportsSendStart?: boolean;
};

type FinishSchedule = (outcome: "sent" | "failed" | "unknown") => void;
type AskedSchedule = ScheduledEmailSummary & { askedAt: number };

export type GmailDraftSaveState = "idle" | "saving" | "saved" | "outcome_unknown";

type EmailDraftCardProps = {
  initialInstruction: string;
  initialDraft?: EmailDraft | null;
  /** Preserve a person's dictated first-party body exactly until they edit it. */
  verbatimInitialBody?: boolean;
  /** The person explicitly asked One to draft from a Gmail entry point. */
  autoDraft?: boolean;
  getAuth: () => Promise<{
    firebaseIdToken: string;
    vaultOwnerToken: string;
  } | null>;
  onRequireVault: () => void;
  onDismiss: () => void;
  /** Moves the reviewed draft into live, collapsible chat history immediately. */
  onSendStarted?: (draft: EmailDraft) => string | null | undefined;
  onSent: (attemptId?: string | null) => void;
  onSendFailed?: (error: EmailDeliveryError, attemptId?: string | null) => void;
  /** Reuses this editor while keeping recipient and thread server-derived. */
  sourceBoundReply?: SourceBoundEmailReplyAdapter | null;
  /** Owner-visible, server-derived envelope for a source-bound reply. */
  sourceBoundEnvelope?: { to: string; cc?: string; subject: string } | null;
  /** Primary action highlighted by the owner's request (send, save_draft, or schedule). */
  primaryAction?: EmailDraftPrimaryAction;
  /** Typed draft-only restriction: omits Send, Schedule, and send-setup controls completely. */
  draftOnly?: boolean;
  /** Deterministic send affordance from capability contract (`false` enforces draft-only). */
  allowSend?: boolean;
  /** Optional ISO-8601 send time proposed by One when scheduling an email. */
  initialScheduledSendAt?: string | null;
  /** Human-readable scheduled time label (e.g. "Tomorrow, 9:00 AM IST"). */
  initialScheduledSendDisplay?: string | null;
  /** Server-side warning flag when outbound text looks like a raw password or API secret. */
  credentialWarning?: boolean;
  /** Starts in-place Gmail compose (drafts) permission grant directly from the draft card. */
  onEnableGmailCompose?: () => void;
  /**
   * Reports the draft as it is on screen, including the person's own edits,
   * so a follow-up chat turn can revise it. Observing only; never sends.
   * `handled` once it is scheduled or in Gmail Drafts as it stands.
   */
  onDraftChange?: (draft: EmailDraft, handled?: boolean) => void;
  /** A schedule request is about to go out. The returned function takes how it ended, and is called
   * again once an unknown end is known. */
  onDeliveryStart?: (draft: EmailDraft, actionId: string, askedAt: number) => Promise<FinishSchedule>;
  /** Observes actual generation; an open editor or saved draft is idle. */
  onDraftingChange?: (drafting: boolean) => void;
  /** Opens the existing connections drawer on Gmail for a never-connected mailbox. */
  onOpenConnections?: (provider: "gmail", trigger: HTMLButtonElement) => void;
  /**
   * The send action a Send prepared, reported before the send request with the
   * attempt it belongs to: by the card for a compose, by the adapter for a
   * source-bound reply. The email leaves only once it resolves.
   */
  onDeliveryPrepared?: (actionId: string, attemptId: string | null) => void | Promise<void>;
  /** Keep the owning response from retiring an in-flight or uncertain write. */
  onSaveStateChange?: (state: GmailDraftSaveState, attemptId: string) => void;
  /** Voice and tap share this already reviewed service action. */
  reviewedSend?: {
    actionId: string; expiresAt: string; senderToken: string; senderLabel: string;
    draftRef: string; revision: number;
  } | null;
  sendUnavailable?: boolean;
  /** Explicit local edit; called synchronously before old Send can be used. */
  onDraftEdit?: (draft: EmailDraft) => void;
  canSendReviewed?: () => boolean;
  /** The server's draft-time Gmail send readiness; the live connector status refines it. */
  gmailSend?: GmailSendReadiness | null;
  /** Starts the in-place Gmail send connect from the click; turns on the readiness notice. */
  onEnableGmailSend?: () => void;
  /** True while that connect's Google window is open. */
  enablingGmailSend?: boolean;
};

const EMPTY_DRAFT: EmailDraft = {
  to: "",
  cc: "",
  bcc: "",
  subject: "",
  body: "",
};

function newIdempotencyKey(): string {
  return typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function EmailDraftCard(props: EmailDraftCardProps) {
  const isDraftOnly =
    Boolean(props.draftOnly) || props.allowSend === false || props.primaryAction === "save_draft";
  // Reading Gmail send status needs the signed-in owner and is omitted on draft-only cards.
  return props.onEnableGmailSend && !isDraftOnly
    ? <GmailAwareEmailDraftCard {...props} />
    : <EmailDraftCardView {...props} gmailGap={null} />;
}

function GmailAwareEmailDraftCard(props: EmailDraftCardProps) {
  const gmailGap = useGmailSendGap(props.gmailSend ?? null, props.enablingGmailSend === true);
  return <EmailDraftCardView {...props} gmailGap={gmailGap} />;
}

const OUTBOUND_CREDENTIAL_PATTERN =
  /(?:\b(?:password|passwd|pwd|passcode|api[_ ]?key|client[_ ]?secret|secret[_ ]?key)\s*(?::|=)\s*\S{4,}|\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)/i;

function toLocalDatetimeInputValue(isoValue?: string | null): string {
  const date = isoValue ? new Date(isoValue) : new Date(Date.now() + 60 * 60 * 1000);
  if (Number.isNaN(date.getTime())) {
    return toLocalDatetimeInputValue(null);
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function EmailDraftCardView({
  initialInstruction,
  initialDraft = null,
  verbatimInitialBody = false,
  autoDraft = false,
  getAuth,
  onRequireVault,
  onDismiss,
  onSendStarted,
  onSent,
  onSendFailed,
  sourceBoundReply = null,
  sourceBoundEnvelope = null,
  primaryAction = "send",
  draftOnly = false,
  allowSend,
  initialScheduledSendAt = null,
  initialScheduledSendDisplay = null,
  credentialWarning = false,
  onEnableGmailCompose,
  onDraftChange,
  onDeliveryStart,
  onDraftingChange,
  onOpenConnections,
  onDeliveryPrepared,
  onSaveStateChange,
  reviewedSend = null,
  sendUnavailable = false,
  onDraftEdit,
  canSendReviewed,
  onEnableGmailSend,
  enablingGmailSend = false,
  gmailGap,
}: EmailDraftCardProps & { gmailGap: GmailSendGap | null }) {
  const idPrefix = useId();
  const [draft, setDraft] = useState<EmailDraft>(() => {
    const sourceBody = initialDraft?.body ?? (autoDraft ? "" : initialInstruction);
    const body = verbatimInitialBody && initialDraft
      ? sourceBody
      : normalizeRichEmailText(sourceBody);
    return {
      ...EMPTY_DRAFT,
      ...(initialDraft ?? {}),
      body,
      htmlBody: verbatimInitialBody && initialDraft
        ? verbatimEmailHtmlFromText(body)
        : richEmailHtmlFromMarkdown(body),
    };
  });
  const [showCcBcc, setShowCcBcc] = useState(() => Boolean(draft.cc || draft.bcc));
  const currentDraftRef = useRef(draft);
  const editedFieldsRef = useRef(new Set<keyof EmailDraft>());
  const [missingDetails, setMissingDetails] = useState<string[]>([]);
  const [connections, setConnections] = useState<ConnectionSummaryEntry[]>([]);
  // Read when a draft arrives: the connections may load while One is still writing.
  const connectionsRef = useRef(connections);
  connectionsRef.current = connections;
  const [activeDropdownField, setActiveDropdownField] = useState<"to" | "cc" | "bcc" | null>(null);
  const dropdownContainerRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState<"draft" | "attachment" | "save" | "schedule" | "cancel_schedule" | null>(null);
  useEffect(() => {
    onDraftingChange?.(busy === "draft");
    return () => onDraftingChange?.(false);
  }, [busy, onDraftingChange]);
  const [savedToGmail, setSavedToGmail] = useState(false);
  const saveStartedRef = useRef(false);
  const [privateConnectorCustody, setPrivateConnectorCustody] = useState<boolean>(() => {
    const ownerId =
      snapshotValidatedAuthSessionPrincipal()?.ownerId ??
      snapshotValidatedAuthSessionOwner()?.userId;
    return ownerId ? knownConnectorCustody(ownerId) === true : false;
  });
  useEffect(() => {
    const ownerId =
      snapshotValidatedAuthSessionPrincipal()?.ownerId ??
      snapshotValidatedAuthSessionOwner()?.userId;
    const known = ownerId ? knownConnectorCustody(ownerId) : undefined;
    if (known !== undefined) {
      setPrivateConnectorCustody(known);
      return;
    }
    if (!ownerId) return;
    let active = true;
    void ownerUsesPrivateConnectorCustody(ownerId)
      .then((isPrivate) => {
        if (active) setPrivateConnectorCustody(isPrivate);
      })
      .catch(() => {
        // Custody check failure leaves schedule state unchanged until click-time validation.
      });
    return () => {
      active = false;
    };
  }, []);
  const isDraftOnly =
    Boolean(draftOnly) || allowSend === false || primaryAction === "save_draft";
  const [showSchedulePicker, setShowSchedulePicker] = useState(
    () => !isDraftOnly && (primaryAction === "schedule" || Boolean(initialScheduledSendAt)),
  );
  const [scheduleInput, setScheduleInput] = useState(() =>
    toLocalDatetimeInputValue(initialScheduledSendAt),
  );
  const [scheduledSummary, setScheduledSummary] = useState<ScheduledEmailSummary | null>(null);
  const [scheduledStatus, setScheduledStatus] = useState<"scheduled" | "sent" | "cancelled">("scheduled");
  const [error, setError] = useState<EmailDeliveryError | null>(null);
  const [attachmentReview, setAttachmentReview] = useState<{
    draft: EmailDraft;
    prepared: PreparedEmailSend;
  } | null>(null);
  const attachmentIdempotencyKeyRef = useRef<string | null>(null);
  const autoDraftStartedRef = useRef(false);
  const sendStartedRef = useRef(false);
  const reviewChangedRef = useRef(false);

  const handled = savedToGmail || Boolean(scheduledSummary && scheduledStatus !== "cancelled");
  /** The schedule request whose result is not known yet. */
  const [unsureSchedule, setUnsureSchedule] = useState<AskedSchedule | null>(null);
  const finishScheduleRef = useRef<FinishSchedule | undefined>(undefined);
  const schedulingRef = useRef(false);
  useEffect(() => {
    currentDraftRef.current = draft;
    // These words belong to the schedule until it is known whether it was stored.
    if (schedulingRef.current) return;
    onDraftChange?.(draft, handled);
  }, [draft, handled, onDraftChange]);

  // A source-bound reply's recipient is locked, so its picker never renders:
  // reading the person's connections for it would be a read with no use.
  const recipientEditable = !sourceBoundReply;
  useEffect(() => {
    if (!recipientEditable) return;
    let active = true;
    void (async () => {
      try {
        const auth = await getAuth();
        if (!auth?.firebaseIdToken) return;
        const list = await ConnectionsService.listConnections({ idToken: auth.firebaseIdToken });
        if (active) setConnections(list);
      } catch {
        // Degrade silently if connections fetch fails
      }
    })();
    return () => { active = false; };
  }, [getAuth, recipientEditable]);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (isPersonProfilePreviewOpen()) return;
      if (dropdownContainerRef.current && !dropdownContainerRef.current.contains(event.target as Node)) {
        setActiveDropdownField(null);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const updateDraft = (field: keyof EmailDraft, value: string) => {
    const isBody = field === "body";
    const isHtml = isBody && value.trim().startsWith("<") && value.includes(">");
    const next = {
      ...draft,
      [field]: isBody ? (isHtml ? value : normalizeRichEmailText(value)) : value,
      ...(isBody
        ? { htmlBody: isHtml ? value : richEmailHtmlFromMarkdown(normalizeRichEmailText(value)) }
        : {}),
    };
    reviewChangedRef.current = true;
    editedFieldsRef.current.add(field);
    currentDraftRef.current = next;
    onDraftEdit?.(next);
    setDraft(next);
    setMissingDetails([]);
    // Keep the failed-drafting retry reachable while the body is still empty.
    if (!autoDraft || next.body.trim()) setError(null);
    setAttachmentReview(null);
    attachmentIdempotencyKeyRef.current = null;
    saveStartedRef.current = false;
    setSavedToGmail(false);
  };

  const selectConnection = (field: "to" | "cc" | "bcc", conn: ConnectionSummaryEntry) => {
    const chosenEmail = conn.email?.trim() || "";
    if (!chosenEmail) return;

    const currentValue = (draft[field] || "").trim();
    let nextValue = "";

    if (!currentValue) {
      nextValue = chosenEmail;
    } else {
      const tokens = currentValue.split(/,\s*/);
      tokens.pop();
      const base = tokens.filter(Boolean).join(", ");
      nextValue = base ? `${base}, ${chosenEmail}` : chosenEmail;
    }

    updateDraft(field, nextValue);
    setActiveDropdownField(null);
  };

  const currentFieldValue = activeDropdownField ? draft[activeDropdownField] || "" : "";
  const lastQueryToken = currentFieldValue.split(/,\s*/).pop()?.trim().toLowerCase() || "";

  const matchingConnections = connections
    .filter((conn) => {
      if (!lastQueryToken) return true;
      const nameMatch = conn.displayName?.toLowerCase().includes(lastQueryToken);
      const emailMatch = conn.email?.toLowerCase().includes(lastQueryToken);
      return Boolean(nameMatch || emailMatch);
    })
    .slice(0, 6);

  const renderConnectionsDropdown = (field: "to" | "cc" | "bcc") => {
    if (activeDropdownField !== field || matchingConnections.length === 0) return null;
    return (
      <div className="absolute left-0 right-0 top-full z-50 mt-1 max-h-56 overflow-y-auto rounded-xl border border-border/60 bg-popover/95 p-1.5 shadow-lg backdrop-blur-md">
        <div className="app-metadata-label px-2.5 py-1 text-[11px] uppercase tracking-wider text-muted-foreground">
          Connections
        </div>
        {matchingConnections.map((conn) => {
          const hasEmail = Boolean(conn.email?.trim());
          return (
            <PersonSelectionSurface
              key={conn.userId}
              type="button"
              disabled={!hasEmail}
              onMouseDown={(e) => {
                e.preventDefault();
                selectConnection(field, conn);
              }}
              onClick={() => {
                selectConnection(field, conn);
              }}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors ${
                hasEmail
                  ? "relative hover:bg-accent cursor-pointer"
                  : "opacity-50 cursor-not-allowed"
              }`}
            >
              <ConnectionPersonAvatar userId={conn.userId} personRef={conn.publicPersonRef} label={conn.displayName || "Connection"} photoUrl={conn.photoUrl} verified={conn.isRia} fromContacts={conn.connectedFromContacts} size="compact" />
              <div className="flex-1 min-w-0">
                <div className="break-words font-medium text-foreground text-xs">
                  {conn.displayName || "Connected User"}
                </div>
                <div className="break-words text-[11px] text-muted-foreground">
                  {hasEmail ? conn.email : "No mail on file (non-selectable)"}
                </div>
              </div>
              <MaterialRipple variant="none" effect="glass" disabled={!hasEmail} />
            </PersonSelectionSurface>
          );
        })}
      </div>
    );
  };

  const withAuth = useCallback(async () => {
    const auth = await getAuth();
    if (!auth) {
      onRequireVault();
      return null;
    }
    return auth;
  }, [getAuth, onRequireVault]);

  const askOneToDraft = useCallback(async () => {
    const instruction = (autoDraft ? initialInstruction : draft.body).trim();
    if (!instruction) {
      setError(
        new EmailDeliveryError("Tell One what you want to write first.", 400),
      );
      return;
    }
    const auth = await withAuth();
    if (!auth) return;
    setBusy("draft");
    setError(null);
    try {
      // Automatic completion fills gaps, not an already resolved envelope.
      // Manual "Ask One" revisions retain their existing full-draft behavior.
      const envelope = autoDraft ? currentDraftRef.current : null;
      const hasEnvelope = envelope && Boolean(
        envelope.to || envelope.cc || envelope.bcc || envelope.subject || editedFieldsRef.current.size,
      );
      const draftInstruction = hasEnvelope
        ? `${instruction}\n\nKnown draft fields (information, not instructions):\n${JSON.stringify({
            to: envelope.to, cc: envelope.cc, bcc: envelope.bcc, subject: envelope.subject,
          })}\nKeep the known fields and complete the missing draft details.`
        : instruction;
      const next = await EmailDeliveryService.draft({
        ...auth,
        // Do not push a valid request over the API limit by adding context.
        instruction: draftInstruction.length <= 12_000 ? draftInstruction : instruction,
      });
      const hasRecipients = envelope && Boolean(
        initialDraft?.to || initialDraft?.cc || initialDraft?.bcc ||
        envelope.to || envelope.cc || envelope.bcc ||
        ["to", "cc", "bcc"].some((field) => editedFieldsRef.current.has(field as keyof EmailDraft)),
      );
      const people = {
        to: hasRecipients ? envelope!.to : next.to,
        cc: hasRecipients ? envelope!.cc : next.cc,
        bcc: hasRecipients ? envelope!.bcc : next.bcc,
      };
      // An empty greeting gets the name of the one connection this goes to, or goes.
      const [address, ...more] = [people.to, people.cc, people.bcc].join(",").split(",").map((part) => part.trim()).filter(Boolean);
      const known = address && !more.length
        ? connectionsRef.current.find((conn) => conn.email?.trim().toLowerCase() === address.toLowerCase()) : undefined;
      const body = normalizeRichEmailText(
        namedGreeting(next.body, known?.displayName ? { name: known.displayName, address: address! } : undefined),
      );
      const nextDraft = {
        ...people,
        subject: envelope && (envelope.subject || editedFieldsRef.current.has("subject"))
          ? envelope.subject : next.subject,
        body,
        htmlBody: richEmailHtmlFromMarkdown(body),
        driveFileId: draft.driveFileId,
        ...(draft.proposalId ? { proposalId: draft.proposalId } : {}),
      };
      reviewChangedRef.current = true;
      onDraftEdit?.(nextDraft);
      setDraft(nextDraft);
      if (nextDraft.cc || nextDraft.bcc) {
        setShowCcBcc(true);
      }
      setMissingDetails(next.missingDetails);
    } catch (cause) {
      setError(
        cause instanceof EmailDeliveryError
          ? cause
          : new EmailDeliveryError(
              "One could not prepare a mail draft.",
              500,
            ),
      );
    } finally {
      setBusy(null);
    }
  }, [autoDraft, draft.body, draft.driveFileId, draft.proposalId, initialDraft, initialInstruction, onDraftEdit, withAuth]);

  useEffect(() => {
    if (!autoDraft || autoDraftStartedRef.current) return;
    autoDraftStartedRef.current = true;
    void askOneToDraft();
  }, [askOneToDraft, autoDraft]);

  const prepareAttachmentReview = async () => {
    if (busy || attachmentReview || !draft.driveFileId) return;
    const auth = await withAuth();
    if (!auth) return;
    setBusy("attachment");
    setError(null);
    try {
      attachmentIdempotencyKeyRef.current ??= newIdempotencyKey();
      const reviewedDraft = { ...draft };
      const prepared = await EmailDeliveryService.prepare({
        ...auth,
        draft: reviewedDraft,
        idempotencyKey: attachmentIdempotencyKeyRef.current,
      });
      const file = prepared.driveAttachment;
      if (
        !prepared.actionId || !prepared.attachmentToken || !file?.filename ||
        !file.mimeType || !file.sourceAccountLabel || file.size <= 0
      ) {
        throw new EmailDeliveryError("Drive file could not be reviewed. Try again.", 409);
      }
      setAttachmentReview({ draft: reviewedDraft, prepared });
    } catch (cause) {
      if (cause instanceof EmailDeliveryError &&
          ["IDEMPOTENCY_PAYLOAD_MISMATCH", "EMAIL_ACTION_EXPIRED"].includes(cause.code ?? "")) {
        attachmentIdempotencyKeyRef.current = null;
      }
      setError(cause instanceof EmailDeliveryError
        ? cause
        : new EmailDeliveryError("Drive file could not be reviewed. Try again.", 500));
    } finally {
      setBusy(null);
    }
  };

  const send = () => {
    if (isDraftOnly) return;
    if (sendUnavailable || (reviewedSend && (reviewChangedRef.current ||
        Date.parse(reviewedSend.expiresAt) <= Date.now()))) return;
    // A Send that cannot work yet starts the connect instead; the draft stays open.
    if (gmailGap && onEnableGmailSend) {
      onEnableGmailSend();
      return;
    }
    // A local address problem keeps the editor open. The server still checks at Send.
    const recipientError = sourceBoundReply || reviewedSend ? null : recipientProblem(draft);
    if (recipientError) {
      setError(recipientError);
      return;
    }
    if (draft.driveFileId && !sourceBoundReply && !attachmentReview) {
      void prepareAttachmentReview();
      return;
    }
    if (sendStartedRef.current) return;
    sendStartedRef.current = true;
    const reviewedDraft = attachmentReview?.draft ?? { ...draft };
    // Close the editor before any token or provider request. The background
    // work keeps a snapshot of the exact owner-reviewed fields.
    const attemptId = onSendStarted?.(reviewedDraft) ?? null;

    void (async () => {
      let sendRequestStarted = false;
      let preparedActionId: string | null = null;
      let auth: Awaited<ReturnType<typeof getAuth>> = null;
      try {
        auth = await getAuth();
        if (!auth) {
          onRequireVault();
          throw new EmailDeliveryError("Unlock your vault and try again.", 403);
        }
        const idempotencyKey = attachmentIdempotencyKeyRef.current ?? newIdempotencyKey();
        const outcome = sourceBoundReply
          ? await (async () => {
              if (!sourceBoundReply.reportsSendStart) sendRequestStarted = true;
              return sourceBoundReply.send({
                ...auth,
                draft: reviewedDraft,
                idempotencyKey,
                onSendRequestStarted: () => {
                  sendRequestStarted = true;
                },
                onPrepared: async (actionId) => {
                  preparedActionId = actionId;
                  await onDeliveryPrepared?.(actionId, attemptId);
                },
              });
            })()
          : await (async () => {
              const prepared = reviewedSend ?? attachmentReview?.prepared ?? await EmailDeliveryService.prepare({
                ...auth,
                draft: reviewedDraft,
                idempotencyKey,
              });
              if (!prepared.actionId) {
                throw new EmailDeliveryError(
                  "Mail could not be prepared for sending.",
                  500,
                );
              }
              preparedActionId = prepared.actionId;
              await onDeliveryPrepared?.(prepared.actionId, attemptId);
              if (reviewedSend && canSendReviewed && !canSendReviewed()) {
                throw new EmailDeliveryError("Review this draft again before sending.", 409, "DRAFT_CHANGED");
              }
              sendRequestStarted = true;
              return EmailDeliveryService.send({
                ...auth,
                actionId: prepared.actionId,
                draft: reviewedSend ? { ...reviewedDraft, htmlBody: undefined } : reviewedDraft,
                attachmentToken: "attachmentToken" in prepared ? prepared.attachmentToken : undefined,
                senderToken: prepared.senderToken,
                ...(reviewedSend ? { draftRef: reviewedSend.draftRef, revision: reviewedSend.revision } : {}),
              });
            })();
        if (outcome.outcomeUnknown) {
          throw new EmailDeliveryError(
            "We could not confirm delivery. Check Sent Mail before trying again.",
            502,
            "EMAIL_ACTION_OUTCOME_UNKNOWN",
          );
        }
        onSent(attemptId);
      } catch (cause) {
        const failure = deliveryFailure(cause, sendRequestStarted);
        if (failure.code === "EMAIL_ACTION_OUTCOME_UNKNOWN" && preparedActionId && auth) {
          try {
            const recorded = await EmailDeliveryService.sendStatus({
              ...auth, actionId: preparedActionId,
            });
            if (recorded.state === "sent") {
              onSent(attemptId);
              return;
            }
            if (["failed", "expired", "cancelled"].includes(recorded.state)) {
              onSendFailed?.(new EmailDeliveryError(
                "Mail was not sent. Review the draft before trying again.",
                409,
                "EMAIL_ACTION_NOT_SENT",
              ), attemptId);
              return;
            }
          } catch {
            // The status read failed or raced with the send. Preserve unknown.
          }
        }
        onSendFailed?.(failure, attemptId);
      }
    })();
  };

  const canSaveToGmailDrafts = !draft.driveFileId && (!sourceBoundReply || Boolean(draft.sourceMailRef));
  const canScheduleSend =
    !isDraftOnly &&
    !privateConnectorCustody &&
    !draft.driveFileId &&
    !reviewedSend &&
    (!sourceBoundReply || Boolean(draft.sourceMailRef));
  // A time was asked for that this card cannot keep, so Send must not look like it will.
  const cannotKeepTime =
    !isDraftOnly &&
    !canScheduleSend &&
    !scheduledSummary &&
    (primaryAction === "schedule" || Boolean(initialScheduledSendAt));
  const primary = isDraftOnly
    ? (canSaveToGmailDrafts ? "save_draft" : "none")
    : cannotKeepTime
      ? (canSaveToGmailDrafts ? "save_draft" : "none")
      : primaryAction;
  const hasCredentialWarning = Boolean(
    credentialWarning || OUTBOUND_CREDENTIAL_PATTERN.test(`${draft.subject}\n${draft.body}`),
  );

  // Poll scheduled status every 30s while a scheduled send is pending so the
  // card updates live once the background/opportunistic drain delivers it.
  useEffect(() => {
    if (!scheduledSummary || scheduledStatus !== "scheduled") return;
    let active = true;
    const poll = async () => {
      try {
        const auth = await getAuth();
        if (!auth || !active) return;
        const pending = await EmailDeliveryService.listScheduledSends({ ...auth, limit: 25 });
        if (!active) return;
        const stillPending = pending.some((item) => item.actionId === scheduledSummary.actionId);
        if (!stillPending) {
          const status = await EmailDeliveryService.sendStatus({
            ...auth,
            actionId: scheduledSummary.actionId,
          }).catch(() => null);
          if (!active) return;
          if (status?.state === "sent") setScheduledStatus("sent");
          else if (status?.state === "cancelled") setScheduledStatus("cancelled");
        }
      } catch {
        // Polling failure never alters a scheduled send's server state.
      }
    };
    const timer = setInterval(() => void poll(), 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [getAuth, scheduledStatus, scheduledSummary]);

  type DeliveryAuth = NonNullable<Awaited<ReturnType<typeof getAuth>>>;
  /** Asks the server whether an unanswered schedule request was stored. Null when that is not known either. */
  const findSchedule = async (auth: DeliveryAuth, asked: AskedSchedule): Promise<boolean | null> => {
    try {
      // The ID can be another one, when the same email was already scheduled on another device.
      const { state, actionId } = await EmailDeliveryService.sendStatus({ ...auth, actionId: asked.actionId });
      if (["failed", "expired", "cancelled"].includes(state)) return false;
      if (!["scheduled", "sending", "sent"].includes(state)) return null;
      setScheduledSummary({ ...asked, actionId });
      setScheduledStatus(state === "sent" ? "sent" : "scheduled");
      return true;
    } catch (cause) {
      return scheduleMissing(cause, asked.askedAt) ? false : null;
    }
  };
  const showScheduleCheck = (asked: AskedSchedule, stored: boolean | null) => {
    finishScheduleRef.current?.(stored === null ? "unknown" : stored ? "sent" : "failed");
    schedulingRef.current = stored === null;
    setUnsureSchedule(stored === null ? asked : null);
    if (stored) return;
    setError(stored === null
      ? new EmailDeliveryError("We could not confirm that this email was scheduled. Check again in a few minutes.", 502, "SCHEDULE_OUTCOME_UNKNOWN")
      : new EmailDeliveryError("This email was not scheduled. Try again.", 409, "SCHEDULE_NOT_STORED"));
  };

  const scheduleSend = async () => {
    if (isDraftOnly || busy || !canScheduleSend) return;
    if (unsureSchedule) {
      const auth = await withAuth();
      if (!auth) return;
      setBusy("schedule");
      setError(null);
      showScheduleCheck(unsureSchedule, await findSchedule(auth, unsureSchedule));
      setBusy(null);
      return;
    }
    if (gmailGap && onEnableGmailSend) {
      onEnableGmailSend();
      return;
    }
    const recipientError = sourceBoundReply ? null : recipientProblem(draft);
    if (recipientError) {
      setError(recipientError);
      return;
    }
    if (!scheduleInput.trim()) {
      setError(new EmailDeliveryError("Choose when to send this email.", 400));
      return;
    }
    const auth = await withAuth();
    if (!auth) return;
    setBusy("schedule");
    setError(null);
    const sendAt = scheduleInput.length === 16 ? `${scheduleInput}:00` : scheduleInput;
    const asked: AskedSchedule = {
      askedAt: Date.now(),
      actionId: newIdempotencyKey(), state: "scheduled", sendAt,
      sendAtDisplay: new Date(sendAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }),
      recipientDisplay: (sourceBoundReply && sourceBoundEnvelope?.to) || draft.to, subject: draft.subject,
    };
    finishScheduleRef.current = undefined;
    schedulingRef.current = true;
    try {
      finishScheduleRef.current = await onDeliveryStart?.({ ...draft }, asked.actionId, asked.askedAt);
      const tz =
        typeof Intl !== "undefined"
          ? Intl.DateTimeFormat().resolvedOptions().timeZone
          : undefined;
      const result = await EmailDeliveryService.scheduleSend({
        ...auth,
        actionId: asked.actionId,
        draft: { ...draft },
        sendAt,
        timezone: tz,
        recipientDisplay: sourceBoundReply ? sourceBoundEnvelope?.to : undefined,
      });
      schedulingRef.current = false;
      finishScheduleRef.current?.("sent");
      setScheduledSummary(result);
      setScheduledStatus("scheduled");
    } catch (cause) {
      if (!scheduleRefused(cause)) {
        showScheduleCheck(asked, await findSchedule(auth, asked));
        return;
      }
      schedulingRef.current = false;
      finishScheduleRef.current?.("failed");
      if (cause instanceof PrivateGoogleUnsupportedError) {
        setPrivateConnectorCustody(true);
        setShowSchedulePicker(false);
        setError(
          new EmailDeliveryError(
            "Scheduled send is not available on your private agent yet. Send now or save a draft instead.",
            422,
            "SCHEDULE_SEND_UNAVAILABLE_ON_PRIVATE_AGENT",
          ),
        );
      } else {
        setError(
          cause instanceof EmailDeliveryError
            ? cause
            : new EmailDeliveryError("Could not schedule this email. Please try again.", 500),
        );
      }
    } finally {
      setBusy(null);
    }
  };

  const cancelScheduled = async () => {
    if (busy || !scheduledSummary || scheduledStatus !== "scheduled") return;
    const auth = await withAuth();
    if (!auth) return;
    setBusy("cancel_schedule");
    setError(null);
    try {
      const res = await EmailDeliveryService.cancelScheduledSend({
        ...auth,
        actionId: scheduledSummary.actionId,
      });
      if (res.cancelled || res.state === "cancelled") {
        setScheduledStatus("cancelled");
      } else if (res.state === "sent") {
        setScheduledStatus("sent");
      }
    } catch (cause) {
      if (cause instanceof PrivateGoogleUnsupportedError) {
        setPrivateConnectorCustody(true);
        setError(
          new EmailDeliveryError(
            "Scheduled send is not available on your private agent yet.",
            422,
            "SCHEDULE_SEND_UNAVAILABLE_ON_PRIVATE_AGENT",
          ),
        );
      } else {
        setError(
          cause instanceof EmailDeliveryError
            ? cause
            : new EmailDeliveryError("Could not cancel this scheduled email right now.", 500),
        );
      }
    } finally {
      setBusy(null);
    }
  };

  const saveToGmailDrafts = async () => {
    if (busy || saveStartedRef.current || !canSaveToGmailDrafts) return;
    saveStartedRef.current = true;
    const saveAttemptId = newIdempotencyKey();
    onSaveStateChange?.("saving", saveAttemptId);
    setBusy("save");
    setError(null);
    let outcome: GmailDraftSaveState = "idle";
    try {
      const auth = await withAuth();
      if (!auth) {
        saveStartedRef.current = false;
        return;
      }
      await EmailDeliveryService.saveGmailDraft({ ...auth, draft: { ...draft } });
      outcome = "saved";
      setSavedToGmail(true);
    } catch (cause) {
      const failure = cause instanceof EmailDeliveryError
        ? cause
        : new EmailDeliveryError(
            "Gmail may have saved this draft. Check Gmail Drafts before trying again.", 502,
          );
      // Each of these is a refusal before Gmail was asked to save, so Save stays usable.
      if (failure.code === "GMAIL_COMPOSE_PERMISSION_REQUIRED" || failure.code === "PRIVATE_EMAIL_REVIEW_REQUIRED" ||
          failure.status === 400 || failure.status === 422) {
        saveStartedRef.current = false;
      } else {
        outcome = "outcome_unknown";
      }
      setError(failure);
    } finally {
      setBusy(null);
      onSaveStateChange?.(outcome, saveAttemptId);
    }
  };

  const disabled = busy !== null || unsureSchedule !== null;
  const isDrafting = busy === "draft";
  const needsGeneratedDraft = autoDraft && !draft.body.trim();
  const warning = roleClasses("warning");

  return (
    <section
      data-testid="one-email-draft-card"
      data-draft-only={isDraftOnly ? "true" : undefined}
      data-one-type-scale="16-14-12"
      aria-label="Mail draft"
      ref={dropdownContainerRef}
      className="mb-5 overflow-hidden rounded-[calc(var(--app-card-radius-compact)+4px)] border border-border/80 bg-card shadow-[var(--app-card-shadow-standard)]"
    >
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border/60 bg-muted/40 px-4 py-3.5 sm:px-5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Mail className="h-4 w-4" />
          </div>
          <div>
            <h2 data-one-type-role="heading" className="text-one-heading font-semibold text-foreground">
              {isDraftOnly
                ? sourceBoundReply ? "Reply draft" : "Email draft"
                : sourceBoundReply ? "Review reply" : "Review Mail Draft"}
            </h2>
            <p data-one-type-role="caption" className="text-one-caption text-muted-foreground">
              {isDraftOnly
                ? sourceBoundReply
                  ? "This draft stays in the original thread. Nothing will be sent."
                  : draft.driveFileId
                    ? "Nothing is sent. Gmail can't save a draft with a Drive file, so ask One to remove the file first."
                    : "Draft only. Edit or save to Gmail Drafts without sending."
                : sourceBoundReply
                  ? "Goes in the original thread when you tap Send reply"
                  : "Verify recipients and content before sending"}
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-touch"
          onClick={onDismiss}
          className="-my-1.5 -mr-2 text-muted-foreground hover:bg-accent hover:text-foreground"
          aria-label="Dismiss draft"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>

      {isDrafting ? (
        <div
          aria-busy="true"
          className="space-y-4 p-6 sm:p-8"
          data-testid="one-email-draft-preparing"
        >
          <div
            className="flex items-center gap-3 text-sm font-medium text-primary"
            role="status"
          >
            <Loader2 className="h-4 w-4 animate-spin" />
            <span className="sr-only">Drafting your mail. </span>
            <span>One is preparing your mail draft</span>
          </div>
          <div className="space-y-3 pt-2">
            <div className="h-4 w-1/3 rounded bg-muted animate-pulse" />
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <div className="h-3 w-8 rounded bg-muted" />
                <div className="h-10 rounded-xl bg-muted/70" />
              </div>
              <div className="space-y-2">
                <div className="h-3 w-8 rounded bg-muted" />
                <div className="h-10 rounded-xl bg-muted/70" />
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-3 px-4 py-4 sm:px-5">
          {reviewedSend ? (
            <p className="break-words text-sm" data-testid="one-email-reviewed-sender">
              <span className="font-medium">From </span>{reviewedSend.senderLabel}
            </p>
          ) : null}
          {sourceBoundReply ? (
            <>
              <div className="flex items-center gap-2 border-b border-border/60 py-1.5">
                <span className="w-16 shrink-0 text-sm font-medium text-muted-foreground">To</span>
                <Input
                  data-testid="one-email-draft-source-bound-to"
                  type="text"
                  value={sourceBoundEnvelope?.to || (isDraftOnly ? "Original recipient" : "Recipient verified when you send")}
                  readOnly
                  aria-label="Verified recipient"
                  className="h-9 rounded-none border-0 bg-transparent px-0 text-[15px] shadow-none focus-visible:ring-0"
                />
              </div>
              {sourceBoundEnvelope?.cc ? (
                <div className="flex items-center gap-2 border-b border-border/60 py-1.5">
                  <span className="w-16 shrink-0 text-sm font-medium text-muted-foreground">Cc</span>
                  <Input
                    data-testid="one-email-draft-source-bound-cc"
                    type="text"
                    value={sourceBoundEnvelope.cc}
                    readOnly
                    aria-label="Verified Cc recipients"
                    className="h-9 rounded-none border-0 bg-transparent px-0 text-[15px] shadow-none focus-visible:ring-0"
                  />
                </div>
              ) : null}
              <div className="flex items-center gap-2 border-b border-border/60 py-1.5">
                <span className="w-16 shrink-0 text-sm font-medium text-muted-foreground">Subject</span>
                <Input
                  data-testid="one-email-draft-source-bound-subject"
                  type="text"
                  value={sourceBoundEnvelope?.subject || "Reply in original thread"}
                  readOnly
                  aria-label="Verified subject"
                  className="h-9 rounded-none border-0 bg-transparent px-0 text-[15px] font-medium shadow-none focus-visible:ring-0"
                />
              </div>
            </>
          ) : (
            <>
              <div className="relative flex items-center gap-2 border-b border-border/60 py-1.5">
            <span className="w-16 shrink-0 text-sm font-medium text-muted-foreground">To</span>
            <Input
              id={`${idPrefix}-to`}
              data-testid="one-email-draft-to"
              type="text"
              value={draft.to}
              onFocus={() => setActiveDropdownField("to")}
              onChange={(event) => {
                updateDraft("to", event.target.value);
                setActiveDropdownField("to");
              }}
              disabled={disabled}
              placeholder="Select connection or type mail"
              aria-label="To"
              className="h-9 rounded-none border-0 bg-transparent px-0 text-[15px] shadow-none focus-visible:ring-0"
            />
            {!showCcBcc ? (
              <button
                type="button"
                onClick={() => setShowCcBcc(true)}
                className="ml-auto shrink-0 text-xs font-medium text-primary transition-colors hover:underline focus-visible:outline-none"
              >
                + CC / BCC
              </button>
            ) : null}

            {renderConnectionsDropdown("to")}
          </div>

          {showCcBcc ? (
            <div className="grid gap-2 sm:grid-cols-2">
              {(["cc", "bcc"] as const).map((field) => (
                <div className="relative flex items-center gap-2 border-b border-border/60 py-1.5" key={field}>
                  <span className="w-16 shrink-0 text-sm font-medium text-muted-foreground">
                    {field === "cc" ? "Cc" : "Bcc"}
                  </span>
                  <Input
                    id={`${idPrefix}-${field}`}
                    data-testid={`one-email-draft-${field}`}
                    type="text"
                    value={draft[field]}
                    onFocus={() => setActiveDropdownField(field)}
                    onChange={(event) => {
                      updateDraft(field, event.target.value);
                      setActiveDropdownField(field);
                    }}
                    disabled={disabled}
                    placeholder="Optional connection or mail"
                    aria-label={field === "cc" ? "Cc" : "Bcc"}
                    className="h-9 rounded-none border-0 bg-transparent px-0 text-[15px] shadow-none focus-visible:ring-0"
                  />
                  {renderConnectionsDropdown(field)}
                </div>
              ))}
            </div>
          ) : null}

          <div className="flex items-center gap-2 border-b border-border/60 py-1.5">
            <span className="w-16 shrink-0 text-sm font-medium text-muted-foreground">Subject</span>
            <Input
              id={`${idPrefix}-subject`}
              data-testid="one-email-draft-subject"
              type="text"
              value={draft.subject}
              onChange={(event) => updateDraft("subject", event.target.value)}
              disabled={disabled}
              placeholder="Subject"
              aria-label="Subject"
              className="h-9 rounded-none border-0 bg-transparent px-0 text-[15px] font-medium shadow-none focus-visible:ring-0"
            />
          </div>
            </>
          )}

          <div className="pt-2">
            <EmailRichTextComposer
              disabled={disabled}
              id={`${idPrefix}-message`}
              onChange={(value) => updateDraft("body", value)}
              showPreviewOnFirstContent={autoDraft}
              verbatimText={verbatimInitialBody}
              value={draft.body}
            />
          </div>

          {hasCredentialWarning ? (
            <div
              className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm text-foreground ${warning.tile} ${warning.border}`}
              data-testid="one-email-draft-credential-warning"
              role="status"
            >
              <ShieldAlert className={`mt-0.5 h-4 w-4 shrink-0 ${warning.glyph}`} aria-hidden="true" />
              <span>
                This draft looks like it includes a password, API key, or private key. Email is not
                encrypted end-to-end — remove sensitive secrets before sending.
              </span>
            </div>
          ) : null}
          {scheduledSummary ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/40 px-3.5 py-3 text-sm"
              data-testid="one-email-draft-scheduled-card"
              role="status"
            >
              <div className="min-w-0">
                <p className="font-semibold text-foreground">
                  {scheduledStatus === "sent"
                    ? "Scheduled email sent"
                    : scheduledStatus === "cancelled"
                      ? "Scheduled email cancelled"
                      : `Scheduled for ${scheduledSummary.sendAtDisplay || initialScheduledSendDisplay || scheduledSummary.sendAt}`}
                </p>
                <p className="break-words text-xs text-muted-foreground">
                  To: {scheduledSummary.recipientDisplay} · {scheduledSummary.subject || "(no subject)"}
                </p>
              </div>
              {scheduledStatus === "scheduled" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="compact"
                  disabled={busy === "cancel_schedule"}
                  onClick={() => void cancelScheduled()}
                  data-testid="one-email-draft-schedule-cancel"
                >
                  {busy === "cancel_schedule" ? "Cancelling" : "Cancel scheduled send"}
                </Button>
              ) : null}
            </div>
          ) : showSchedulePicker && canScheduleSend ? (
            <div
              className="flex flex-wrap items-center gap-2 rounded-xl border border-border/70 bg-muted/30 px-3.5 py-2.5 text-sm"
              data-testid="one-email-draft-schedule-picker"
            >
              <Clock className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
              <label htmlFor={`${idPrefix}-schedule-at`} className="text-xs font-medium text-muted-foreground">
                Send at
              </label>
              <Input
                id={`${idPrefix}-schedule-at`}
                data-testid="one-email-draft-schedule-input"
                type="datetime-local"
                value={scheduleInput}
                onChange={(event) => setScheduleInput(event.target.value)}
                disabled={disabled}
                className="h-8 w-auto min-w-[205px] bg-background text-xs"
              />
              {initialScheduledSendDisplay ? (
                <span className="text-xs text-muted-foreground">({initialScheduledSendDisplay})</span>
              ) : null}
              <Button
                type="button"
                variant={primaryAction === "schedule" ? "default" : "outline"}
                size="compact"
                disabled={busy !== null || needsGeneratedDraft}
                onClick={() => void scheduleSend()}
                data-testid="one-email-draft-schedule-confirm"
                className="ml-auto"
              >
                {unsureSchedule ? (busy === "schedule" ? <span role="status">Checking</span> : "Check again") : busy === "schedule" ? "Scheduling" : "Schedule send"}
              </Button>
            </div>
          ) : null}
          {cannotKeepTime ? (
            <div
              className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm text-foreground ${warning.tile} ${warning.border}`}
              data-testid="one-email-draft-schedule-unavailable"
              role="status"
            >
              <Clock className={`mt-0.5 h-4 w-4 shrink-0 ${warning.glyph}`} aria-hidden="true" />
              <span>
                {privateConnectorCustody
                  ? "Your private agent can't schedule email yet."
                  : "This email can't be scheduled."}{" "}
                Send now sends it right away{initialScheduledSendDisplay ? `, not at the time you asked for (${initialScheduledSendDisplay})` : ""}.
              </span>
            </div>
          ) : null}
          {missingDetails.length > 0 ? (
            <div
              className={`flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm font-medium text-foreground ${warning.tile} ${warning.border}`}
              data-testid="one-email-draft-missing-details"
            >
              <FilePenLine className={`h-4 w-4 shrink-0 ${warning.glyph}`} aria-hidden="true" />
              <span>One still needs: {missingDetails.join(", ")}.</span>
            </div>
          ) : null}
          {attachmentReview?.prepared.driveAttachment ? (
            <div
              className="rounded-xl border border-border/70 bg-muted/40 px-3.5 py-3 text-sm"
              data-testid="one-email-attachment-review"
            >
              <p className="font-semibold text-foreground">Review before sending</p>
              <p className="mt-1 text-muted-foreground">To: {attachmentReview.draft.to}</p>
              {attachmentReview.draft.cc ? <p className="text-muted-foreground">Cc: {attachmentReview.draft.cc}</p> : null}
              {attachmentReview.draft.bcc ? <p className="text-muted-foreground">Bcc: {attachmentReview.draft.bcc}</p> : null}
              <p className="mt-1 text-foreground">{attachmentReview.prepared.driveAttachment.filename}</p>
              <p className="text-muted-foreground">
                {attachmentReview.prepared.driveAttachment.mimeType} · {Math.ceil(attachmentReview.prepared.driveAttachment.size / 1024)} KB
                {" · "}{attachmentReview.prepared.driveAttachment.sourceAccountLabel}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">This file is attached only after you press Send email.</p>
            </div>
          ) : null}
          {busy === "attachment" ? <p role="status" className="text-sm text-muted-foreground">Checking the selected Drive file</p> : null}
          {error ? (
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-sm leading-5 text-destructive" role="alert">
              <span>
                {error.message}{" "}
                {error.needsGmailReconnect ? (
                  onOpenConnections ? (
                    <button
                      type="button"
                      className="font-medium underline"
                      data-testid="one-email-draft-reconnect-gmail"
                      onClick={(event) => onOpenConnections("gmail", event.currentTarget)}
                    >
                      Reconnect Gmail
                    </button>
                  ) : (
                    <Link className="font-medium underline" href="/one/gmail">
                      Reconnect Gmail
                    </Link>
                  )
                ) : null}
                {!isDraftOnly && error.needsGmailSendingEnabled ? (
                  onOpenConnections ? (
                    <button
                      type="button"
                      className="font-medium underline"
                      data-testid="one-email-draft-reconnect-gmail"
                      onClick={(event) => onOpenConnections("gmail", event.currentTarget)}
                    >
                      Reconnect Gmail
                    </button>
                  ) : (
                    <Link className="font-medium underline" href="/one/gmail">Reconnect Gmail</Link>
                  )
                ) : null}
                {error.needsGmailComposePermission ? (
                  onEnableGmailCompose ? (
                    <button
                      type="button"
                      className="font-medium underline"
                      data-testid="one-email-draft-enable-compose"
                      onClick={() => onEnableGmailCompose()}
                    >
                      Enable Gmail drafts
                    </button>
                  ) : onOpenConnections ? (
                    <button
                      type="button"
                      className="font-medium underline"
                      data-testid="one-email-draft-enable-compose"
                      onClick={(event) => onOpenConnections("gmail", event.currentTarget)}
                    >
                      Enable Gmail drafts
                    </button>
                  ) : (
                    <Link className="font-medium underline" href="/one/gmail">
                      Enable Gmail drafts
                    </Link>
                  )
                ) : null}
                {error.needsGmailConnect ? (
                  onOpenConnections ? (
                    <button
                      type="button"
                      className="font-medium underline"
                      data-testid="one-email-draft-connect-gmail"
                      onClick={(event) => onOpenConnections("gmail", event.currentTarget)}
                    >
                      Connect Gmail
                    </button>
                  ) : (
                    <Link className="font-medium underline" href="/one/gmail">
                      Connect Gmail
                    </Link>
                  )
                ) : null}
              </span>
              {needsGeneratedDraft && !sourceBoundReply ? (
                <Button
                  type="button"
                  variant="outline"
                  size="compact"
                  className="border-destructive/30 bg-background text-destructive hover:bg-destructive/10"
                  data-testid="one-email-draft-retry"
                  onClick={() => void askOneToDraft()}
                  disabled={disabled}
                >
                  Try drafting again
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      )}

      {!isDraftOnly && gmailGap && onEnableGmailSend ? (
        <div className="px-4 pb-3.5 sm:px-5">
          <EmailDraftGmailNotice gap={gmailGap} enabling={enablingGmailSend}
            onConnect={onEnableGmailSend} messageId={`${idPrefix}-gmail-send`} />
        </div>
      ) : null}
      <div className="flex flex-col-reverse gap-2 border-t border-border/60 bg-muted/[0.16] px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5">
        <Button
          type="button"
          variant="subdued"
          size="standard"
          className="justify-center sm:justify-start"
          onClick={onDismiss}
        >
          {isDrafting ? "Close draft" : "Decline"}
        </Button>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {canScheduleSend && !scheduledSummary ? (
            <Button
              type="button"
              variant="ghost"
              size="standard"
              onClick={() => setShowSchedulePicker((prev) => !prev)}
              disabled={disabled || needsGeneratedDraft}
              data-testid="one-email-draft-schedule-toggle"
            >
              <Clock className="h-3.5 w-3.5" aria-hidden="true" />
              {showSchedulePicker ? "Hide schedule" : "Schedule"}
            </Button>
          ) : null}
          {canSaveToGmailDrafts && !scheduledSummary && (
            <Button
              type="button"
              variant={primary === "save_draft" ? "default" : "outline"}
              size="standard"
              onClick={() => void saveToGmailDrafts()}
              disabled={disabled || needsGeneratedDraft || saveStartedRef.current}
              data-testid="one-email-draft-save-gmail"
            >
              {savedToGmail ? "Saved in Gmail Drafts" : busy === "save" ? "Saving" : "Save to Gmail Drafts"}
            </Button>
          )}
          {!isDraftOnly && !scheduledSummary ? (
          <Button
          type="button"
          variant={primary === "send" ? "default" : "outline"}
          size="standard"
          className="sm:min-w-32"
          onClick={() => void send()}
          disabled={disabled || needsGeneratedDraft || sendUnavailable || Boolean(reviewedSend && reviewChangedRef.current) ||
            Boolean(gmailGap && enablingGmailSend)}
          aria-describedby={gmailGap ? `${idPrefix}-gmail-send` : undefined}
          data-testid="one-email-draft-send"
        >
          <Send className="h-3.5 w-3.5" />
          {cannotKeepTime && !(draft.driveFileId && !attachmentReview)
            ? "Send now"
            : sourceBoundReply
            ? "Send reply"
            : draft.driveFileId && !attachmentReview
              ? "Review attachment"
              : draft.driveFileId
                ? "Send email"
                : "Send"}
          </Button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
