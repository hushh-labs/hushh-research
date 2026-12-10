// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import type { WorkspaceConnectorProvider } from "@/lib/agent/connector-read-receipt";
import {
  downloadChatAttachment,
  parseDeliverableA2uiIntent,
  promoteChatAttachmentToFiles,
} from "@/lib/agent/chat-attachments";
import {
  openProfilePane,
  profileConnectorsLocation,
} from "@/lib/navigation/profile-pane";
import { buildKaiImportRoute, buildKaiMarketRoute, ROUTES } from "@/lib/navigation/routes";
import type { A2uiSurfaceFieldValues } from "./agent-bridge";
import type { A2uiSurface } from "./surface-store";

export type A2uiIntentDispatchContext = {
  surfaceId: string;
  intent: string;
  surface?: A2uiSurface | null;
  fieldValues?: A2uiSurfaceFieldValues;
  secretRefsPresent?: string[];
  conversationId?: string | null;
  messageId?: string;
  onFollowUpPrompt?: (prompt: string) => void;
  onConfirmFinanceAnalysis?: (confirmation: string) => Promise<void> | void;
  onOpenConnections?: (
    provider: WorkspaceConnectorProvider,
    trigger: HTMLButtonElement,
  ) => void;
  navigate?: (href: string) => void;
  notifySuccess?: (message: string) => void;
  notifyError?: (message: string) => void;
};

export type A2uiIntentDispatchOutcome =
  | { handled: true; domain: string; action: string; target?: string }
  | { handled: false };

const WORKSPACE_CONNECTORS = new Set<WorkspaceConnectorProvider>([
  "gmail",
  "calendar",
  "drive",
]);

const CONNECTOR_DETAIL_MAP: Record<string, string | null> = {
  gmail: "gmail",
  calendar: "calendar",
  drive: "drive",
  contacts: "contacts",
  plaid: "plaid",
  stripe: "stripe",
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
  location: "Location",
  custom: "Custom MCP",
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

function openConnectorHub(
  provider: string,
  ctx: A2uiIntentDispatchContext,
): void {
  const cleanProvider = provider.trim().toLowerCase();
  if (
    WORKSPACE_CONNECTORS.has(cleanProvider as WorkspaceConnectorProvider) &&
    ctx.onOpenConnections
  ) {
    const trigger = resolveTriggerButton();
    if (trigger) {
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

export async function dispatchA2uiSurfaceIntent(
  ctx: A2uiIntentDispatchContext,
): Promise<A2uiIntentDispatchOutcome> {
  const rawIntent = String(ctx.intent || "").trim();
  if (!rawIntent) return { handled: false };

  // 1. Encrypted deliverables (preview / download / promote to One Files)
  const deliverable = parseDeliverableA2uiIntent(rawIntent);
  if (deliverable) {
    const rawName = ctx.surface?.dataModel?.fileName;
    const fileName = typeof rawName === "string" && rawName ? rawName : "deliverable";
    if (deliverable.action === "save_to_files") {
      try {
        await promoteChatAttachmentToFiles({
          fileId: deliverable.fileId,
          threadId: ctx.conversationId ?? "",
          messageId: ctx.messageId ?? "",
        });
        ctx.notifySuccess?.(`Saved "${fileName}" to One Files.`);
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

  const [head = "", rawTarget = ""] = rawIntent.split(":", 2);
  const target = rawTarget.trim();
  const navigate = ctx.navigate ?? defaultNavigate;
  const { pathname, search, href } = currentOriginPathAndSearch();

  // 2. Unified 8-Connector actions (`connector.<action>:<provider>`)
  if (head.startsWith("connector.")) {
    const action = head.slice("connector.".length);
    const provider = target.toLowerCase() || "custom";
    const label = CONNECTOR_LABELS[provider] ?? "connector";
    if (action === "refresh") {
      emitFollowUp(ctx, `Refresh my ${label} status and continue.`);
      return { handled: true, domain: "connector", action, target: provider };
    }
    if (provider === "location" && (action === "connect" || action === "reconnect")) {
      if (!emitFollowUp(ctx, "Check my location permission for this turn and continue.")) {
        openConnectorHub(provider, ctx);
      }
      return { handled: true, domain: "connector", action, target: provider };
    }
    if (
      action === "connect" ||
      action === "add_account" ||
      action === "reconnect" ||
      action === "open_hub"
    ) {
      openConnectorHub(provider, ctx);
      return { handled: true, domain: "connector", action, target: provider };
    }
  }

  // 3. Finance, Portfolio, Plaid, Market Movers & Stock Analysis
  if (head === "plaid.refresh") {
    emitFollowUp(ctx, "Refresh my Plaid balances and cash flow.");
    return { handled: true, domain: "plaid", action: "refresh" };
  }
  if (head.startsWith("finance.")) {
    const action = head.slice("finance.".length);
    const ticker = target.toUpperCase();
    if (action === "upload_statement") {
      navigate(buildKaiImportRoute(href));
      return { handled: true, domain: "finance", action };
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

  // 4. Mail draft review & sensitive code reveal
  if (head.startsWith("mail.")) {
    const action = head.slice("mail.".length);
    if (action === "open_draft") {
      emitFollowUp(
        ctx,
        target
          ? `Let me edit mail draft ${target} before sending.`
          : "Let me edit this mail draft before sending.",
      );
      return { handled: true, domain: "mail", action, target };
    }
    if (action === "review_send") {
      emitFollowUp(
        ctx,
        target
          ? `Confirm and send reviewed mail draft ${target}.`
          : "Confirm and send this reviewed mail draft.",
      );
      return { handled: true, domain: "mail", action, target };
    }
    if (action === "reveal_code") {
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
    if (action === "confirm_proposal") {
      emitFollowUp(
        ctx,
        target
          ? `Confirm and apply calendar proposal ${target}.`
          : "Confirm and apply this calendar proposal.",
      );
      return { handled: true, domain: "calendar", action, target };
    }
    if (action === "dismiss_proposal") {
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
      emitFollowUp(ctx, "Save and activate this goal plan.");
      return { handled: true, domain: "goals", action };
    }
    if (action === "edit_plan") {
      emitFollowUp(ctx, "Adjust the milestones and cadence on this goal plan.");
      return { handled: true, domain: "goals", action };
    }
  }

  if (head.startsWith("schedules.")) {
    const action = head.slice("schedules.".length);
    if (action === "confirm_proposal") {
      emitFollowUp(ctx, "Confirm and activate this recurring schedule.");
      return { handled: true, domain: "schedules", action };
    }
    if (action === "dismiss_proposal") {
      emitFollowUp(ctx, "Cancel this recurring schedule proposal.");
      return { handled: true, domain: "schedules", action };
    }
  }

  if (head.startsWith("location.")) {
    const action = head.slice("location.".length);
    if (action === "confirm_proposal") {
      emitFollowUp(ctx, "Confirm and save this location update.");
      return { handled: true, domain: "location", action };
    }
    if (action === "open_map_review") {
      emitFollowUp(ctx, "Review this place on my map before saving.");
      return { handled: true, domain: "location", action };
    }
  }

  return { handled: false };
}
