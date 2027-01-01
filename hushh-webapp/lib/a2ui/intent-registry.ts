// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { connectorNeedsReauthentication, googleAccessNeedsRecheck, googleAccessRecheckMessage, googleVerificationPending, googleVerificationTarget, recordGoogleReceipt } from "@/lib/connections/google-access-receipt";
import type { WorkspaceConnectorProvider } from "@/lib/agent/connector-read-receipt";
import type { A2uiProgressiveEditorRequest } from "@/components/a2ui/a2ui-progressive-editor-sheet";
import {
  downloadChatAttachment,
  parseDeliverableA2uiIntent,
  promoteChatAttachmentToFiles,
  unpromoteChatAttachmentFromFiles,
} from "@/lib/agent/chat-attachments";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import {
  openProfilePane,
  profileConnectorsLocation,
} from "@/lib/navigation/profile-pane";
import { openProviderTab } from "@/lib/desktop/provider-return";
import { calendarMeetingTarget } from "@/lib/calendar/calendar-url";
import { openExternalUrl } from "@/lib/utils/browser-navigation";
import { buildKaiImportRoute, buildKaiMarketRoute, ROUTES } from "@/lib/navigation/routes";
import {
  isConnectorContinuationProvider,
  type ConnectorContinuationProvider,
} from "@/lib/connections/connector-adapter-registry";
import type { GoogleConnector } from "@/lib/one/connector-credential-seal";
import type { A2uiSurfaceFieldValues } from "./agent-bridge";
import { notifyActiveA2uiBridgeChanged } from "./active-bridge-registry";
import type { A2uiComponent, A2uiJsonObject, A2uiSurface } from "./surface-store";

export const A2UI_SURFACE_SETTLED_EVENT = "hushh:a2ui-surface-settled";

export type SettledCalendarProposalReceipt = {
  proposalId: string;
  surfaceId: string;
  message: string;
  result: Record<string, unknown>;
};

export type SettledMailProposalReceipt = {
  proposalId: string;
  surfaceId: string;
  message: string;
  result: Record<string, unknown>;
};

export const CALENDAR_UNCERTAIN_MESSAGE =
  "We could not confirm this. Check your calendar before trying again.";
const uncertainCalendarProposals = new Set<string>();
const refusedCalendarProposals = new Map<string, string>();
export function isCalendarConfirmationUncertain(proposalId: string): boolean {
  return uncertainCalendarProposals.has(proposalId);
}
export function getCalendarProposalRefusalMessage(proposalId: string): string | null {
  return refusedCalendarProposals.get(proposalId) ?? null;
}

const settledCalendarProposals = new Map<string, SettledCalendarProposalReceipt>();
const inFlightCalendarConfirmations = new Map<string, Promise<Record<string, unknown>>>();

const settledMailProposals = new Map<string, SettledMailProposalReceipt>();
const inFlightMailConfirmations = new Map<string, Promise<Record<string, unknown>>>();

export function isCalendarProposalSettled(proposalId: string): boolean {
  return settledCalendarProposals.has(proposalId);
}

export function getSettledCalendarProposal(
  proposalId: string,
): SettledCalendarProposalReceipt | undefined {
  return settledCalendarProposals.get(proposalId);
}

export function resetSettledCalendarProposalsForTests(): void {
  uncertainCalendarProposals.clear();
  refusedCalendarProposals.clear();
  settledCalendarProposals.clear();
  inFlightCalendarConfirmations.clear();
}

export function isMailProposalSettled(proposalId: string): boolean {
  return settledMailProposals.has(proposalId);
}

export function getSettledMailProposal(
  proposalId: string,
): SettledMailProposalReceipt | undefined {
  return settledMailProposals.get(proposalId);
}

export function resetSettledMailProposalsForTests(): void {
  settledMailProposals.clear();
  inFlightMailConfirmations.clear();
}

export type A2uiVaultAccessContext = {
  userId: string;
  vaultKey?: string | null;
  vaultOwnerToken: string;
  getFirebaseIdToken?: () => Promise<string | null>;
};

export type A2uiIntentDispatchContext = {
  surfaceId: string;
  intent: string;
  surface?: A2uiSurface | null;
  fieldValues?: A2uiSurfaceFieldValues;
  secretRefsPresent?: string[];
  conversationId?: string | null;
  messageId?: string;
  vaultAccess?: A2uiVaultAccessContext | null;
  onFollowUpPrompt?: (prompt: string) => void;
  isCurrent?: () => boolean;
  onContinueConnector?: (provider: ConnectorContinuationProvider) => boolean | void;
  onConfirmFinanceAnalysis?: (confirmation: string) => Promise<void> | void;
  onOpenVerifiedAdvisorPicker?: () => Promise<boolean> | boolean;
  onOpenConnections?: (
    provider: WorkspaceConnectorProvider,
    trigger: HTMLButtonElement,
  ) => void;
  onOpenProgressiveEditor?: (request: A2uiProgressiveEditorRequest) => void;
  onPreviewDeliverable?: (input: {
    fileId: string;
    fileName: string;
    mimeType?: string;
  }) => Promise<void> | void;
  onRevealSecretCode?: (secretRef: string) => Promise<boolean>;
  onUpdateSurface?: (surface: A2uiSurface) => void;
  onSettleSurface?: (input: {
    surfaceId: string;
    status: "confirmed" | "dismissed";
    message: string;
    proposalId?: string;
  }) => void;
  onAppendConfirmationMessage?: (message: string) => void;
  navigate?: (href: string) => void;
  notifySuccess?: (message: string) => void;
  notifyInfo?: (message: string) => void;
  notifyError?: (message: string) => void;
};

export type A2uiIntentDispatchOutcome =
  | {
      handled: true;
      domain: string;
      action: string;
      target?: string;
      settled?: boolean;
      confirmationMessage?: string;
    }
  | { handled: false };

const WORKSPACE_CONNECTORS = new Set<WorkspaceConnectorProvider>([
  "gmail",
  "calendar",
  "drive",
]);

const GOOGLE_OAUTH_PROVIDERS = new Set<GoogleConnector>([
  "gmail",
  "calendar",
  "drive",
  "contacts",
]);

function stringDataField(surface: A2uiSurface | null | undefined, key: string): string {
  const val = surface?.dataModel?.[key];
  return typeof val === "string" ? val : "";
}

function readCalendarSurfaceTitle(surface: A2uiSurface | null | undefined): string {
  const fromModel = stringDataField(surface, "title").trim();
  if (fromModel) return fromModel;
  const root = surface?.components.get("root");
  if (root?.component === "SurfaceCard" && typeof root.title === "string") {
    return root.title
      .replace(/^(?:Reschedule|Cancel event):\s*/i, "")
      .trim();
  }
  return "";
}

function readCalendarSurfaceWhen(surface: A2uiSurface | null | undefined): string {
  const fromModel = stringDataField(surface, "when").trim();
  if (fromModel) return fromModel;
  if (!surface) return "";
  for (const comp of surface.components.values()) {
    if (comp.component === "KeyValueList") {
      const whenRow = comp.rows.find(
        (row) => row.label.trim().toLowerCase() === "when" && typeof row.value === "string",
      );
      if (whenRow && typeof whenRow.value === "string" && whenRow.value.trim()) {
        return whenRow.value.trim();
      }
    }
    if (comp.component === "MetricStrip") {
      const dateItem = comp.items.find((item) => item.label === "Date");
      const windowItem = comp.items.find((item) => item.label === "Window");
      const parts = [
        typeof dateItem?.value === "string" ? dateItem.value.trim() : "",
        typeof windowItem?.value === "string" ? windowItem.value.trim() : "",
      ].filter(Boolean);
      if (parts.length > 0) return parts.join(", ");
    }
  }
  return "";
}

function formatCalendarEventStart(event: Record<string, unknown>, timeZone?: string): string {
  const rawStart = event.start;
  const iso =
    typeof rawStart === "string"
      ? rawStart
      : rawStart && typeof rawStart === "object"
        ? String(
            (rawStart as Record<string, unknown>).dateTime ??
              (rawStart as Record<string, unknown>).date ??
              "",
          )
        : "";
  if (!iso) return "";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...(timeZone ? { timeZone } : {}),
    }).format(parsed);
  } catch {
    return new Intl.DateTimeFormat("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(parsed);
  }
}

export function formatCalendarConfirmationMessage(
  result: Record<string, unknown>,
  surface: A2uiSurface | null | undefined,
): string {
  const calendarAction =
    typeof result.action === "string" && result.action.trim()
      ? result.action.trim().toLowerCase()
      : stringDataField(surface, "calendarAction").trim().toLowerCase();
  const event =
    result.event && typeof result.event === "object" && !Array.isArray(result.event)
      ? (result.event as Record<string, unknown>)
      : {};
  const title =
    (typeof event.title === "string" && event.title.trim()) ||
    (typeof event.summary === "string" && event.summary.trim()) ||
    readCalendarSurfaceTitle(surface);
  const when =
    readCalendarSurfaceWhen(surface) ||
    formatCalendarEventStart(event, stringDataField(surface, "timeZone") || undefined);

  if (calendarAction === "cancel") {
    if (title && when) return `Cancelled calendar event: ${title} (${when}).`;
    if (title) return `Cancelled calendar event: ${title}.`;
    return "Calendar event cancelled.";
  }
  if (calendarAction === "reschedule") {
    if (title && when) return `Rescheduled calendar event: ${title} to ${when}.`;
    if (title) return `Rescheduled calendar event: ${title}.`;
    return "Calendar event rescheduled.";
  }
  if (!calendarAction) {
    return title ? `Calendar change confirmed: ${title}.` : "Calendar change confirmed.";
  }
  if (title && when) return `Added to your calendar: ${title} on ${when}.`;
  if (title) return `Added to your calendar: ${title}.`;
  return "Added to your calendar.";
}

export const CALENDAR_PROPOSAL_ID_RE = /^gcal_[A-Za-z0-9_-]{16,64}$/;

export function normalizeValidatedCalendarProposalId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return CALENDAR_PROPOSAL_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function isPendingCalendarProposalSurface(
  surface: A2uiSurface | null | undefined,
  proposalId?: string | null,
): boolean {
  if (!surface) return false;
  const settledStatus = stringDataField(surface, "settledStatus").trim().toLowerCase();
  if (settledStatus === "confirmed" || settledStatus === "dismissed") return false;
  const kind = stringDataField(surface, "surfaceKind").trim().toLowerCase();
  let hasCalendarConfirmAction = false;
  let actionProposalId = "";
  for (const comp of surface.components.values()) {
    if (comp.component === "ActionRow") {
      for (const item of comp.actions) {
        if (!item.disabled && item.intent.startsWith("calendar.confirm_proposal")) {
          hasCalendarConfirmAction = true;
          const idx = item.intent.indexOf(":");
          if (idx >= 0) actionProposalId = item.intent.slice(idx + 1).trim();
        }
      }
    }
  }
  if (kind !== "calendar_proposal" && !hasCalendarConfirmAction) return false;
  const normalizedProposalId = normalizeValidatedCalendarProposalId(proposalId);
  if (!normalizedProposalId) return false;
  const surfaceProposalId = stringDataField(surface, "proposalId").trim() || actionProposalId;
  return Boolean(surfaceProposalId) && surfaceProposalId === normalizedProposalId;
}

export function createSettledCalendarProposalSurface(
  surface: A2uiSurface,
  options: {
    status: "confirmed" | "dismissed";
    calendarAction?: string;
    confirmationMessage: string;
  },
): A2uiSurface {
  const calendarAction =
    options.calendarAction?.trim().toLowerCase() ||
    stringDataField(surface, "calendarAction").trim().toLowerCase() ||
    "create";
  const nextComponents = new Map<string, A2uiComponent>(surface.components);
  const settledLabel =
    options.status === "dismissed"
      ? "Dismissed"
      : calendarAction === "cancel"
        ? "Cancelled"
        : calendarAction === "reschedule"
          ? "Rescheduled"
          : "Added to Calendar";
  const settledRole = options.status === "dismissed" ? "neutral" : "success";
  let actionsComponentId: string | null = null;
  for (const [id, comp] of nextComponents.entries()) {
    if (comp.component === "ActionRow") {
      const anchorAction =
        comp.actions.find((item) => item.intent.startsWith("calendar.confirm_proposal")) ??
        comp.actions.find((item) => item.intent.startsWith("calendar.dismiss_proposal"));
      if (anchorAction) {
        actionsComponentId = id;
        nextComponents.set(id, {
          ...comp,
          actions: [
            {
              ...anchorAction,
              label: settledLabel,
              variant: "secondary",
              semanticRole: settledRole,
              disabled: true,
            },
          ],
        });
      }
    }
  }
  const receiptId = "calendar_confirmation_receipt";
  nextComponents.set(receiptId, {
    id: receiptId,
    component: "AlertBanner",
    title: options.confirmationMessage,
    semanticRole: settledRole,
  });
  const root = nextComponents.get("root");
  if (root?.component === "SurfaceCard") {
    const nextChildren = root.children.filter((childId) => childId !== receiptId);
    const insertIdx =
      actionsComponentId !== null ? nextChildren.indexOf(actionsComponentId) : -1;
    if (insertIdx >= 0) {
      nextChildren.splice(insertIdx, 0, receiptId);
    } else {
      nextChildren.push(receiptId);
    }
    nextComponents.set("root", {
      ...root,
      semanticRole: settledRole,
      children: nextChildren,
    });
  }
  const nextDataModel: A2uiJsonObject = {
    ...surface.dataModel,
    settledStatus: options.status,
    confirmationMessage: options.confirmationMessage,
  };
  return {
    ...surface,
    components: nextComponents,
    dataModel: nextDataModel,
  };
}

function emitSettledCalendarSurface(
  ctx: A2uiIntentDispatchContext,
  proposalId: string,
  confirmationMessage: string,
  result: Record<string, unknown>,
  status: "confirmed" | "dismissed" = "confirmed",
): void {
  const calendarAction =
    typeof result.action === "string" && result.action.trim()
      ? result.action.trim().toLowerCase()
      : stringDataField(ctx.surface, "calendarAction").trim().toLowerCase() || "create";
  if (ctx.surface && ctx.onUpdateSurface) {
    ctx.onUpdateSurface(createSettledCalendarProposalSurface(ctx.surface, {
      status, calendarAction, confirmationMessage,
    }));
  }
  ctx.onSettleSurface?.({
    surfaceId: ctx.surfaceId,
    status,
    message: confirmationMessage,
    ...(proposalId ? { proposalId } : {}),
  });
  ctx.onAppendConfirmationMessage?.(confirmationMessage);
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(A2UI_SURFACE_SETTLED_EVENT, {
        detail: {
          surfaceId: ctx.surfaceId,
          proposalId,
          domain: "calendar",
          status,
          message: confirmationMessage,
          conversationId: ctx.conversationId ?? null,
          messageId: ctx.messageId ?? null,
          result,
        },
      }),
    );
  }
  ctx.notifySuccess?.(confirmationMessage);
}

export const MAIL_PROPOSAL_ID_RE = /^gmod_[A-Za-z0-9_-]{16,64}$/;

const MAIL_PLACEHOLDER_RECIPIENTS = new Set([
  "recipient",
  "(no recipient)",
  "no recipient",
  "unknown",
  "none",
  "n/a",
  "tbd",
]);

const MAIL_PLACEHOLDER_SUBJECTS = new Set([
  "(no subject)",
  "no subject",
  "subject",
  "none",
  "n/a",
  "tbd",
]);

export function normalizeValidatedMailProposalId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return MAIL_PROPOSAL_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function readMailSurfaceField(
  surface: A2uiSurface | null | undefined,
  field: "to" | "subject" | "body" | "accountEmail",
): string {
  const fromModel =
    field === "body"
      ? (stringDataField(surface, "body").trim() || stringDataField(surface, "bodyPreview").trim())
      : stringDataField(surface, field).trim();
  if (fromModel) {
    if (field === "to" && MAIL_PLACEHOLDER_RECIPIENTS.has(fromModel.toLowerCase())) {
      // Ignore placeholder fallback values.
    } else if (field === "subject" && MAIL_PLACEHOLDER_SUBJECTS.has(fromModel.toLowerCase())) {
      // Ignore placeholder fallback values.
    } else {
      return fromModel;
    }
  }
  if (!surface) return "";
  if (field === "body") {
    const namedBody = surface.components.get("draft_body");
    if (namedBody?.component === "TextBlock" && typeof namedBody.text === "string" && namedBody.text.trim()) {
      return namedBody.text.trim();
    }
    for (const comp of surface.components.values()) {
      if (comp.component === "TextBlock" && typeof comp.text === "string" && comp.text.trim()) {
        return comp.text.trim();
      }
    }
    return "";
  }
  const targetLabel = field === "accountEmail" ? "from" : field;
  for (const comp of surface.components.values()) {
    if (comp.component === "KeyValueList") {
      const row = comp.rows.find(
        (item) =>
          item.label.trim().toLowerCase() === targetLabel &&
          typeof item.value === "string" &&
          item.value.trim().length > 0,
      );
      if (row && typeof row.value === "string") {
        const val = row.value.trim();
        if (field === "to" && MAIL_PLACEHOLDER_RECIPIENTS.has(val.toLowerCase())) continue;
        if (field === "subject" && MAIL_PLACEHOLDER_SUBJECTS.has(val.toLowerCase())) continue;
        return val;
      }
    }
  }
  return "";
}

export function isPendingMailProposalSurface(
  surface: A2uiSurface | null | undefined,
  proposalId?: string | null,
): boolean {
  if (!surface) return false;
  const settledStatus = stringDataField(surface, "settledStatus").trim().toLowerCase();
  if (settledStatus === "confirmed" || settledStatus === "dismissed") return false;
  const kind = stringDataField(surface, "surfaceKind").trim().toLowerCase();
  let hasMailReviewAction = false;
  let actionProposalId = "";
  for (const comp of surface.components.values()) {
    if (comp.component === "ActionRow") {
      for (const item of comp.actions) {
        if (!item.disabled && item.intent.startsWith("mail.review_send")) {
          hasMailReviewAction = true;
          const idx = item.intent.indexOf(":");
          if (idx >= 0) actionProposalId = item.intent.slice(idx + 1).trim();
        }
      }
    }
  }
  if (kind !== "mail_draft" && !hasMailReviewAction) return false;
  const normalizedProposalId = normalizeValidatedMailProposalId(proposalId);
  if (!normalizedProposalId) return false;
  const surfaceProposalId =
    normalizeValidatedMailProposalId(stringDataField(surface, "proposalId")) ??
    normalizeValidatedMailProposalId(actionProposalId) ??
    "";
  return Boolean(surfaceProposalId) && surfaceProposalId === normalizedProposalId;
}

function formatMailSentTimestamp(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const trimmed = raw.trim();
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) {
    try {
      return new Intl.DateTimeFormat("en-US", {
        hour: "numeric",
        minute: "2-digit",
      }).format(parsed);
    } catch {
      return "";
    }
  }
  // Preserve already-formatted owner-local timestamps from pod tools (e.g. "Today, 9:14 AM IST").
  if (trimmed.length <= 64 && /\d{1,2}:\d{2}/.test(trimmed) && !/[\r\n\u0000-\u001f]/.test(trimmed)) {
    return trimmed.replace(/[\u2013\u2014]/g, "-");
  }
  return "";
}

export function formatMailConfirmationMessage(
  result: Record<string, unknown>,
  surface: A2uiSurface | null | undefined,
): string {
  const status = typeof result.status === "string" ? result.status.trim().toLowerCase() : "";
  const action = typeof result.action === "string" ? result.action.trim().toLowerCase() : "";
  const to =
    (typeof result.to === "string" && result.to.trim()) ||
    readMailSurfaceField(surface, "to");
  const subject =
    (typeof result.subject === "string" && result.subject.trim()) ||
    readMailSurfaceField(surface, "subject");

  if (status === "saved" || status === "draft_saved" || action === "save_draft") {
    return subject ? `Saved Gmail draft: ${subject}.` : "Saved Gmail draft.";
  }

  const sentTime = formatMailSentTimestamp(result.sent_at);
  if (to && subject && sentTime) {
    return `Sent "${subject}" to ${to} at ${sentTime}.`;
  }
  if (to && sentTime) {
    return `Sent to ${to} at ${sentTime}.`;
  }
  if (to && subject) {
    return `Sent "${subject}" to ${to}.`;
  }
  if (to) {
    return `Sent to ${to}.`;
  }
  if (sentTime) {
    return `Email sent at ${sentTime}.`;
  }
  return "Email sent.";
}

export function createSettledMailProposalSurface(
  surface: A2uiSurface,
  options: {
    mailStatus: string;
    confirmationMessage: string;
  },
): A2uiSurface {
  const nextComponents = new Map<string, A2uiComponent>(surface.components);
  const settledLabel =
    options.mailStatus === "saved" || options.mailStatus === "draft_saved"
      ? "Draft saved"
      : "Sent";
  let actionsComponentId: string | null = null;
  for (const [id, comp] of nextComponents.entries()) {
    if (comp.component === "ActionRow") {
      const confirmAction =
        comp.actions.find((item) => item.intent.startsWith("mail.review_send")) ??
        comp.actions.find((item) => item.intent.startsWith("mail.open_draft"));
      if (confirmAction) {
        actionsComponentId = id;
        nextComponents.set(id, {
          ...comp,
          actions: [
            {
              ...confirmAction,
              label: settledLabel,
              variant: "secondary",
              semanticRole: "success",
              disabled: true,
            },
          ],
        });
      }
    }
  }
  const receiptId = "mail_confirmation_receipt";
  nextComponents.set(receiptId, {
    id: receiptId,
    component: "AlertBanner",
    title: options.confirmationMessage,
    semanticRole: "success",
  });
  const root = nextComponents.get("root");
  if (root?.component === "SurfaceCard") {
    const nextChildren = root.children.filter((childId) => childId !== receiptId);
    const insertIdx =
      actionsComponentId !== null ? nextChildren.indexOf(actionsComponentId) : -1;
    if (insertIdx >= 0) {
      nextChildren.splice(insertIdx, 0, receiptId);
    } else {
      nextChildren.push(receiptId);
    }
    const { subtitle: _staleSubtitle, ...restRoot } = root;
    nextComponents.set("root", {
      ...restRoot,
      title: settledLabel,
      semanticRole: "success",
      children: nextChildren,
    });
  }
  const nextDataModel: A2uiJsonObject = {
    ...surface.dataModel,
    settledStatus: "confirmed",
    confirmationMessage: options.confirmationMessage,
  };
  return {
    ...surface,
    components: nextComponents,
    dataModel: nextDataModel,
  };
}

function settleMailProposalSurface(
  surface: A2uiSurface | null | undefined,
  options: {
    mailStatus: string;
    confirmationMessage: string;
  },
): void {
  if (!surface) return;
  try {
    const settled = createSettledMailProposalSurface(surface, options);
    const mutableComponents = surface.components as Map<string, A2uiComponent>;
    mutableComponents.clear();
    for (const [id, comp] of settled.components.entries()) {
      mutableComponents.set(id, comp);
    }
    const mutableDataModel = surface.dataModel as A2uiJsonObject;
    mutableDataModel.settledStatus = "confirmed";
    mutableDataModel.confirmationMessage = options.confirmationMessage;
    notifyActiveA2uiBridgeChanged();
  } catch {
    // Keep confirmation resilient even if a caller passes a frozen surface snapshot.
  }
}

export function dispatchTypedMailSendSettlement(input: {
  proposalId: string;
  status: "sent" | "already_sent" | "saved" | "draft_saved";
  to?: string;
  subject?: string;
  sentAt?: string;
  surface?: A2uiSurface | null;
  surfaceId?: string;
  conversationId?: string | null;
  messageId?: string | null;
}): SettledMailProposalReceipt | null {
  const proposalId = normalizeValidatedMailProposalId(input.proposalId);
  if (!proposalId) return null;
  const mailStatus =
    input.status === "saved" || input.status === "draft_saved" ? "saved" : "sent";
  const sentAt =
    input.sentAt?.trim() || (mailStatus === "sent" ? new Date().toISOString() : undefined);
  const result: Record<string, unknown> = {
    status: mailStatus,
    proposal_id: proposalId,
    ...(input.to?.trim() ? { to: input.to.trim() } : {}),
    ...(input.subject?.trim() ? { subject: input.subject.trim() } : {}),
    ...(sentAt ? { sent_at: sentAt } : {}),
  };
  const confirmationMessage = formatMailConfirmationMessage(result, input.surface);
  const receipt: SettledMailProposalReceipt = {
    proposalId,
    surfaceId: input.surfaceId ?? "",
    message: confirmationMessage,
    result,
  };
  settledMailProposals.set(proposalId, receipt);
  if (input.surface) {
    settleMailProposalSurface(input.surface, { mailStatus, confirmationMessage });
  }
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(A2UI_SURFACE_SETTLED_EVENT, {
        detail: {
          surfaceId: input.surfaceId ?? "",
          proposalId,
          domain: "mail",
          status: "confirmed",
          mailStatus,
          message: confirmationMessage,
          conversationId: input.conversationId ?? null,
          messageId: input.messageId ?? null,
          result,
        },
      }),
    );
  }
  return receipt;
}

function emitSettledMailSurface(
  ctx: A2uiIntentDispatchContext,
  proposalId: string,
  confirmationMessage: string,
  result: Record<string, unknown>,
): void {
  const mailStatus =
    typeof result.status === "string" && result.status.trim()
      ? result.status.trim().toLowerCase()
      : typeof result.action === "string" && result.action.trim().toLowerCase() === "save_draft"
        ? "saved"
        : "sent";
  settleMailProposalSurface(ctx.surface, { mailStatus, confirmationMessage });
  if (ctx.surface) {
    ctx.onUpdateSurface?.(ctx.surface);
  }
  ctx.onSettleSurface?.({
    surfaceId: ctx.surfaceId,
    status: "confirmed",
    message: confirmationMessage,
    proposalId,
  });
  ctx.onAppendConfirmationMessage?.(confirmationMessage);
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    window.dispatchEvent(
      new CustomEvent(A2UI_SURFACE_SETTLED_EVENT, {
        detail: {
          surfaceId: ctx.surfaceId,
          proposalId,
          domain: "mail",
          status: "confirmed",
          mailStatus,
          message: confirmationMessage,
          conversationId: ctx.conversationId ?? null,
          messageId: ctx.messageId ?? null,
          result,
        },
      }),
    );
  }
  ctx.notifySuccess?.(confirmationMessage);
}

function readSurfaceTitle(surface: A2uiSurface | null | undefined): string {
  const fromModel = stringDataField(surface, "title").trim();
  if (fromModel) return fromModel;
  const root = surface?.components.get("root");
  if (root?.component === "SurfaceCard" && typeof root.title === "string" && root.title.trim()) {
    return root.title.trim();
  }
  return "";
}

function resolveGoalApproachLabel(
  surface: A2uiSurface | null | undefined,
  selectedValue: string,
): string {
  const trimmed = selectedValue.trim();
  if (!trimmed) return "";
  if (surface) {
    for (const comp of surface.components.values()) {
      if (comp.component === "RadioChoice" && comp.fieldName === "goalApproach") {
        const match = comp.options.find((opt) => opt.value === trimmed);
        if (match?.label?.trim()) {
          return match.label.trim();
        }
      }
    }
  }
  return trimmed;
}

const CONNECTOR_DETAIL_MAP: Record<string, string | null> = {
  gmail: "gmail",
  calendar: "calendar",
  drive: "drive",
  contacts: "contacts",
  plaid: "plaid",
  stripe: "stripe",
  stripe_paying: "stripe",
  location: null,
  custom: null,
};

const CONNECTOR_LABELS: Record<string, string> = {
  gmail: "Gmail",
  calendar: "Google Calendar",
  drive: "Google Drive",
  contacts: "Google Contacts",
  plaid: "Plaid",
  stripe: "Stripe",
  stripe_paying: "Stripe Paying",
  location: "Location",
  custom: "Custom connection",
};

function currentOriginPathAndSearch(): { pathname: string; search: string; href: string } {
  if (typeof window === "undefined") {
    return { pathname: ROUTES.HOME, search: "", href: ROUTES.HOME };
  }
  const pathname = window.location.pathname || ROUTES.HOME;
  const search = window.location.search || "";
  return { pathname, search, href: `${pathname}${search}` };
}

function defaultNavigate(href: string): void {
  if (typeof window === "undefined") return;
  window.location.assign(href);
}

function resolveTriggerButton(): HTMLButtonElement | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement;
  if (active && typeof HTMLButtonElement !== "undefined" && active instanceof HTMLButtonElement) {
    return active;
  }
  if (typeof document.createElement === "function") {
    return document.createElement("button");
  }
  return null;
}

// Explain an explicit tap on an old card. Later async results expire silently.
function isCurrentConnectorTap(ctx: A2uiIntentDispatchContext): boolean {
  if (ctx.isCurrent?.() !== false) return true;
  ctx.notifyError?.("This card is out of date. Ask One to check your connection again.");
  return false;
}

function openConnectorHub(
  provider: string,
  ctx: A2uiIntentDispatchContext,
): void {
  // A connector may finish after its card has been dismissed or its chat replaced.
  if (ctx.isCurrent?.() === false) return;
  const cleanProvider = provider.trim().toLowerCase();
  if (
    WORKSPACE_CONNECTORS.has(cleanProvider as WorkspaceConnectorProvider) &&
    ctx.onOpenConnections
  ) {
    const trigger = resolveTriggerButton();
    if (trigger) {
      trigger.dataset.connectorAction = "manage";
      ctx.onOpenConnections(cleanProvider as WorkspaceConnectorProvider, trigger);
      return;
    }
  }
  const detailId =
    cleanProvider in CONNECTOR_DETAIL_MAP ? CONNECTOR_DETAIL_MAP[cleanProvider] : cleanProvider;
  const { pathname, search } = currentOriginPathAndSearch();
  openProfilePane(pathname, search, profileConnectorsLocation(detailId), {
    returnsToOrigin: true,
  });
}

function emitFollowUp(ctx: A2uiIntentDispatchContext, prompt: string): boolean {
  if (!ctx.onFollowUpPrompt) return false;
  ctx.onFollowUpPrompt(prompt);
  return true;
}

function emitConnectorContinuation(
  ctx: A2uiIntentDispatchContext,
  provider: string,
  fallbackPrompt: string,
): boolean {
  if (ctx.isCurrent?.() === false) return false;
  const normalized = provider.trim().toLowerCase();
  if (isConnectorContinuationProvider(normalized)) {
    // Missing or retired chat context cannot turn a silent resume into owner text.
    return !!ctx.onContinueConnector && ctx.onContinueConnector(normalized) !== false;
  }
  return emitFollowUp(ctx, fallbackPrompt);
}

export async function dispatchA2uiSurfaceIntent(
  ctx: A2uiIntentDispatchContext,
): Promise<A2uiIntentDispatchOutcome> {
  const rawIntent = String(ctx.intent || "").trim();
  if (!rawIntent) return { handled: false };

  // 1. Encrypted deliverables (preview / download / promote to One Files)
  const deliverable = parseDeliverableA2uiIntent(rawIntent);
  if (deliverable) {
    const rawName = ctx.surface?.dataModel?.fileName;
    const rawMime = ctx.surface?.dataModel?.mimeType;
    const fileName = typeof rawName === "string" && rawName ? rawName : "deliverable";
    const mimeType = typeof rawMime === "string" && rawMime ? rawMime : undefined;
    if (deliverable.action === "save_to_files") {
      try {
        await promoteChatAttachmentToFiles({
          fileId: deliverable.fileId,
          threadId: ctx.conversationId ?? "",
          messageId: ctx.messageId ?? "",
        });
        ctx.notifySuccess?.(`Saved "${fileName}" to One Files.`);
        morphyToast.success(`Saved "${fileName}" to One Files.`, {
          duration: 6000,
          action: {
            label: "Undo",
            onClick: () => {
              void unpromoteChatAttachmentFromFiles({ fileId: deliverable.fileId })
                .then(() => {
                  morphyToast.info(`Removed "${fileName}" from One Files.`);
                })
                .catch(() => {
                  morphyToast.error("Could not undo saving deliverable.");
                });
            },
          },
        });
      } catch {
        ctx.notifyError?.("Could not save deliverable to One Files.");
      }
      return {
        handled: true,
        domain: "deliverable",
        action: "save_to_files",
        target: deliverable.fileId,
      };
    }
    if (deliverable.action === "preview" && ctx.onPreviewDeliverable) {
      try {
        await ctx.onPreviewDeliverable({
          fileId: deliverable.fileId,
          fileName,
          mimeType,
        });
      } catch {
        ctx.notifyError?.("Could not preview this encrypted deliverable.");
      }
      return {
        handled: true,
        domain: "deliverable",
        action: "preview",
        target: deliverable.fileId,
      };
    }
    try {
      await downloadChatAttachment({
        fileId: deliverable.fileId,
        fileName,
        download: deliverable.action === "download",
      });
    } catch {
      ctx.notifyError?.("Could not open this encrypted deliverable.");
    }
    return {
      handled: true,
      domain: "deliverable",
      action: deliverable.action,
      target: deliverable.fileId,
    };
  }

  const colonIdx = rawIntent.indexOf(":");
  const head = colonIdx >= 0 ? rawIntent.slice(0, colonIdx) : rawIntent;
  const rawTarget = colonIdx >= 0 ? rawIntent.slice(colonIdx + 1) : "";
  const target = rawTarget.trim();
  const navigate = ctx.navigate ?? defaultNavigate;
  const { pathname, search, href } = currentOriginPathAndSearch();

  // 2. Unified 8-Connector actions (`connector.<action>:<provider>`)
  if (head.startsWith("connector.") || head === "plaid.connect") {
    const action = head === "plaid.connect" ? "connect" : head.slice("connector.".length);
    const provider = head === "plaid.connect" ? "plaid" : (target.toLowerCase() || "custom");
    const handled = { handled: true, domain: "connector", action, target: provider } as const;
    const retired = () => ctx.isCurrent?.() === false;
    if (!isCurrentConnectorTap(ctx)) return handled;
    const label = CONNECTOR_LABELS[provider] ?? "connector";
    if (action === "refresh") {
      if (GOOGLE_OAUTH_PROVIDERS.has(provider as GoogleConnector)) {
        const connector = provider as GoogleConnector;
        const owner = ctx.vaultAccess?.userId;
        const pending = () => !owner || !ctx.vaultAccess?.vaultOwnerToken || googleVerificationPending(owner, connector);
        const hold = () => {
          if (!retired()) (ctx.notifyInfo ?? ctx.notifyError)?.(googleAccessRecheckMessage(label));
          return handled;
        };
        if (pending() || connectorNeedsReauthentication(ctx.surface?.dataModel?.status)) return hold();
        try {
          const { privateGoogleStatus } = await import("@/lib/services/private-google-connections");
          if (retired()) return handled;
          const status = await privateGoogleStatus(connector, undefined, { force: true });
          if (pending() || status.connectorId !== connector || status.status !== "connected" ||
              !status.capabilities.read || (connector === "gmail" && !status.capabilities.manage)) return hold();
        } catch {
          return hold();
        }
      }
      emitConnectorContinuation(ctx, provider, `Refresh my ${label} status and continue.`);
      return handled;
    }
    if (provider === "location" && (action === "connect" || action === "reconnect")) {
      if (ctx.vaultAccess) {
        try {
          const { Capacitor } = await import("@capacitor/core");
          if (retired()) return handled;
          if (Capacitor.isNativePlatform()) {
            const { HushhLocation } = await import("@/lib/capacitor");
            if (retired()) return handled;
            const state = await HushhLocation.requestLocationPermission();
            if (retired()) return handled;
            if (state.state === "denied") {
              await HushhLocation.openAppSettings();
            } else if (state.state === "unavailable") {
              await HushhLocation.openLocationSettings();
            }
          } else if (typeof navigator !== "undefined" && navigator.geolocation) {
            await new Promise<void>((resolve) => {
              navigator.geolocation.getCurrentPosition(
                () => resolve(),
                () => resolve(),
                { timeout: 5_000, maximumAge: 120_000 },
              );
            });
          }
        } catch {
          // Proceed to continuation prompt
        }
      }
      if (!emitConnectorContinuation(ctx, "location", "Check my location permission for this turn and continue.")) {
        openConnectorHub(provider, ctx);
      }
      return handled;
    }
    // Inline single-account & multi-account Google OAuth directly inside Agent Chat
    if (
      (action === "connect" || action === "reconnect" || action === "add_account") &&
      GOOGLE_OAUTH_PROVIDERS.has(provider as GoogleConnector) &&
      ctx.vaultAccess?.vaultOwnerToken
    ) {
      try {
        const { addAccountResult, connectGoogleConnector, connectRefusalMessage } = await import(
          "@/lib/one/google-native-connect"
        );
        const googleProvider = provider as GoogleConnector;
        if (retired()) return handled;
        const owner = ctx.vaultAccess.userId;
        const retryId = action === "reconnect" ? googleVerificationTarget(owner, googleProvider) : undefined;
        let retry;
        if (retryId) {
          const { privateGoogleAccounts } = await import("@/lib/services/private-google-connections");
          if (retired()) return handled;
          const accounts = await privateGoogleAccounts(googleProvider, undefined, { force: true, isCurrent: () => !retired() });
          if (retired() || googleVerificationTarget(owner, googleProvider) !== retryId) return handled;
          const [account] = accounts;
          if (accounts.length !== 1 || !account || account.custody === "hub" ||
              account.accountId !== retryId || !account.credentialId) {
            openConnectorHub(provider, ctx);
            return handled;
          }
          retry = { mode: "reconnect" as const, accountId: retryId, credentialId: account.credentialId };
        }
        const outcome = await connectGoogleConnector(googleProvider, {
          ...(retry ? { mailAccount: retry } : {}),
          isCurrent: ctx.isCurrent,
          ...(action === "reconnect" ? { requireSignIn: true } : {}),
          ...(action === "add_account" ? { mailAccount: { mode: "add" } } : {}),
          ...(provider === "calendar" ? { includeCalendarList: true } : {}),
          vaultOwnerCapability: ctx.vaultAccess.vaultOwnerToken,
        });
        if (retired()) return handled;
        if (retry && outcome.ok && outcome.accountId !== retry.accountId) {
          (ctx.notifyInfo ?? ctx.notifyError)?.(googleAccessRecheckMessage(label));
          return handled;
        }
        recordGoogleReceipt(owner, googleProvider, outcome);
        if (googleAccessNeedsRecheck(outcome) || (outcome.ok && googleVerificationPending(owner, googleProvider))) {
          (ctx.notifyInfo ?? ctx.notifyError)?.(googleAccessRecheckMessage(label));
          return handled;
        }
        if (action === "add_account") {
          // Signing in to an account that is already connected adds nothing, so
          // it is never reported as an added account.
          const added = addAccountResult(outcome, label);
          if (added.status === "added") {
            ctx.notifySuccess?.(`Added another ${label} account.`);
            emitConnectorContinuation(ctx, provider, `Refresh my ${label} accounts and continue.`);
          } else if (added.status === "handoff" || (!outcome.ok && outcome.code === "CONTACTS_OWNER_CLOUD_ONLY")) {
            openConnectorHub(provider, ctx);
          } else {
            ctx.notifyError?.(added.message);
          }
          return handled;
        }
        if (outcome.ok) {
          ctx.notifySuccess?.(`Connected ${label}.`);
          emitConnectorContinuation(ctx, provider, `Continue my pending ${label} request.`);
          return handled;
        }
        if ("handoff" in outcome || outcome.code === "CONTACTS_OWNER_CLOUD_ONLY") {
          openConnectorHub(provider, ctx);
          return handled;
        }
        ctx.notifyError?.(connectRefusalMessage(outcome.code, label));
      } catch {
        openConnectorHub(provider, ctx);
      }
      return handled;
    }
    // Inline Plaid Link directly inside Chat (`connect` or `add_account`)
    if (
      provider === "plaid" &&
      (action === "connect" || action === "add_account") &&
      ctx.vaultAccess?.userId &&
      ctx.vaultAccess?.vaultKey &&
      ctx.vaultAccess?.vaultOwnerToken
    ) {
      try {
        const { connectVaultPlaid } = await import("@/lib/finance/plaid-vault/vault-sync");
        if (retired()) return handled;
        const linked = await connectVaultPlaid({
          userId: ctx.vaultAccess.userId,
          vaultKey: ctx.vaultAccess.vaultKey,
          vaultOwnerToken: ctx.vaultAccess.vaultOwnerToken,
          originSurface: "agentone_chat",
        });
        if (retired()) return handled;
        if (linked.status === "connected") {
          ctx.notifySuccess?.(
            linked.institutionName
              ? `Connected ${linked.institutionName}.`
              : "Connected your bank account.",
          );
          emitConnectorContinuation(ctx, "plaid", "Refresh my Plaid balances and continue.");
        }
        return handled;
      } catch {
        openConnectorHub(provider, ctx);
        return handled;
      }
    }
    // Inline Stripe Paying setup (`mode="setup"`, zero charge) returning straight back to Chat
    const surfacePurpose = stringDataField(ctx.surface, "purpose").trim().toLowerCase();
    const isStripePaying =
      provider === "stripe_paying" || (provider === "stripe" && surfacePurpose === "paying");
    if (
      isStripePaying &&
      (action === "connect" || action === "reconnect") &&
      (ctx.vaultAccess?.getFirebaseIdToken || ctx.vaultAccess?.vaultOwnerToken)
    ) {
      try {
        const { ApiService } = await import("@/lib/services/api-service");
        if (retired()) return handled;
        const firebaseToken = ctx.vaultAccess.getFirebaseIdToken
          ? await ctx.vaultAccess.getFirebaseIdToken()
          : null;
        if (retired()) return handled;
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (firebaseToken) {
          headers.Authorization = `Bearer ${firebaseToken}`;
        }
        if (ctx.vaultAccess.vaultOwnerToken) {
          headers["X-Hushh-Consent"] = ctx.vaultAccess.vaultOwnerToken;
        }
        const resp = await ApiService.apiFetch("/api/scope-commerce/payment-methods/setup", {
          method: "POST",
          cache: "no-store",
          headers,
          body: JSON.stringify({ return_surface: "one" }),
        });
        const data = (await resp.json().catch(() => null)) as { url?: string; return_url?: string } | null;
        if (retired()) return handled;
        if (resp.ok && typeof data?.url === "string") {
          let parsedUrl: URL | null = null;
          try {
            parsedUrl = new URL(data.url);
          } catch {
            parsedUrl = null;
          }
          if (parsedUrl?.protocol === "https:" && parsedUrl.hostname === "checkout.stripe.com") {
            const { Capacitor } = await import("@capacitor/core");
            if (retired()) return handled;
            if (Capacitor.isNativePlatform()) {
              const { Browser } = await import("@capacitor/browser");
              if (retired()) return handled;
              await Browser.open({ url: data.url });
            } else if (typeof window !== "undefined") {
              await openProviderTab(data.url, data.return_url ?? ROUTES.PROFILE_PAYOUTS);
            }
            return { handled: true, domain: "connector", action, target: "stripe_paying" };
          }
        }
      } catch {
        // Fall through to connector hub
      }
    }
    // Inline Stripe Connect Express onboarding for seller payouts returning straight back to Chat
    if (
      provider === "stripe" &&
      !isStripePaying &&
      (action === "connect" || action === "reconnect") &&
      ctx.vaultAccess?.vaultOwnerToken
    ) {
      try {
        const { ApiService } = await import("@/lib/services/api-service");
        if (retired()) return handled;
        const resp = await ApiService.apiFetch("/api/one/payouts/onboard", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Hushh-Consent": ctx.vaultAccess.vaultOwnerToken,
          },
          body: JSON.stringify({ return_path: href }),
        });
        const data = (await resp.json().catch(() => null)) as { url?: string } | null;
        if (retired()) return handled;
        if (resp.ok && typeof data?.url === "string" && data.url.startsWith("https://")) {
          const { Capacitor } = await import("@capacitor/core");
          if (retired()) return handled;
          if (Capacitor.isNativePlatform()) {
            const { Browser } = await import("@capacitor/browser");
            if (retired()) return handled;
            await Browser.open({ url: data.url });
          } else if (typeof window !== "undefined") {
            await openProviderTab(data.url, `${ROUTES.ONE_MARKETPLACE}?payouts=done`);
          }
          return handled;
        }
      } catch {
        // Fall through to connector hub
      }
    }
    if (
      action === "connect" ||
      action === "add_account" ||
      action === "reconnect" ||
      action === "open_hub"
    ) {
      openConnectorHub(provider, ctx);
      return handled;
    }
  }

  // 3. Finance, Portfolio, Plaid, Market Movers & Stock Analysis
  if (head === "plaid.refresh") {
    if (isCurrentConnectorTap(ctx)) emitFollowUp(ctx, "Refresh my Plaid balances and cash flow.");
    return { handled: true, domain: "plaid", action: "refresh" };
  }
  if (head.startsWith("finance.")) {
    const action = head.slice("finance.".length);
    const ticker = target.toUpperCase();
    if (action === "upload_statement") {
      if (ctx.onFollowUpPrompt) {
        emitFollowUp(ctx, "Upload my brokerage statement here in chat.");
        return { handled: true, domain: "finance", action };
      }
      navigate(buildKaiImportRoute(href));
      return { handled: true, domain: "finance", action };
    }
    if (action === "review_portfolio_import") {
      if (ctx.vaultAccess?.userId) {
        const { requestOpenChatStatementReview } = await import(
          "@/lib/finance/import/chat-statement-import"
        );
        if (requestOpenChatStatementReview(ctx.vaultAccess.userId)) {
          ctx.notifySuccess?.("Opened your uploaded holdings for review before saving to your vault.");
          return { handled: true, domain: "finance", action };
        }
      }
      navigate(buildKaiImportRoute(href));
      return { handled: true, domain: "finance", action };
    }
    if (action === "commit_portfolio_artifact") {
      const artifactId = target || stringDataField(ctx.surface, "artifact_id") || stringDataField(ctx.surface, "artifactId");
      const contentSha256 =
        stringDataField(ctx.surface, "content_sha256") ||
        stringDataField(ctx.surface, "contentSha256") ||
        undefined;
      const fileName =
        stringDataField(ctx.surface, "file_name") ||
        stringDataField(ctx.surface, "fileName") ||
        undefined;
      if (!ctx.vaultAccess?.userId || !ctx.vaultAccess?.vaultKey || !ctx.vaultAccess?.vaultOwnerToken) {
        const msg = "Unlock your vault to save this imported portfolio.";
        ctx.notifyError?.(msg);
        morphyToast.error(msg);
        return { handled: true, domain: "finance", action: "vault_locked", target: artifactId || undefined };
      }
      try {
        const { commitStagedChatStatementImport } = await import(
          "@/lib/finance/import/chat-statement-import"
        );
        const committed = await commitStagedChatStatementImport({
          userId: ctx.vaultAccess.userId,
          vaultKey: ctx.vaultAccess.vaultKey,
          vaultOwnerToken: ctx.vaultAccess.vaultOwnerToken,
          artifactId: artifactId || null,
          contentSha256: contentSha256 || null,
          fileName,
        });
        const msg = `Saved ${committed.holdingsCount} holding${committed.holdingsCount === 1 ? "" : "s"} to your encrypted vault.`;
        ctx.notifySuccess?.(msg);
        morphyToast.success(msg);
        return {
          handled: true,
          domain: "finance",
          action,
          target: committed.artifactId || artifactId || undefined,
        };
      } catch (err) {
        const reason =
          err instanceof Error && err.message
            ? err.message
            : "Could not save this portfolio to your encrypted vault.";
        ctx.notifyError?.(reason);
        morphyToast.error(reason);
        return { handled: true, domain: "finance", action: "commit_failed", target: artifactId || undefined };
      }
    }
    if (action === "cancel_portfolio_artifact") {
      const artifactId = target || stringDataField(ctx.surface, "artifact_id") || stringDataField(ctx.surface, "artifactId");
      if (ctx.vaultAccess?.userId) {
        const { discardActiveChatStatementReview } = await import(
          "@/lib/finance/import/chat-statement-import"
        );
        discardActiveChatStatementReview(ctx.vaultAccess.userId, artifactId || null);
      }
      const msg = "Discarded statement import preview. Nothing was saved to your vault.";
      ctx.notifySuccess?.(msg);
      morphyToast.info(msg);
      return { handled: true, domain: "finance", action, target: artifactId || undefined };
    }
    if (action === "switch_portfolio") {
      if (!emitFollowUp(ctx, "Switch my active portfolio source.")) {
        navigate(buildKaiMarketRoute("portfolio"));
      }
      return { handled: true, domain: "finance", action };
    }
    if (action === "delete_portfolio") {
      emitFollowUp(ctx, "Remove a saved statement portfolio after my confirmation.");
      return { handled: true, domain: "finance", action };
    }
    if (action === "share_portfolio") {
      const audience = target || "connection";
      if (audience === "verified_advisor" && ctx.onOpenVerifiedAdvisorPicker) {
        const opened = await ctx.onOpenVerifiedAdvisorPicker();
        if (opened) {
          return { handled: true, domain: "finance", action, target: audience };
        }
      }
      if (
        !emitFollowUp(
          ctx,
          audience === "verified_advisor"
            ? "Prepare a scoped portfolio share for a verified advisor."
            : "Prepare a scoped portfolio share for a connection.",
        )
      ) {
        openProfilePane(pathname, search, { panel: "my-data", detail: "sharing" }, {
          returnsToOrigin: true,
        });
      }
      return { handled: true, domain: "finance", action, target: audience };
    }
    if (action === "open_received_shares") {
      openProfilePane(pathname, search, { panel: "my-data", detail: "sharing" }, {
        returnsToOrigin: true,
      });
      return { handled: true, domain: "finance", action };
    }
    if (action === "refresh_market") {
      emitFollowUp(ctx, "Refresh today's U.S. market movers.");
      return { handled: true, domain: "finance", action };
    }
    if (action === "refresh_stock") {
      emitFollowUp(
        ctx,
        ticker ? `Refresh the latest snapshot for ${ticker}.` : "Refresh this stock snapshot.",
      );
      return { handled: true, domain: "finance", action, target: ticker };
    }
    if (action === "set_price_alert") {
      const [rawSym, rawPrice] = target.split(":");
      const alertTicker = (rawSym || "").trim().toUpperCase();
      const parsedPrice = Number(rawPrice);
      const explicitCurrency = stringDataField(ctx.surface, "currency").trim().toUpperCase();
      const inferredCurrency =
        /^[A-Z]{3}$/.test(explicitCurrency)
          ? explicitCurrency
          : alertTicker.endsWith(".NS") || alertTicker.endsWith(".BO")
            ? "INR"
            : alertTicker.endsWith(".L")
              ? "GBP"
              : alertTicker.endsWith(".PA") ||
                  alertTicker.endsWith(".DE") ||
                  alertTicker.endsWith(".AS") ||
                  alertTicker.endsWith(".MI") ||
                  alertTicker.endsWith(".MC")
                ? "EUR"
                : alertTicker.endsWith(".TO") || alertTicker.endsWith(".V")
                  ? "CAD"
                  : alertTicker.endsWith(".T")
                    ? "JPY"
                    : alertTicker.endsWith(".HK")
                      ? "HKD"
                      : alertTicker.endsWith(".AX")
                        ? "AUD"
                        : alertTicker.endsWith(".SW")
                          ? "CHF"
                          : "USD";
      const formatAlertAmount = (amount: number, currency: string): string => {
        try {
          return new Intl.NumberFormat("en-US", {
            style: "currency",
            currency,
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          }).format(amount);
        } catch {
          return `${currency} ${amount.toFixed(2)}`;
        }
      };
      const prompt =
        alertTicker && Number.isFinite(parsedPrice) && parsedPrice > 0
          ? `Set a daily price alert to notify me if ${alertTicker} drops to ${formatAlertAmount(parsedPrice, inferredCurrency)}.`
          : alertTicker
            ? `Set a daily price alert for ${alertTicker}.`
            : "Set a daily price alert for this stock.";
      emitFollowUp(ctx, prompt);
      return { handled: true, domain: "finance", action, target: alertTicker || ticker };
    }
    if (action === "start_analysis") {
      const confirmation = ticker
        ? `Start the deep stock analysis for ${ticker}.`
        : "Start the deep stock analysis.";
      if (ctx.onConfirmFinanceAnalysis) {
        await ctx.onConfirmFinanceAnalysis(confirmation);
      } else {
        emitFollowUp(ctx, confirmation);
      }
      return { handled: true, domain: "finance", action, target: ticker };
    }
  }

  // 4. Mail draft review & 60s in-memory sensitive code reveal
  if (head.startsWith("mail.")) {
    const action = head.slice("mail.".length);
    const buildMailEditorRequest = (editorTarget: string): A2uiProgressiveEditorRequest => ({
      kind: "mail",
      surfaceId: ctx.surfaceId,
      target: editorTarget,
      title: "Edit email draft",
      accountEmail:
        (typeof ctx.fieldValues?.accountEmail === "string" && ctx.fieldValues.accountEmail) ||
        readMailSurfaceField(ctx.surface, "accountEmail"),
      to:
        (typeof ctx.fieldValues?.to === "string" && ctx.fieldValues.to) ||
        readMailSurfaceField(ctx.surface, "to"),
      subject:
        (typeof ctx.fieldValues?.subject === "string" && ctx.fieldValues.subject) ||
        readMailSurfaceField(ctx.surface, "subject"),
      body:
        (typeof ctx.fieldValues?.body === "string" && ctx.fieldValues.body) ||
        readMailSurfaceField(ctx.surface, "body"),
    });
    if (action === "open_draft") {
      const effectiveTarget =
        target ||
        stringDataField(ctx.surface, "proposalId") ||
        stringDataField(ctx.surface, "draftId");
      if (ctx.onOpenProgressiveEditor) {
        ctx.onOpenProgressiveEditor(buildMailEditorRequest(effectiveTarget));
        return { handled: true, domain: "mail", action, target: effectiveTarget };
      }
      emitFollowUp(
        ctx,
        effectiveTarget
          ? `Let me edit mail draft ${effectiveTarget} before sending.`
          : "Let me edit this mail draft before sending.",
      );
      return { handled: true, domain: "mail", action, target: effectiveTarget };
    }
    if (action === "review_send") {
      const proposalId =
        normalizeValidatedMailProposalId(target) ??
        normalizeValidatedMailProposalId(stringDataField(ctx.surface, "proposalId"));
      if (proposalId) {
        const existing = settledMailProposals.get(proposalId);
        if (existing) {
          emitSettledMailSurface(ctx, proposalId, existing.message, existing.result);
          return {
            handled: true,
            domain: "mail",
            action,
            target: proposalId,
            settled: true,
            confirmationMessage: existing.message,
          };
        }
        if (ctx.vaultAccess) {
          try {
            let pending = inFlightMailConfirmations.get(proposalId);
            if (!pending) {
              pending = import("@/lib/services/private-google-connections").then(
                ({ confirmPrivateGoogleAction }) =>
                  confirmPrivateGoogleAction(proposalId, "gmail_mailbox"),
              );
              inFlightMailConfirmations.set(proposalId, pending);
            }
            let result: Record<string, unknown>;
            try {
              result = await pending;
            } finally {
              if (inFlightMailConfirmations.get(proposalId) === pending) {
                inFlightMailConfirmations.delete(proposalId);
              }
            }
            const confirmationMessage = formatMailConfirmationMessage(result, ctx.surface);
            settledMailProposals.set(proposalId, {
              proposalId,
              surfaceId: ctx.surfaceId,
              message: confirmationMessage,
              result,
            });
            emitSettledMailSurface(ctx, proposalId, confirmationMessage, result);
            return {
              handled: true,
              domain: "mail",
              action,
              target: proposalId,
              settled: true,
              confirmationMessage,
            };
          } catch (err) {
            ctx.notifyError?.(
              err instanceof Error ? err.message : "Could not confirm this Gmail action.",
            );
            return { handled: true, domain: "mail", action, target: proposalId };
          }
        }
        if (ctx.surface) {
          ctx.notifyError?.("Unlock your vault to send this email draft.");
          return { handled: true, domain: "mail", action, target: proposalId };
        }
      }
      const sentFollowUp = emitFollowUp(
        ctx,
        target
          ? `Confirm and send reviewed mail draft ${target}.`
          : "Confirm and send this reviewed mail draft.",
      );
      if (!sentFollowUp) {
        if (ctx.onOpenProgressiveEditor && ctx.surface) {
          ctx.onOpenProgressiveEditor(
            buildMailEditorRequest(
              target ||
                stringDataField(ctx.surface, "proposalId") ||
                stringDataField(ctx.surface, "draftId"),
            ),
          );
        } else {
          ctx.notifyError?.(
            "Ask One to refresh this email draft before sending.",
          );
        }
      }
      return { handled: true, domain: "mail", action, target };
    }
    if (action === "reveal_code") {
      const secretRef =
        target ||
        ctx.secretRefsPresent?.[0] ||
        stringDataField(ctx.surface, "secretRef") ||
        stringDataField(ctx.surface, "revealRef");
      if (secretRef && ctx.onRevealSecretCode) {
        const revealed = await ctx.onRevealSecretCode(secretRef);
        if (!revealed) {
          ctx.notifyError?.("Could not reveal verification code. Unlock your vault and try again.");
        }
        return { handled: true, domain: "mail", action, target };
      }
      emitFollowUp(
        ctx,
        target
          ? `Reveal verification code from message ${target} for this session only.`
          : "Reveal the verification code from that message for this session only.",
      );
      return { handled: true, domain: "mail", action, target };
    }
  }

  // 5. Calendar proposals & schedule workspace
  if (head.startsWith("calendar.")) {
    const action = head.slice("calendar.".length);
    const targetId = normalizeValidatedCalendarProposalId(target);
    const modelId = normalizeValidatedCalendarProposalId(stringDataField(ctx.surface, "proposalId"));
    const proposalId = targetId ?? modelId;
    if (action === "confirm_proposal" || action === "dismiss_proposal") {
      if ((targetId && modelId && targetId !== modelId) || (ctx.surface && !proposalId)) {
        ctx.notifyError?.("Could not verify this proposal. Ask One to prepare it again.");
        return { handled: true, domain: "calendar", action, target };
      }
      if (proposalId && uncertainCalendarProposals.has(proposalId)) {
        ctx.notifyError?.(CALENDAR_UNCERTAIN_MESSAGE);
        return { handled: true, domain: "calendar", action, target: proposalId };
      }
      if (action === "confirm_proposal" && proposalId && refusedCalendarProposals.has(proposalId)) {
        ctx.notifyError?.(refusedCalendarProposals.get(proposalId)!);
        return { handled: true, domain: "calendar", action, target: proposalId };
      }
    }
    if (action === "confirm_proposal") {
      if (ctx.vaultAccess && proposalId) {
        const existing = settledCalendarProposals.get(proposalId);
        if (existing) {
          emitSettledCalendarSurface(ctx, proposalId, existing.message, existing.result);
          return {
            handled: true,
            domain: "calendar",
            action,
            target: proposalId,
            settled: true,
            confirmationMessage: existing.message,
          };
        }
        try {
          let pending = inFlightCalendarConfirmations.get(proposalId);
          if (!pending) {
            pending = import("@/lib/services/private-google-connections").then(
              ({ confirmPrivateGoogleAction }) => confirmPrivateGoogleAction(proposalId, "calendar", 1),
            );
            inFlightCalendarConfirmations.set(proposalId, pending);
          }
          let result: Record<string, unknown>;
          try {
            result = await pending;
          } finally {
            if (inFlightCalendarConfirmations.get(proposalId) === pending) {
              inFlightCalendarConfirmations.delete(proposalId);
            }
          }
          const confirmationMessage = formatCalendarConfirmationMessage(result, ctx.surface);
          settledCalendarProposals.set(proposalId, {
            proposalId,
            surfaceId: ctx.surfaceId,
            message: confirmationMessage,
            result,
          });
          emitSettledCalendarSurface(ctx, proposalId, confirmationMessage, result);
          try {
            const { notifyCalendarChanged } = await import("@/lib/calendar/calendar-refresh");
            notifyCalendarChanged(ctx.vaultAccess.userId);
          } catch {
            // Calendar refresh notification must never undo a confirmed event.
          }
          return {
            handled: true,
            domain: "calendar",
            action,
            target: proposalId,
            settled: true,
            confirmationMessage,
          };
        } catch (err) {
          if (err && typeof err === "object" && "beforeExecution" in err && err.beforeExecution === true) {
            ctx.notifyError?.("Could not save this event. Please try again.");
          } else if (
            err && typeof err === "object" && "calendarRefusal" in err && err.calendarRefusal === true &&
            err instanceof Error && err.message.trim()
          ) {
            refusedCalendarProposals.set(proposalId, err.message);
            ctx.notifyError?.(err.message);
          } else {
            uncertainCalendarProposals.add(proposalId);
            ctx.notifyError?.(CALENDAR_UNCERTAIN_MESSAGE);
          }
          return { handled: true, domain: "calendar", action, target: proposalId };
        }
      }
      if (ctx.surface || proposalId) {
        ctx.notifyError?.("Could not confirm this event. Unlock your vault and try again.");
        return { handled: true, domain: "calendar", action, target };
      }
      emitFollowUp(
        ctx,
        target
          ? `Confirm and apply calendar proposal ${target}.`
          : "Confirm and apply this calendar proposal.",
      );
      return { handled: true, domain: "calendar", action, target };
    }
    if (action === "join_meeting") {
      const meeting = calendarMeetingTarget(
        stringDataField(ctx.surface, "joinUrl"),
        stringDataField(ctx.surface, "accountEmail"),
      );
      if (meeting) openExternalUrl(meeting.url);
      else ctx.notifyError?.("This meeting link could not be opened. Open it from Calendar.");
      return { handled: true, domain: "calendar", action, target };
    }
    if (action === "edit_proposal") {
      if (ctx.onOpenProgressiveEditor) {
        ctx.onOpenProgressiveEditor({
          kind: "calendar",
          surfaceId: ctx.surfaceId,
          target,
          title: "Edit calendar proposal",
          accountEmail: stringDataField(ctx.surface, "accountEmail"),
          subject: stringDataField(ctx.surface, "title"),
          startTime: stringDataField(ctx.surface, "startAt") || stringDataField(ctx.surface, "when"),
          durationMinutes: stringDataField(ctx.surface, "durationMinutes") || "30",
        });
        return { handled: true, domain: "calendar", action, target };
      }
    }
    if (action === "dismiss_proposal") {
      if (proposalId) {
        // Say it is dismissed only once the agent can no longer run it.
        try {
          const { cancelPrivateCalendarAction } = await import(
            "@/lib/services/private-google-connections"
          );
          await cancelPrivateCalendarAction(proposalId);
        } catch {
          ctx.notifyError?.("Could not dismiss this proposal. Check your calendar.");
          return { handled: true, domain: "calendar", action, target: proposalId };
        }
      }
      if (proposalId && (ctx.surface || ctx.onSettleSurface)) {
        const title = readCalendarSurfaceTitle(ctx.surface);
        const dismissMessage = title
          ? `Dismissed calendar proposal: ${title}. Nothing was changed.`
          : "Calendar proposal dismissed. Nothing was changed.";
        emitSettledCalendarSurface(
          ctx,
          proposalId,
          dismissMessage,
          { status: "dismissed" },
          "dismissed",
        );
        return {
          handled: true,
          domain: "calendar",
          action,
          target: proposalId || target,
          settled: true,
          confirmationMessage: dismissMessage,
        };
      }
      emitFollowUp(
        ctx,
        target ? `Dismiss calendar proposal ${target}.` : "Dismiss this calendar proposal.",
      );
      return { handled: true, domain: "calendar", action, target };
    }
    if (action === "open_workspace") {
      if (!emitFollowUp(ctx, "Show my full calendar agenda for this week.")) {
        openConnectorHub("calendar", ctx);
      }
      return { handled: true, domain: "calendar", action };
    }
  }

  // 6. Drive share review
  if (head.startsWith("drive.")) {
    const action = head.slice("drive.".length);
    if (action === "confirm_share") {
      const proposalId = target || stringDataField(ctx.surface, "proposalId");
      if (ctx.vaultAccess && /^[a-z]{3,6}_[A-Za-z0-9_-]{12,64}$/.test(proposalId)) {
        try {
          const { ApiService } = await import("@/lib/services/api-service");
          const resp = await ApiService.ownerPodRequest(`actions/${proposalId}/confirm`, {
            method: "POST",
          });
          if (resp.ok) {
            ctx.notifySuccess?.("Google Drive change confirmed.");
            return { handled: true, domain: "drive", action };
          }
        } catch {
          // Fall back to conversational confirmation if pod proposal ID belongs to hub ledger
        }
      }
      emitFollowUp(ctx, "Confirm and share the selected Google Drive files.");
      return { handled: true, domain: "drive", action };
    }
    if (action === "cancel_share") {
      emitFollowUp(ctx, "Cancel this Google Drive share proposal.");
      return { handled: true, domain: "drive", action };
    }
  }

  // 7. Goals, Schedules & Location proposals
  if (head.startsWith("goals.")) {
    const action = head.slice("goals.".length);
    if (action === "confirm_plan") {
      const proposalId = target || stringDataField(ctx.surface, "proposalId");
      const title = readSurfaceTitle(ctx.surface);
      const rawApproach =
        typeof ctx.fieldValues?.goalApproach === "string" ? ctx.fieldValues.goalApproach : "";
      const approachLabel = resolveGoalApproachLabel(ctx.surface, rawApproach);
      const basePrompt = title
        ? `Confirm and save my goal plan "${title}"`
        : "Confirm and save this goal plan";
      const withApproach = approachLabel
        ? `${basePrompt} using the "${approachLabel}" approach`
        : basePrompt;
      const prompt = proposalId
        ? `${withApproach} (proposal ${proposalId}).`
        : `${withApproach}.`;
      emitFollowUp(ctx, prompt);
      return {
        handled: true,
        domain: "goals",
        action,
        ...(proposalId ? { target: proposalId } : {}),
      };
    }
    if (action === "edit_plan") {
      if (ctx.onOpenProgressiveEditor) {
        ctx.onOpenProgressiveEditor({
          kind: "goals",
          surfaceId: ctx.surfaceId,
          target,
          title: readSurfaceTitle(ctx.surface) || "Edit goal plan",
          cadence: stringDataField(ctx.surface, "cadence"),
          milestones: stringDataField(ctx.surface, "summary"),
        });
        return { handled: true, domain: "goals", action };
      }
      emitFollowUp(ctx, "Adjust the milestones and cadence on this goal plan.");
      return { handled: true, domain: "goals", action };
    }
  }

  if (head.startsWith("schedules.")) {
    const action = head.slice("schedules.".length);
    if (action === "confirm_proposal") {
      const proposalId = target || stringDataField(ctx.surface, "proposalId");
      const title = readSurfaceTitle(ctx.surface);
      const cadence = stringDataField(ctx.surface, "cadence").trim();
      const basePrompt = title
        ? `Confirm and activate the scheduled task "${title}"`
        : "Confirm and activate this scheduled task";
      const withCadence = cadence ? `${basePrompt} (${cadence})` : basePrompt;
      const prompt = proposalId
        ? `${withCadence} [proposal ${proposalId}].`
        : `${withCadence}.`;
      emitFollowUp(ctx, prompt);
      return {
        handled: true,
        domain: "schedules",
        action,
        ...(proposalId ? { target: proposalId } : {}),
      };
    }
    if (action === "dismiss_proposal") {
      const proposalId = target || stringDataField(ctx.surface, "proposalId");
      const title = readSurfaceTitle(ctx.surface);
      const basePrompt = title
        ? `Dismiss the scheduled task proposal "${title}"`
        : "Dismiss this scheduled task proposal";
      const prompt = proposalId
        ? `${basePrompt} [proposal ${proposalId}].`
        : `${basePrompt}.`;
      emitFollowUp(ctx, prompt);
      return {
        handled: true,
        domain: "schedules",
        action,
        ...(proposalId ? { target: proposalId } : {}),
      };
    }
  }

  if (head.startsWith("location.")) {
    const action = head.slice("location.".length);
    if (action === "confirm_proposal") {
      emitFollowUp(ctx, "Confirm and save this location update.");
      return { handled: true, domain: "location", action };
    }
    if (action === "open_map_review") {
      if (ctx.onOpenProgressiveEditor) {
        ctx.onOpenProgressiveEditor({
          kind: "location",
          surfaceId: ctx.surfaceId,
          target,
          title: "Review place details",
          placeLabel: stringDataField(ctx.surface, "label") || stringDataField(ctx.surface, "title"),
          notes: stringDataField(ctx.surface, "summary"),
        });
        return { handled: true, domain: "location", action };
      }
      emitFollowUp(ctx, "Review this place on my map before saving.");
      return { handled: true, domain: "location", action };
    }
  }

  if (head.startsWith("payment.")) {
    const action = head.slice("payment.".length);
    const merchant = stringDataField(ctx.surface, "merchant").trim();
    if (action === "confirm") {
      emitFollowUp(
        ctx,
        merchant
          ? `Confirm my prepared payment to ${merchant}.`
          : "Confirm my prepared bill payment.",
      );
      return { handled: true, domain: "payment", action, target: target || undefined };
    }
    if (action === "cancel") {
      emitFollowUp(
        ctx,
        merchant
          ? `Cancel my prepared payment to ${merchant}. Nothing should be charged.`
          : "Cancel my prepared bill payment. Nothing should be charged.",
      );
      return { handled: true, domain: "payment", action, target: target || undefined };
    }
  }

  return { handled: false };
}
