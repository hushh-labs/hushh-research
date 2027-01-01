// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { dispatchA2uiSurfaceIntent } from "@/lib/a2ui/intent-registry";
import {
  applyA2uiMessage,
  ONE_A2UI_CATALOG,
} from "@/lib/a2ui/surface-store";
import { parseAgentActivityExperience } from "@/lib/agent/agui-structured-experiences";

describe("Modular Morphy-One A2UI v1.0 Intent Registry, History Restoration & TabsView", () => {
  it("joins the next meeting from its own account, and only over a safe link", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const notifyError = vi.fn();
    const join = (joinUrl?: string) => dispatchA2uiSurfaceIntent({
      surfaceId: "next", intent: "calendar.join_meeting", notifyError,
      surface: { dataModel: { surfaceKind: "calendar_next_meeting", joinUrl, accountEmail: "owner@example.com" } } as never,
    });
    expect(await join("https://meet.google.com/abc-defg-hij")).toMatchObject({ handled: true, domain: "calendar" });
    expect(open).toHaveBeenCalledWith(
      "https://meet.google.com/abc-defg-hij?authuser=owner%40example.com", "_blank", "noopener,noreferrer");
    for (const bad of ["javascript:alert(1)", "http://meet.google.com/abc", undefined]) await join(bad);
    expect(open).toHaveBeenCalledTimes(1);
    expect(notifyError).toHaveBeenCalledTimes(3);
    open.mockRestore();
  });

  it("routes goals.confirm_plan and schedules confirm/dismiss into clear conversational confirmations without dead-ending", async () => {
    const goalPrompts: string[] = [];
    const notifyError = vi.fn();

    const goalStore = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "goal_plan_1",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "Build Emergency Reserve",
            capabilityAccent: "pkm",
            children: ["approach_choice", "actions"],
          },
          {
            id: "approach_choice",
            component: "RadioChoice",
            fieldName: "goalApproach",
            label: "Select approach",
            options: [
              { value: "steady", label: "Steady Monthly Transfer" },
              { value: "fast", label: "90-Day Sprint" },
            ],
            defaultValue: "steady",
          },
          {
            id: "actions",
            component: "ActionRow",
            actions: [
              { label: "Save goal", intent: "goals.confirm_plan:goal_prop_42", variant: "primary" },
            ],
          },
        ],
        dataModel: {
          surfaceKind: "goal_plan",
          title: "Build Emergency Reserve",
          proposalId: "goal_prop_42",
        },
      },
    });
    const goalOutcome = await dispatchA2uiSurfaceIntent({
      surfaceId: "goal_plan_1",
      intent: "goals.confirm_plan:goal_prop_42",
      surface: goalStore.get("goal_plan_1"),
      fieldValues: { goalApproach: "fast" },
      onFollowUpPrompt: (p) => goalPrompts.push(p),
      notifyError,
    });
    expect(notifyError).not.toHaveBeenCalled();
    expect(goalOutcome).toEqual({
      handled: true,
      domain: "goals",
      action: "confirm_plan",
      target: "goal_prop_42",
    });
    expect(goalPrompts[0]).toContain("Build Emergency Reserve");
    expect(goalPrompts[0]).toContain("90-Day Sprint");
    expect(goalPrompts[0]).toContain("goal_prop_42");

    const schedStore = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "sched_prop_1",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "Weekly Utility Audit",
            capabilityAccent: "pkm",
            children: ["actions"],
          },
          {
            id: "actions",
            component: "ActionRow",
            actions: [
              { label: "Cancel", intent: "schedules.dismiss_proposal:sched_prop_77", variant: "outline" },
              { label: "Activate schedule", intent: "schedules.confirm_proposal:sched_prop_77", variant: "primary" },
            ],
          },
        ],
        dataModel: {
          surfaceKind: "schedule_proposal",
          title: "Weekly Utility Audit",
          cadence: "Mondays at 8:00 AM",
          proposalId: "sched_prop_77",
        },
      },
    });

    const schedPrompts: string[] = [];
    const confirmSched = await dispatchA2uiSurfaceIntent({
      surfaceId: "sched_prop_1",
      intent: "schedules.confirm_proposal:sched_prop_77",
      surface: schedStore.get("sched_prop_1"),
      onFollowUpPrompt: (p) => schedPrompts.push(p),
      notifyError,
    });
    expect(confirmSched).toEqual({
      handled: true,
      domain: "schedules",
      action: "confirm_proposal",
      target: "sched_prop_77",
    });
    expect(schedPrompts[0]).toContain("Weekly Utility Audit");
    expect(schedPrompts[0]).toContain("Mondays at 8:00 AM");
    expect(schedPrompts[0]).toContain("sched_prop_77");

    const dismissSched = await dispatchA2uiSurfaceIntent({
      surfaceId: "sched_prop_1",
      intent: "schedules.dismiss_proposal:sched_prop_77",
      surface: schedStore.get("sched_prop_1"),
      onFollowUpPrompt: (p) => schedPrompts.push(p),
      notifyError,
    });
    expect(dismissSched).toEqual({
      handled: true,
      domain: "schedules",
      action: "dismiss_proposal",
      target: "sched_prop_77",
    });
    expect(schedPrompts[1]).toContain("Dismiss");
    expect(schedPrompts[1]).toContain("Weekly Utility Audit");
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("routes all 8 connector intents cleanly through Workspace connections or Profile pane", async () => {
    const onOpenConnections = vi.fn();
    const onFollowUpPrompt = vi.fn();

    for (const provider of ["gmail", "calendar", "drive"] as const) {
      const res = await dispatchA2uiSurfaceIntent({
        surfaceId: `conn_${provider}`,
        intent: `connector.connect:${provider}`,
        onOpenConnections,
        onFollowUpPrompt,
      });
      expect(res).toEqual({
        handled: true,
        domain: "connector",
        action: "connect",
        target: provider,
      });
      expect(onOpenConnections).toHaveBeenCalledWith(provider, expect.anything());
    }

    for (const provider of ["contacts", "plaid", "stripe", "custom"]) {
      const res = await dispatchA2uiSurfaceIntent({
        surfaceId: `conn_${provider}`,
        intent: `connector.open_hub:${provider}`,
      });
      expect(res).toEqual({
        handled: true,
        domain: "connector",
        action: "open_hub",
        target: provider,
      });
    }

    const onContinueConnector = vi.fn();
    const locRes = await dispatchA2uiSurfaceIntent({
      surfaceId: "conn_location",
      intent: "connector.connect:location",
      onContinueConnector,
      onFollowUpPrompt,
    });
    expect(locRes).toEqual({
      handled: true,
      domain: "connector",
      action: "connect",
      target: "location",
    });
    expect(onContinueConnector).toHaveBeenCalledWith("location");

    const refreshRes = await dispatchA2uiSurfaceIntent({
      surfaceId: "conn_plaid",
      intent: "connector.refresh:plaid",
      onContinueConnector,
      onFollowUpPrompt,
    });
    expect(refreshRes.handled).toBe(true);
    expect(onContinueConnector).toHaveBeenCalledWith("plaid");
    expect(onFollowUpPrompt).not.toHaveBeenCalled();

    const nativeConnectMod = await import("@/lib/one/google-native-connect");
    const connectSpy = vi
      .spyOn(nativeConnectMod, "connectGoogleConnector")
      .mockResolvedValue({ ok: true, status: "connected" });
    try {
      const unlockedPrompts: string[] = [];
      const inlineCal = await dispatchA2uiSurfaceIntent({
        surfaceId: "conn_calendar_inline",
        intent: "connector.connect:calendar",
        vaultAccess: { userId: "owner_1", vaultOwnerToken: "cap_token" },
        onFollowUpPrompt: (p) => unlockedPrompts.push(p),
      });
      expect(inlineCal).toEqual({
        handled: true,
        domain: "connector",
        action: "connect",
        target: "calendar",
      });
      expect(connectSpy).toHaveBeenCalledWith(
        "calendar",
        expect.objectContaining({
          includeCalendarList: true,
          vaultOwnerCapability: "cap_token",
        }),
      );
      // This surface has no continuation handler. Never send a substitute user prompt.
      expect(unlockedPrompts).toEqual([]);
      await dispatchA2uiSurfaceIntent({
        surfaceId: "conn_calendar_inline",
        intent: "connector.refresh:calendar",
        onContinueConnector: () => false,
        onFollowUpPrompt: (p) => unlockedPrompts.push(p),
      });
      expect(unlockedPrompts).toEqual([]);
    } finally {
      connectSpy.mockRestore();
    }
  });

  it("opens Calendar access only from the current connector card", async () => {
    const onOpenConnections = vi.fn();
    const notifyError = vi.fn();
    const resume = vi.fn();
    const card = {
      surfaceId: "restored_calendar",
      intent: "connector.open_hub:calendar",
      onOpenConnections,
      onContinueConnector: resume,
      notifyError,
    };

    const stale = await dispatchA2uiSurfaceIntent({ ...card, isCurrent: () => false });
    expect(stale).toEqual({ handled: true, domain: "connector", action: "open_hub", target: "calendar" });
    expect(onOpenConnections).not.toHaveBeenCalled();
    expect(notifyError).toHaveBeenCalledExactlyOnceWith(
      "This card is out of date. Ask One to check your connection again.",
    );

    await dispatchA2uiSurfaceIntent({ ...card, isCurrent: () => true });
    expect(onOpenConnections).toHaveBeenCalledExactlyOnceWith("calendar", expect.anything());
    expect(onOpenConnections.mock.calls[0][1].dataset.connectorAction).toBe("manage");
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
  });

  it("requires a current connector card before starting access or sending a refresh", async () => {
    const notifyError = vi.fn();
    const dispatch = vi.fn();
    const intents = ["connector.reconnect:calendar", "connector.refresh:calendar", "plaid.refresh"];
    for (const intent of intents) {
      await dispatchA2uiSurfaceIntent({
        surfaceId: "old_card",
        intent,
        isCurrent: () => false,
        onOpenConnections: dispatch,
        onContinueConnector: dispatch,
        onFollowUpPrompt: dispatch,
        notifyError,
      });
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(notifyError).toHaveBeenCalledTimes(intents.length);
  });

  it("ignores a late connector failure instead of opening Profile in a different chat", async () => {
    const profile = await import("@/lib/navigation/profile-pane");
    const open = vi.spyOn(profile, "openProfilePane").mockImplementation(() => undefined);
    const notice = vi.fn();
    let current = true;
    try {
      const pending = dispatchA2uiSurfaceIntent({
        surfaceId: "location_card",
        intent: "connector.connect:location",
        vaultAccess: { userId: "owner", vaultOwnerToken: "synthetic" },
        isCurrent: () => current,
        onContinueConnector: notice,
        notifyError: notice,
        notifySuccess: notice,
      });
      current = false;
      await pending;
      expect(open).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  it.each(["connect:drive", "reconnect:contacts", "add_account:gmail", "connect:calendar"])(
    "keeps the pending request on hold for an unconfirmed Google receipt on %s",
    async (intent) => {
      const google = await import("@/lib/one/google-native-connect");
      const login = vi.spyOn(google, "connectGoogleConnector").mockResolvedValueOnce({
        ok: true, status: "connected", legacyCleanup: "unconfirmed",
      });
      const success = vi.fn();
      const resume = vi.fn();
      const notice = vi.fn();
      try {
        await dispatchA2uiSurfaceIntent({
          surfaceId: "account",
          intent: "connector." + intent,
          vaultAccess: { userId: "owner", vaultOwnerToken: "synthetic" },
          onContinueConnector: resume,
          onFollowUpPrompt: resume,
          notifySuccess: success,
          notifyError: notice,
        });
        expect(login).toHaveBeenCalledOnce();
        expect(resume).not.toHaveBeenCalled();
        expect(success).not.toHaveBeenCalled();
        expect(notice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("again to verify"));
      } finally {
        login.mockRestore();
      }
    },
  );

  it("does not resume an unverified Gmail request through Refresh status", async () => {
    const google = await import("@/lib/one/google-native-connect");
    const sessions = await import("@/lib/vault/session-epoch");
    const status = await import("@/lib/services/private-google-connections");
    const read = vi.spyOn(status, "privateGoogleStatus").mockResolvedValue({
      connectorId: "gmail", status: "connected", capabilities: { read: true, manage: true }, accessLevel: "manage",
    });
    const login = vi.spyOn(google, "connectGoogleConnector").mockResolvedValueOnce({
      ok: true, status: "connected", legacyCleanup: "unconfirmed",
    }).mockResolvedValueOnce({ ok: true, status: "connected" });
    const resume = vi.fn();
    const notify = vi.fn();
    const tap = (action: string) => dispatchA2uiSurfaceIntent({
      surfaceId: "mail", intent: `connector.${action}:gmail`,
      vaultAccess: { userId: "owner", vaultOwnerToken: "synthetic" },
      onContinueConnector: resume, onFollowUpPrompt: resume, notifyError: notify,
    });
    try {
      await tap("reconnect");
      await tap("refresh");
      expect(resume).not.toHaveBeenCalled();
      expect(notify).toHaveBeenCalledTimes(2);
      expect(login).toHaveBeenCalledWith("gmail", expect.objectContaining({ requireSignIn: true }));
      sessions.advanceVaultSessionEpoch();
      await dispatchA2uiSurfaceIntent({
        surfaceId: "mail", intent: "connector.refresh:gmail",
        surface: { dataModel: { status: "reconnect_required" } } as NonNullable<Parameters<typeof dispatchA2uiSurfaceIntent>[0]["surface"]>,
        vaultAccess: { userId: "owner", vaultOwnerToken: "synthetic" },
        onContinueConnector: resume, onFollowUpPrompt: resume,
      });
      expect(resume).not.toHaveBeenCalled();
      await tap("reconnect");
      expect(resume).toHaveBeenCalledExactlyOnceWith("gmail");
    } finally {
      read.mockRestore();
      login.mockRestore();
      sessions.advanceVaultSessionEpoch();
    }
  });

  it("requires a current Pod receipt before Refresh can continue a Google request", async () => {
    const status = await import("@/lib/services/private-google-connections");
    const read = vi.spyOn(status, "privateGoogleStatus");
    const resume = vi.fn();
    let current = true;
    const tap = () => dispatchA2uiSurfaceIntent({
      surfaceId: "mail", intent: "connector.refresh:gmail",
      vaultAccess: { userId: "owner", vaultOwnerToken: "synthetic" },
      isCurrent: () => current, onContinueConnector: resume, onFollowUpPrompt: resume,
    });
    const ready = { connectorId: "gmail", status: "connected", capabilities: { read: true, manage: true }, accessLevel: "manage" } as const;
    try {
      read.mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce({ ...ready, status: "absent" })
        .mockImplementationOnce(async () => { current = false; return ready; })
        .mockResolvedValueOnce(ready);
      await tap();
      await tap();
      await tap();
      expect(resume).not.toHaveBeenCalled();
      current = true;
      await tap();
      expect(resume).toHaveBeenCalledExactlyOnceWith("gmail");
      expect(read).toHaveBeenLastCalledWith("gmail", undefined, { force: true });
    } finally {
      read.mockRestore();
    }
  });

  it("discards late Google results when the initiating card was cancelled or the chat changed", async () => {
    const mod = await import("@/lib/one/google-native-connect");
    const connect = vi.spyOn(mod, "connectGoogleConnector");
    const resume = vi.fn();
    const notice = vi.fn();
    let current = true;
    const ctx = {
      surfaceId: "calendar_card",
      intent: "connector.connect:calendar",
      vaultAccess: { userId: "owner", vaultOwnerToken: "synthetic" },
      isCurrent: () => current,
      onContinueConnector: resume,
      onFollowUpPrompt: notice,
      notifySuccess: notice,
      notifyError: notice,
    };
    try {
      connect.mockImplementationOnce(async () => {
        current = false;
        return { ok: true, status: "connected" } as const;
      });
      await dispatchA2uiSurfaceIntent(ctx);
      expect(resume).not.toHaveBeenCalled();
      expect(notice).not.toHaveBeenCalled();
      expect(connect.mock.calls[0][1]?.isCurrent?.()).toBe(false);
      current = true;
      connect.mockResolvedValueOnce({ ok: true, status: "connected" });
      await dispatchA2uiSurfaceIntent(ctx);
      expect(resume).toHaveBeenCalledExactlyOnceWith("calendar");
      expect(connect.mock.calls[1][1]?.isCurrent?.()).toBe(true);
    } finally {
      connect.mockRestore();
    }
  });

  // UAT-12: Add another account that signed in to a mailbox already connected
  // was announced as "Added another Gmail account." while nothing was added.
  it("never reports an add account sign-in that added nothing as an added account", async () => {
    const nativeConnectMod = await import("@/lib/one/google-native-connect");
    const connectSpy = vi.spyOn(nativeConnectMod, "connectGoogleConnector");
    try {
      const run = async () => {
        const notifySuccess = vi.fn();
        const notifyError = vi.fn();
        const prompts: string[] = [];
        const resume = vi.fn();
        await dispatchA2uiSurfaceIntent({
          surfaceId: "conn_gmail_add",
          onContinueConnector: resume,
          intent: "connector.add_account:gmail",
          vaultAccess: { userId: "owner_1", vaultOwnerToken: "cap_token" },
          onFollowUpPrompt: (p) => prompts.push(p),
          notifySuccess,
          notifyError,
        });
        return { notifySuccess, notifyError, prompts, resume };
      };
      connectSpy.mockResolvedValueOnce({ ok: false, code: "MAIL_ACCOUNT_ALREADY_CONNECTED", accountId: "a".repeat(32) });
      const duplicate = await run();
      expect(connectSpy).toHaveBeenLastCalledWith("gmail", expect.objectContaining({ mailAccount: { mode: "add" } }));
      expect(duplicate.notifySuccess).not.toHaveBeenCalled();
      expect(duplicate.notifyError).toHaveBeenCalledWith("This Gmail account is already connected. Choose another Google account.");
      expect(duplicate.prompts).toEqual([]);
      expect(duplicate.resume).not.toHaveBeenCalled();

      // Negative control: a real new account is still announced and refreshed.
      connectSpy.mockResolvedValueOnce({ ok: true, status: "connected", accountId: "b".repeat(32) });
      const added = await run();
      expect(added.notifySuccess).toHaveBeenCalledWith("Added another Gmail account.");
      expect(added.prompts).toEqual([]);
      expect(added.resume).toHaveBeenCalledExactlyOnceWith("gmail");
    } finally {
      connectSpy.mockRestore();
    }
  });

  it("routes Finance, Plaid, Mail, Calendar, Drive, Goals, Schedules, and Location intents and fails closed on unknown intents", async () => {
    const navigated: string[] = [];
    const prompts: string[] = [];
    const confirmed: string[] = [];

    await dispatchA2uiSurfaceIntent({
      surfaceId: "fin_1",
      intent: "finance.upload_statement",
      navigate: (href) => navigated.push(href),
    });
    expect(navigated[0]).toContain("/import");

    await dispatchA2uiSurfaceIntent({
      surfaceId: "fin_2",
      intent: "finance.start_analysis:nvda",
      onConfirmFinanceAnalysis: async (text) => {
        confirmed.push(text);
      },
    });
    expect(confirmed).toEqual(["Start the deep stock analysis for NVDA."]);

    for (const intent of [
      "plaid.refresh",
      "finance.refresh_market",
      "finance.refresh_stock:aapl",
      "finance.switch_portfolio",
      "finance.delete_portfolio",
      "finance.share_portfolio:verified_advisor",
      "mail.open_draft:msg_42",
      "mail.review_send:msg_42",
      "mail.reveal_code:otp_99",
      "calendar.confirm_proposal:prop_1",
      "calendar.dismiss_proposal:prop_1",
      "calendar.open_workspace",
      "drive.confirm_share",
      "drive.cancel_share",
      "goals.edit_plan",
      "location.confirm_proposal",
      "location.open_map_review",
    ]) {
      const outcome = await dispatchA2uiSurfaceIntent({
        surfaceId: "surface_test",
        intent,
        onFollowUpPrompt: (p) => prompts.push(p),
      });
      expect(outcome.handled).toBe(true);
    }
    expect(prompts.length).toBe(17);

    const unknown = await dispatchA2uiSurfaceIntent({
      surfaceId: "surface_test",
      intent: "unregistered.domain_action",
    });
    expect(unknown).toEqual({ handled: false });
  });

  it("restores validated Morphy-One A2UI v1.0 TabsView surfaces from encrypted history descriptors and fires ActionRow intents", () => {
    const rawCreateSurface = {
      version: "1.0",
      createSurface: {
        surfaceId: "fin_portfolio_hist_1",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "Portfolio ledger",
            subtitle: "Editorial multi-tab summary",
            capabilityAccent: "finance",
            children: ["hero_metrics", "ledger_tabs", "footer_actions"],
          },
          {
            id: "hero_metrics",
            component: "MetricStrip",
            items: [
              { label: "Total value", value: { "@path": "/portfolio/totalValue" } },
              { label: "Positions", value: { "@path": "/portfolio/positionCount" } },
            ],
          },
          {
            id: "ledger_tabs",
            component: "TabsView",
            defaultValue: "holdings",
            tabs: [
              { value: "holdings", label: "Holdings", childId: "holdings_table" },
              { value: "sources", label: "Sources", childId: "sources_kv" },
            ],
          },
          {
            id: "holdings_table",
            component: "DataTable",
            label: "Portfolio holdings",
            columns: ["Symbol", "Value"],
            rows: [["NVDA", "$48,200"]],
          },
          {
            id: "sources_kv",
            component: "KeyValueList",
            rows: [{ label: "Custody", value: "Zero-knowledge encrypted Vault" }],
          },
          {
            id: "footer_actions",
            component: "ActionRow",
            actions: [
              {
                label: "Import statement",
                intent: "finance.upload_statement",
                variant: "outline",
              },
            ],
          },
        ],
        dataModel: {
          surfaceKind: "custom_preview",
          portfolio: {
            totalValue: "$128,400.00",
            positionCount: "6 holdings",
          },
        },
      },
    };

    const parsed = parseAgentActivityExperience("one.a2ui_surface.v1", {
      message: rawCreateSurface,
    });
    expect(parsed?.type).toBe("one.a2ui_surface.v1");
    if (parsed?.type !== "one.a2ui_surface.v1") {
      throw new Error("Expected restored one.a2ui_surface.v1 experience");
    }

    const onSurfaceAction = vi.fn();
    render(
      <A2uiSurfaceView
        surfaceId={parsed.surfaceId}
        surface={parsed.surface}
        onSurfaceAction={onSurfaceAction}
      />,
    );

    expect(screen.getByText("Portfolio ledger")).toBeTruthy();
    expect(screen.getByText("$128,400.00")).toBeTruthy();
    expect(screen.getByText("NVDA")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Import statement" }));
    expect(onSurfaceAction).toHaveBeenCalledWith(
      "fin_portfolio_hist_1",
      "finance.upload_statement",
      expect.objectContaining({ fieldValues: {} }),
    );

    // Reject unknown catalogId fail-closed
    const invalidCatalog = parseAgentActivityExperience("one.a2ui_surface.v1", {
      message: {
        version: "1.0",
        createSurface: {
          surfaceId: "bad_1",
          catalogId: "untrusted.catalog/v9",
          components: [{ id: "root", component: "SurfaceCard", title: "Bad", children: [] }],
        },
      },
    });
    expect(invalidCatalog).toBeNull();
  });

  it("validates TabsView in applyA2uiMessage and renders the active tab cleanly", () => {
    const store = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "tabs_test",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "Market movers",
            capabilityAccent: "finance",
            children: ["movers_tabs"],
          },
          {
            id: "movers_tabs",
            component: "TabsView",
            defaultValue: "gainers",
            tabs: [
              { value: "gainers", label: "Top Gainers", childId: "gainers_note" },
              { value: "losers", label: "Top Losers", childId: "losers_note" },
            ],
          },
          { id: "gainers_note", component: "TextBlock", text: "Gainers active view" },
          { id: "losers_note", component: "TextBlock", text: "Losers active view" },
        ],
      },
    });
    expect(store.size).toBe(1);
    const surface = store.get("tabs_test")!;
    render(<A2uiSurfaceView surfaceId="tabs_test" surface={surface} />);
    expect(screen.getByText("Gainers active view")).toBeTruthy();
  });

  it("executes in-memory 60s secretRef OTP reveal and progressive Sheet editor without emitting chat prompts", async () => {
    const onFollowUpPrompt = vi.fn();
    const onRevealSecretCode = vi.fn().mockResolvedValue(true);
    const onOpenProgressiveEditor = vi.fn();

    const otpOutcome = await dispatchA2uiSurfaceIntent({
      surfaceId: "otp_surface_1",
      intent: "mail.reveal_code:one_secret_ref:otp_123",
      onFollowUpPrompt,
      onRevealSecretCode,
    });
    expect(otpOutcome.handled).toBe(true);
    expect(onRevealSecretCode).toHaveBeenCalledWith("one_secret_ref:otp_123");
    expect(onFollowUpPrompt).not.toHaveBeenCalled();

    for (const [intent, expectedKind] of [
      ["mail.open_draft:draft_1", "mail"],
      ["goals.edit_plan", "goals"],
      ["location.open_map_review", "location"],
      ["calendar.edit_proposal:prop_1", "calendar"],
    ] as const) {
      const editOutcome = await dispatchA2uiSurfaceIntent({
        surfaceId: `edit_${expectedKind}`,
        intent,
        onFollowUpPrompt,
        onOpenProgressiveEditor,
      });
      expect(editOutcome.handled).toBe(true);
      expect(onOpenProgressiveEditor).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: expectedKind }),
      );
    }
    expect(onFollowUpPrompt).not.toHaveBeenCalled();
  });

  it("settles the Calendar proposal card, emits a durable plain-English confirmation, and guards double-taps", async () => {
    const privateGoogle = await import("@/lib/services/private-google-connections");
    const registry = await import("@/lib/a2ui/intent-registry");
    registry.resetSettledCalendarProposalsForTests();

    const proposalId = "gcal_DoubleTapGuard_1234567890";
    const confirmSpy = vi.spyOn(privateGoogle, "confirmPrivateGoogleAction").mockResolvedValue({
      status: "confirmed",
      action: "create",
      account_id: "default",
      calendar_id: "primary",
      event: {
        id: "evt_sync_42",
        title: "Architecture Sync",
      },
    });
    const settledEvents: Array<Record<string, unknown>> = [];
    const onWindowSettled = (event: Event) => {
      settledEvents.push((event as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener(registry.A2UI_SURFACE_SETTLED_EVENT, onWindowSettled);

    try {
      const store = applyA2uiMessage(new Map(), {
        version: "1.0",
        createSurface: {
          surfaceId: "cal_prop_settle_1",
          catalogId: ONE_A2UI_CATALOG,
          components: [
            {
              id: "root",
              component: "SurfaceCard",
              title: "Architecture Sync",
              capabilityAccent: "calendar",
              semanticRole: "action",
              children: ["event_details", "actions"],
            },
            {
              id: "event_details",
              component: "KeyValueList",
              rows: [
                { label: "When", value: "Mon, Dec 14 · 2:50 AM - 3:20 AM IST (30 min)" },
                { label: "Guests", value: "Jhumma Roy" },
              ],
            },
            {
              id: "actions",
              component: "ActionRow",
              align: "end",
              actions: [
                {
                  label: "Not now",
                  intent: `calendar.dismiss_proposal:${proposalId}`,
                  variant: "outline",
                  density: "default",
                },
                {
                  label: "Add to Calendar",
                  intent: `calendar.confirm_proposal:${proposalId}`,
                  variant: "primary",
                  semanticRole: "action",
                  density: "default",
                },
              ],
            },
          ],
          dataModel: {
            surfaceKind: "calendar_proposal",
            calendarAction: "create",
            title: "Architecture Sync",
            when: "Mon, Dec 14 · 2:50 AM - 3:20 AM IST (30 min)",
            proposalId,
          },
        },
      });
      const surface = store.get("cal_prop_settle_1")!;
      const notifySuccess = vi.fn();
      const notifyError = vi.fn();
      const onSettleSurface = vi.fn();
      const onAppendConfirmationMessage = vi.fn();

      const { rerender } = render(
        <A2uiSurfaceView
          surfaceId="cal_prop_settle_1"
          surface={surface}
          onSurfaceAction={async (sid, intent) => {
            await dispatchA2uiSurfaceIntent({
              surfaceId: sid,
              intent,
              surface,
              vaultAccess: { userId: "owner_1", vaultOwnerToken: "cap_token" },
              notifySuccess,
              notifyError,
              onSettleSurface,
              onAppendConfirmationMessage,
            });
          }}
        />,
      );

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Add to Calendar" }));
      });
      await vi.waitFor(() => expect(onAppendConfirmationMessage).toHaveBeenCalledTimes(1));
      rerender(<A2uiSurfaceView surfaceId="cal_prop_settle_1" surface={surface} />);

      const expectedReceipt =
        "Added to your calendar: Architecture Sync on Mon, Dec 14 · 2:50 AM - 3:20 AM IST (30 min).";
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(notifyError).not.toHaveBeenCalled();
      expect(notifySuccess).toHaveBeenCalledWith(expectedReceipt);
      expect(onAppendConfirmationMessage).toHaveBeenCalledWith(expectedReceipt);
      expect(onSettleSurface).toHaveBeenCalledWith({
        surfaceId: "cal_prop_settle_1",
        status: "confirmed",
        message: expectedReceipt,
        proposalId,
      });
      expect(settledEvents[0]).toMatchObject({
        surfaceId: "cal_prop_settle_1",
        proposalId,
        domain: "calendar",
        status: "confirmed",
        message: expectedReceipt,
      });
      expect(registry.isCalendarProposalSettled(proposalId)).toBe(true);

      // Durable receipt stays rendered in the card and the action button is disabled & settled.
      expect(screen.getByText(expectedReceipt)).toBeInTheDocument();
      const settledBtn = screen.getByRole("button", { name: "Added to Calendar" });
      expect(settledBtn).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Not now" })).not.toBeInTheDocument();

      // Re-dispatching the same proposal stays idempotent and never triggers a second API call.
      const replay = await dispatchA2uiSurfaceIntent({
        surfaceId: "cal_prop_settle_1",
        intent: `calendar.confirm_proposal:${proposalId}`,
        surface,
        vaultAccess: { userId: "owner_1", vaultOwnerToken: "cap_token" },
        notifySuccess,
        notifyError,
      });
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(replay).toMatchObject({
        handled: true,
        domain: "calendar",
        action: "confirm_proposal",
        target: proposalId,
        settled: true,
        confirmationMessage: expectedReceipt,
      });
    } finally {
      window.removeEventListener(registry.A2UI_SURFACE_SETTLED_EVENT, onWindowSettled);
      confirmSpy.mockRestore();
      registry.resetSettledCalendarProposalsForTests();
    }
  });

  it("routes stripe_paying connect to /api/scope-commerce/payment-methods/setup and seller payouts to /api/one/payouts/onboard", async () => {
    const apiMod = await import("@/lib/services/api-service");
    const fetchSpy = vi.spyOn(apiMod.ApiService, "apiFetch");
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const onFollowUpPrompt = vi.fn();

    try {
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            url: "https://checkout.stripe.com/c/pay/cs_test_paying_setup",
            mode: "setup",
            charged: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

      const payingRes = await dispatchA2uiSurfaceIntent({
        surfaceId: "conn_stripe_paying",
        intent: "connector.connect:stripe_paying",
        vaultAccess: {
          userId: "owner_1",
          vaultOwnerToken: "cap_token",
          getFirebaseIdToken: async () => "fb_id_tok_123",
        },
      });
      expect(payingRes).toEqual({
        handled: true,
        domain: "connector",
        action: "connect",
        target: "stripe_paying",
      });
      expect(fetchSpy).toHaveBeenCalledWith(
        "/api/scope-commerce/payment-methods/setup",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            Authorization: "Bearer fb_id_tok_123",
          }),
        }),
      );
      expect(openSpy).toHaveBeenCalledWith(
        "https://checkout.stripe.com/c/pay/cs_test_paying_setup",
        "_blank",
        "noopener,noreferrer",
      );

      // Seller payouts (`connector.connect:stripe` without purpose="paying") uses /api/one/payouts/onboard.
      fetchSpy.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ url: "https://connect.stripe.com/express/onboarding/acct_1" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      const payoutRes = await dispatchA2uiSurfaceIntent({
        surfaceId: "conn_stripe_payouts",
        intent: "connector.connect:stripe",
        vaultAccess: { userId: "owner_1", vaultOwnerToken: "cap_token" },
      });
      expect(payoutRes).toEqual({
        handled: true,
        domain: "connector",
        action: "connect",
        target: "stripe",
      });
      expect(fetchSpy).toHaveBeenLastCalledWith(
        "/api/one/payouts/onboard",
        expect.objectContaining({ method: "POST" }),
      );

      // Payment confirmation / cancellation intents emit clear follow-ups.
      const confirmRes = await dispatchA2uiSurfaceIntent({
        surfaceId: "pay_prep_1",
        intent: "payment.confirm:billpay_1",
        onFollowUpPrompt,
      });
      expect(confirmRes).toEqual({
        handled: true,
        domain: "payment",
        action: "confirm",
        target: "billpay_1",
      });
      expect(onFollowUpPrompt).toHaveBeenCalledWith("Confirm my prepared bill payment.");
    } finally {
      fetchSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it("settles mail.review_send inline with recipient, subject, timestamp, and double-click deduplication", async () => {
    const privateGoogle = await import("@/lib/services/private-google-connections");
    const registry = await import("@/lib/a2ui/intent-registry");
    registry.resetSettledMailProposalsForTests();

    const proposalId = "gmod_MailSettleGuard_1234567890";
    let resolveConfirm!: (value: Record<string, unknown>) => void;
    const confirmSpy = vi
      .spyOn(privateGoogle, "confirmPrivateGoogleAction")
      .mockImplementation(
        () =>
          new Promise<Record<string, unknown>>((resolve) => {
            resolveConfirm = resolve;
          }),
      );
    const settledEvents: Array<Record<string, unknown>> = [];
    const onWindowSettled = (event: Event) => {
      settledEvents.push((event as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener(registry.A2UI_SURFACE_SETTLED_EVENT, onWindowSettled);

    try {
      const store = applyA2uiMessage(new Map(), {
        version: "1.0",
        createSurface: {
          surfaceId: "mail_draft_settle_1",
          catalogId: ONE_A2UI_CATALOG,
          components: [
            {
              id: "root",
              component: "SurfaceCard",
              title: "Review reply",
              capabilityAccent: "mail",
              children: ["draft_details", "actions"],
            },
            {
              id: "draft_details",
              component: "KeyValueList",
              rows: [
                { label: "To", value: "alice@example.com" },
                { label: "Subject", value: "Q1 Architecture Sync" },
              ],
            },
            {
              id: "actions",
              component: "ActionRow",
              align: "end",
              actions: [
                {
                  label: "Open composer",
                  intent: `mail.open_draft:${proposalId}`,
                  variant: "outline",
                  density: "default",
                },
                {
                  label: "Review and send",
                  intent: `mail.review_send:${proposalId}`,
                  variant: "primary",
                  semanticRole: "action",
                  density: "default",
                },
              ],
            },
          ],
          dataModel: {
            surfaceKind: "mail_draft",
            proposalId,
            to: "alice@example.com",
            subject: "Q1 Architecture Sync",
          },
        },
      });
      const surface = store.get("mail_draft_settle_1")!;
      const notifySuccess = vi.fn();
      const notifyError = vi.fn();
      const onUpdateSurface = vi.fn();
      const onSettleSurface = vi.fn();
      const onAppendConfirmationMessage = vi.fn();

      const dispatchOnce = () =>
        dispatchA2uiSurfaceIntent({
          surfaceId: "mail_draft_settle_1",
          intent: `mail.review_send:${proposalId}`,
          surface,
          vaultAccess: { userId: "owner_1", vaultOwnerToken: "cap_token" },
          notifySuccess,
          notifyError,
          onUpdateSurface,
          onSettleSurface,
          onAppendConfirmationMessage,
        });

      // Fire two rapid concurrent taps; in-flight deduplication must call the API only once.
      const firstPromise = dispatchOnce();
      const secondPromise = dispatchOnce();
      await vi.waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));

      resolveConfirm({
        status: "sent",
        action: "send_email",
        message_id: "msg_sent_101",
        to: "alice@example.com",
        subject: "Q1 Architecture Sync",
        sent_at: "2026-12-21T16:30:00Z",
      });

      const [firstOutcome, secondOutcome] = await Promise.all([firstPromise, secondPromise]);
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(confirmSpy).toHaveBeenCalledWith(proposalId, "gmail_mailbox");
      expect(notifyError).not.toHaveBeenCalled();

      expect(firstOutcome).toMatchObject({
        handled: true,
        domain: "mail",
        action: "review_send",
        target: proposalId,
        settled: true,
      });
      expect(secondOutcome).toMatchObject({
        handled: true,
        domain: "mail",
        action: "review_send",
        target: proposalId,
        settled: true,
      });
      const msg = firstOutcome.handled ? firstOutcome.confirmationMessage : "";
      expect(msg).toContain('Sent "Q1 Architecture Sync" to alice@example.com at ');
      expect(onUpdateSurface).toHaveBeenCalledWith(surface);
      expect(onSettleSurface).toHaveBeenCalledWith({
        surfaceId: "mail_draft_settle_1",
        status: "confirmed",
        message: msg,
        proposalId,
      });
      expect(onAppendConfirmationMessage).toHaveBeenCalledWith(msg);
      expect(notifySuccess).toHaveBeenCalledWith(msg);
      expect(settledEvents[0]).toMatchObject({
        surfaceId: "mail_draft_settle_1",
        proposalId,
        domain: "mail",
        status: "confirmed",
        message: msg,
      });
      expect(registry.isMailProposalSettled(proposalId)).toBe(true);

      // Rendered surface flips title in place from Review reply -> Sent with disabled button & inline receipt banner.
      render(<A2uiSurfaceView surfaceId="mail_draft_settle_1" surface={surface} />);
      expect(screen.getByText(msg!)).toBeInTheDocument();
      expect(screen.queryByText("Review reply")).not.toBeInTheDocument();
      const sentBtn = screen.getByRole("button", { name: "Sent" });
      expect(sentBtn).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Open composer" })).not.toBeInTheDocument();
      expect(msg).not.toContain("—");

      // Replaying an already-settled mail proposal never re-sends.
      const replay = await dispatchOnce();
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(replay).toMatchObject({
        handled: true,
        domain: "mail",
        action: "review_send",
        target: proposalId,
        settled: true,
        confirmationMessage: msg,
      });
    } finally {
      window.removeEventListener(registry.A2UI_SURFACE_SETTLED_EVENT, onWindowSettled);
      confirmSpy.mockRestore();
      registry.resetSettledMailProposalsForTests();
    }
  });

  it("extracts mail.open_draft fields from KeyValueList/TextBlock and settles Review email draft in place on typed send", async () => {
    const registry = await import("@/lib/a2ui/intent-registry");
    registry.resetSettledMailProposalsForTests();

    const proposalId = "gmod_TypedSendSyncDraft_1234567890";
    const store = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "mail_draft_typed_sync_1",
        catalogId: ONE_A2UI_CATALOG,
        components: [
          {
            id: "root",
            component: "SurfaceCard",
            title: "Review email draft",
            subtitle: "Staged for your review. Nothing is sent until you confirm.",
            capabilityAccent: "mail",
            children: ["draft_meta", "draft_body", "actions"],
          },
          {
            id: "draft_meta",
            component: "KeyValueList",
            rows: [
              { label: "From", value: "owner@hussh.si" },
              { label: "To", value: "maya@example.com" },
              { label: "Subject", value: "Launch Checklist" },
            ],
          },
          {
            id: "draft_body",
            component: "TextBlock",
            text: "Everything is ready for tomorrow morning.",
            emphasis: "body",
          },
          {
            id: "actions",
            component: "ActionRow",
            align: "end",
            actions: [
              {
                label: "Open composer",
                intent: `mail.open_draft:${proposalId}`,
                variant: "outline",
                density: "default",
              },
              {
                label: "Review and send",
                intent: `mail.review_send:${proposalId}`,
                variant: "primary",
                semanticRole: "action",
                density: "default",
              },
            ],
          },
        ],
        dataModel: {
          surfaceKind: "mail_draft",
          proposalId,
        },
      },
    });
    const surface = store.get("mail_draft_typed_sync_1")!;

    // 1. Open composer recovers To / Subject / Body / Account from KeyValueList + TextBlock even when dataModel omits them.
    const onOpenProgressiveEditor = vi.fn();
    const openOutcome = await dispatchA2uiSurfaceIntent({
      surfaceId: "mail_draft_typed_sync_1",
      intent: `mail.open_draft:${proposalId}`,
      surface,
      onOpenProgressiveEditor,
    });
    expect(openOutcome.handled).toBe(true);
    expect(onOpenProgressiveEditor).toHaveBeenCalledWith({
      kind: "mail",
      surfaceId: "mail_draft_typed_sync_1",
      target: proposalId,
      title: "Edit email draft",
      accountEmail: "owner@hussh.si",
      to: "maya@example.com",
      subject: "Launch Checklist",
      body: "Everything is ready for tomorrow morning.",
    });

    // 2. Typed send emits A2UI_SURFACE_SETTLED_EVENT and flips the card in place from Review email draft -> Sent with local timestamp receipt.
    const settledEvents: Array<Record<string, unknown>> = [];
    const onSettled = (event: Event) => {
      settledEvents.push((event as CustomEvent<Record<string, unknown>>).detail);
    };
    window.addEventListener(registry.A2UI_SURFACE_SETTLED_EVENT, onSettled);
    try {
      const receipt = registry.dispatchTypedMailSendSettlement({
        proposalId,
        status: "sent",
        sentAt: "Today, 9:14 AM IST",
        surface,
        surfaceId: "mail_draft_typed_sync_1",
      });
      expect(receipt).not.toBeNull();
      expect(receipt!.message).toBe('Sent "Launch Checklist" to maya@example.com at Today, 9:14 AM IST.');
      expect(receipt!.message).not.toContain("—");
      expect(registry.isMailProposalSettled(proposalId)).toBe(true);
      expect(settledEvents).toHaveLength(1);
      expect(settledEvents[0]).toMatchObject({
        domain: "mail",
        proposalId,
        status: "confirmed",
        mailStatus: "sent",
        message: receipt!.message,
      });

      render(<A2uiSurfaceView surfaceId="mail_draft_typed_sync_1" surface={surface} />);
      expect(screen.queryByText("Review email draft")).not.toBeInTheDocument();
      expect(screen.queryByText("Staged for your review. Nothing is sent until you confirm.")).not.toBeInTheDocument();
      expect(screen.getByText(receipt!.message)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Sent" })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "Open composer" })).not.toBeInTheDocument();
    } finally {
      window.removeEventListener(registry.A2UI_SURFACE_SETTLED_EVENT, onSettled);
      registry.resetSettledMailProposalsForTests();
    }
  });
});
