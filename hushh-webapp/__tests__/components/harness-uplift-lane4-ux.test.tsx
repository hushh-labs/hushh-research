// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  privateGoogleAccounts: vi.fn(),
  connectGoogleConnector: vi.fn(),
  readForAnswer: vi.fn(),
  rememberPortfolioCard: vi.fn(async () => undefined),
}));

vi.mock("@/lib/services/private-google-connections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/private-google-connections")>();
  return {
    ...actual,
    privateGoogleAccounts: mocks.privateGoogleAccounts,
  };
});

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ userId: "owner-1", user: { uid: "owner-1" }, loading: false }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: true,
    vaultKey: "test-vault-key",
    vaultOwnerToken: "test-owner-token",
  }),
}));

vi.mock("@/lib/finance/finance-financial-resource", () => ({
  KaiFinancialResourceService: { readForAnswer: mocks.readForAnswer },
}));

vi.mock("@/lib/finance/portfolio-chat-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/finance/portfolio-chat-context")>()),
  rememberPortfolioCard: mocks.rememberPortfolioCard,
}));

vi.mock("@/components/finance/charts/portfolio-allocation-bar", () => ({
  PortfolioAllocationBar: () => null,
}));
vi.mock("@/components/finance/charts/portfolio-history-chart", () => ({
  PortfolioHistoryChart: () => null,
}));
vi.mock("@/components/finance/performance/performance-strip", () => ({
  PerformanceStrip: () => null,
}));

import walletContract from "@/components/agent/wallet-widgets.voice-action-contract.json";
import { getKaiActionById } from "@/lib/finance/actions/finance-action-gateway";
import { A2uiConnectorSurfaceCard } from "@/components/a2ui/a2ui-connector-surface-card";
import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { ConnectorReadReceipt } from "@/components/agent/connector-read-receipt";
import { FinancePortfolioCard } from "@/components/agent/finance-portfolio-card";
import { OneStreamEventCard } from "@/components/agent/specialist-directive-card";
import { ChatAgentScheduleReview } from "@/components/scheduled-tasks/chat-agent-schedule-review";
import { ChatScheduleControlReview } from "@/components/scheduled-tasks/chat-schedule-control-review";
import { dispatchA2uiSurfaceIntent } from "@/lib/a2ui/intent-registry";
import {
  applyA2uiMessage,
  ONE_A2UI_CATALOG,
  type A2uiComponent,
  type A2uiSurfaces,
} from "@/lib/a2ui/surface-store";
import { formatConsentedFinancialSummary } from "@/lib/agent/agent-pkm-memory";
import { LiveTurnQueue, type QueuedInputPorts } from "@/lib/agent/agent-chat-live-turn-queue";
import { parseLiveMailSources } from "@/lib/agent/connector-read-receipt";
import { readPodScheduleControl } from "@/lib/agent/pod-schedule-proposal";
import {
  isReceiptPrivateVisible,
  RECEIPT_PRIVATE_SESSION_TTL_MS,
} from "@/lib/agent/receipt-answer-redaction";
import { humanizeConsentDescription, resolveConsentSupportingCopy } from "@/lib/consent/consent-display";
import { activePortfolioChatView } from "@/lib/finance/portfolio-chat-context";
import { summarizePortfolioSnapshot } from "@/lib/finance/portfolio-snapshot-summary";
import { formatAdkTraceSummary, parseSafeAdkTrace } from "@/lib/services/agent-chat-client";
import {
  formatLocalScheduleDateTime,
  ONE_TASK_TEMPLATE,
  PodScheduledTasksClient,
  type ScheduledTask,
} from "@/lib/services/pod-scheduled-tasks";
import { PRIVATE_GOOGLE_CONNECTOR_CHANGED } from "@/lib/services/private-google-connections";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";

const WEBAPP_ROOT = path.resolve(__dirname, "../..");

describe("Harness Uplift Lane 4 UX & QA Fixes", () => {
  beforeEach(() => {
    mocks.privateGoogleAccounts.mockReset();
    mocks.readForAnswer.mockReset();
    mocks.rememberPortfolioCard.mockReset();
    publishValidatedAuthSessionOwner("owner-1");
  });

  describe("1. Wallet inline in Chat", () => {
    it("declares chat screen reachability in wallet contract and generated webapp gateway", () => {
      expect(walletContract.defaults.reachability.screens).toContain("chat");
      for (const actionId of ["wallet.list", "wallet.add", "wallet.reveal"]) {
        const action = getKaiActionById(actionId);
        expect(action, `${actionId} exists in gateway`).not.toBeNull();
        expect(action?.reachability.screens).toContain("chat");
      }
    });

    it("mounts local onboarding handlers for wallet.list, wallet.add, and wallet.reveal in agent-chat-workspace", () => {
      const src = readFileSync(
        path.join(WEBAPP_ROOT, "components/agent/agent-chat-workspace.tsx"),
        "utf8",
      );
      expect(src).toContain('useLocalOnboardingActionHandler(\n    "wallet.list"');
      expect(src).toContain('useLocalOnboardingActionHandler(\n    "wallet.add"');
      expect(src).toContain('useLocalOnboardingActionHandler(\n    "wallet.reveal"');
      expect(src).toContain('data-testid="agent-chat-wallet-default-badge"');
      expect(src).toContain('data-testid="agent-chat-wallet-add-inline"');
    });
  });

  describe("2. Calendar List Scope & Connector UX", () => {
    it("passes includeCalendarList: true on connect, add, and reconnect for Google Calendar", () => {
      const src = readFileSync(
        path.join(WEBAPP_ROOT, "components/connections/private-google-connectors-panel.tsx"),
        "utf8",
      );
      const matches = src.match(/connector === 'calendar' \? \{ includeCalendarList: true \} : \{\}/g) ?? [];
      expect(matches).toHaveLength(3);
    });

    it("sets trigger.dataset.connectorAction = manage in openConnectorHub to avoid connectorInlineConnectRef loop", async () => {
      let observedAction: string | undefined;
      const onOpenConnections = vi.fn((_provider: string, trigger: HTMLButtonElement) => {
        observedAction = trigger.dataset.connectorAction;
      });
      const outcome = await dispatchA2uiSurfaceIntent({
        surfaceId: "cal-card",
        intent: "connector.open_hub:calendar",
        onOpenConnections,
      });
      expect(outcome.handled).toBe(true);
      expect(onOpenConnections).toHaveBeenCalledTimes(1);
      expect(observedAction).toBe("manage");
    });

    it("preserves direct Reconnect CTA on reconnect_required or needs_reauth and removes boilerplate footer copy", async () => {
      mocks.privateGoogleAccounts.mockResolvedValueOnce([
        {
          accountId: "cal-1",
          email: "owner@example.com",
          displayName: "Owner",
          isDefault: true,
          status: "connected",
          grantedScopes: [],
          capabilities: { read: true, manage: true },
          updatedAt: null,
        },
      ]);

      const surfaces = [
        {
          version: "1.0",
          createSurface: {
            catalogId: ONE_A2UI_CATALOG,
            surfaceId: "cal-reconnect",
            components: [
              {
                id: "root",
                component: "SurfaceCard",
                title: "Reconnect Google Calendar",
                capabilityAccent: "calendar",
                children: ["actions"],
              },
              {
                id: "actions",
                component: "ActionRow",
                actions: [
                  { label: "Manage", intent: "connector.open_hub:calendar", variant: "outline" },
                ],
              },
            ],
            dataModel: {
              surfaceKind: "connector_status",
              provider: "calendar",
              status: "reconnect_required",
            },
          },
        },
      ].reduce<A2uiSurfaces>((acc, msg) => applyA2uiMessage(acc, msg), new Map());

      const surface = surfaces.get("cal-reconnect")!;
      const root = surface.components.get("root") as Extract<A2uiComponent, { component: "SurfaceCard" }>;
      const onTrigger = vi.fn();

      const { container } = render(
        <A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={onTrigger} />,
      );

      await waitFor(() => {
        expect(screen.getAllByText("Reconnect needed")[0]).toBeVisible();
      });
      const reconnectBtn = screen.getByRole("button", { name: "Reconnect Google Calendar" });
      fireEvent.click(reconnectBtn);
      expect(onTrigger).toHaveBeenCalledWith("connector.reconnect:calendar");
      expect(container.textContent).not.toContain("Private to you. Disconnect anytime.");

      // After live reconnect event resolves with connected accounts, card transitions cleanly.
      mocks.privateGoogleAccounts.mockResolvedValueOnce([
        {
          accountId: "cal-1",
          email: "owner@example.com",
          displayName: "Owner",
          isDefault: true,
          status: "connected",
          grantedScopes: [],
          capabilities: { read: true, manage: true },
          updatedAt: null,
        },
      ]);
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent(PRIVATE_GOOGLE_CONNECTOR_CHANGED, { detail: { connector: "calendar", reason: "changed" } }),
        );
      });
      await waitFor(() => {
        expect(screen.getByText("Connected")).toBeVisible();
      });
    });

    it("keeps Reconnect CTA when one of multiple connected accounts has needs_reauth", async () => {
      mocks.privateGoogleAccounts.mockResolvedValueOnce([
        {
          accountId: "mail-1",
          email: "primary@example.com",
          displayName: "Primary",
          isDefault: true,
          status: "connected",
          grantedScopes: [],
          capabilities: { read: true, manage: true },
          updatedAt: null,
        },
        {
          accountId: "mail-2",
          email: "secondary@example.com",
          displayName: "Secondary",
          isDefault: false,
          status: "needs_reauth",
          grantedScopes: [],
          capabilities: { read: false, manage: false },
          updatedAt: null,
        },
      ]);
      const surfaces = [
        {
          version: "1.0",
          createSurface: {
            catalogId: ONE_A2UI_CATALOG,
            surfaceId: "mail-mixed",
            components: [
              { id: "root", component: "SurfaceCard", title: "Gmail", children: ["actions"] },
              {
                id: "actions",
                component: "ActionRow",
                actions: [
                  { label: "Manage", intent: "connector.open_hub:gmail", variant: "outline" },
                ],
              },
            ],
            dataModel: { surfaceKind: "connector_status", provider: "gmail", status: "connected" },
          },
        },
      ].reduce<A2uiSurfaces>((acc, msg) => applyA2uiMessage(acc, msg), new Map());
      const surface = surfaces.get("mail-mixed")!;
      const root = surface.components.get("root") as Extract<A2uiComponent, { component: "SurfaceCard" }>;

      render(<A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />);

      expect(await screen.findByRole("button", { name: "Reconnect Gmail" })).toBeVisible();
      expect(screen.getAllByText("Reconnect needed").length).toBeGreaterThanOrEqual(1);
    });

    it("renders amber Reconnect needed rows instead of grey Reading & changes dots when backend reports reconnect_required", async () => {
      mocks.privateGoogleAccounts.mockResolvedValueOnce([
        {
          accountId: "mail-1",
          email: "jhumma1101@gmail.com",
          displayName: "Primary",
          isDefault: true,
          status: "connected",
          grantedScopes: [],
          capabilities: { read: true, manage: true },
          updatedAt: null,
        },
        {
          accountId: "mail-2",
          email: "jhumma@hushh.ai",
          displayName: "Work",
          isDefault: false,
          status: "connected",
          grantedScopes: [],
          capabilities: { read: true, manage: true },
          updatedAt: null,
        },
      ]);
      const surfaces = [
        {
          version: "1.0",
          createSurface: {
            catalogId: ONE_A2UI_CATALOG,
            surfaceId: "mail-client-rotated",
            components: [
              { id: "root", component: "SurfaceCard", title: "Gmail", children: ["actions"] },
              {
                id: "actions",
                component: "ActionRow",
                actions: [
                  { label: "Manage", intent: "connector.open_hub:gmail", variant: "outline" },
                ],
              },
            ],
            dataModel: {
              surfaceKind: "connector_status",
              provider: "gmail",
              status: "reconnect_required",
            },
          },
        },
      ].reduce<A2uiSurfaces>((acc, msg) => applyA2uiMessage(acc, msg), new Map());
      const surface = surfaces.get("mail-client-rotated")!;
      const root = surface.components.get("root") as Extract<A2uiComponent, { component: "SurfaceCard" }>;

      const { container } = render(
        <A2uiConnectorSurfaceCard node={root} surface={surface} onTriggerAction={vi.fn()} />,
      );

      expect(await screen.findByText("Primary · Reconnect needed")).toBeVisible();
      expect(screen.getAllByText("Reconnect needed")[0]).toBeVisible();
      expect(container.textContent).not.toContain("Reading & changes");
      expect(container.querySelectorAll('[data-slot="a2ui-connector-accounts"] .bg-amber-500').length).toBe(2);
    });
  });

  describe("3. Chat UI, Matched Mail readability, and Portfolio fixes", () => {
    it("renders Matched Mail A2UI card as a readable wrapped list with sender, date, snippet, and Open mail link", () => {
      const surface = applyA2uiMessage(new Map(), {
        version: "1.0",
        createSurface: {
          catalogId: ONE_A2UI_CATALOG,
          surfaceId: "mail-1",
          components: [
            {
              id: "root",
              component: "SurfaceCard",
              title: "Matched mail",
              capabilityAccent: "mail",
              children: ["findings"],
            },
            {
              id: "findings",
              component: "DataTable",
              label: "Mail findings",
              columns: ["Email", "Summary"],
              rows: [
                [
                  "Quarterly Board Deck Review and Action Items for Next Tuesday Morning",
                  "Please review the updated revenue projections before 3 PM.",
                ],
              ],
            },
          ],
          dataModel: {
            surfaceKind: "mail_brief",
            items: [
              {
                sender: "finance@acme.com",
                date: "2026-12-10T15:30:00Z",
                threadId: "18f4ab2c9012de34",
              },
            ],
          },
        },
      }).get("mail-1")!;

      render(<A2uiSurfaceView surface={surface} />);

      const list = screen.getByRole("list", { name: "Mail findings" });
      expect(list).toBeVisible();
      expect(
        screen.getByText("Quarterly Board Deck Review and Action Items for Next Tuesday Morning"),
      ).toHaveClass("whitespace-normal", "break-words");
      expect(screen.getByText("finance@acme.com")).toBeVisible();
      expect(
        screen.getByText("Please review the updated revenue projections before 3 PM."),
      ).toBeVisible();
      const openLink = screen.getByRole("link", { name: /Open mail/i });
      expect(openLink).toHaveAttribute(
        "href",
        "https://mail.google.com/mail/#all/18f4ab2c9012de34",
      );
    });

    it("parses and renders Open mail link and wrapped subject in ConnectorReadReceipt", () => {
      const sources = parseLiveMailSources([
        {
          ordinal: 1,
          source_ref: "mail:1",
          sender: "Alice",
          subject: "Very long project kickoff subject line that must wrap cleanly on mobile viewports",
          snippet: "Agenda attached for tomorrow's sync.",
          received_at: "2026-12-11T10:00:00Z",
          unread: true,
          has_body: true,
          attachments: [],
          thread_id: "thread_abc12345",
          account_email: "owner@example.com",
        },
      ]);
      expect(sources?.[0]?.gmailUrl).toContain("mail.google.com");

      render(
        <ConnectorReadReceipt
          experience={{
            type: "one.connector_read.v1",
            connector: "mail",
            status: "ok",
            sourceRefs: ["mail:1"],
            truncated: false,
            metadataOnly: false,
            liveSources: sources,
          }}
        />,
      );

      expect(
        screen.getByText(
          "Very long project kickoff subject line that must wrap cleanly on mobile viewports",
        ),
      ).toHaveClass("whitespace-normal", "break-words");
      expect(screen.getByText("Agenda attached for tomorrow's sync.")).toBeVisible();
      expect(screen.getByTestId("mail-source-open-1")).toHaveAttribute(
        "href",
        "https://mail.google.com/mail/?authuser=owner%40example.com#all/thread_abc12345",
      );
    });

    it("keeps unlocked portfolio turns visible across conversationId hydration and redacts on lock or chat switch", () => {
      const now = 1_700_000_000_000;
      expect(RECEIPT_PRIVATE_SESSION_TTL_MS).toBeGreaterThanOrEqual(30 * 60 * 1000);

      // Captured with null conversationId before onStart hydrated, now active thread is conv-1.
      expect(
        isReceiptPrivateVisible(
          { ownerId: "owner-1", vaultEpoch: 2, conversationId: null, expiresAt: now + 60_000 },
          {
            ownerId: "owner-1",
            isVaultUnlocked: true,
            hasVaultKey: true,
            vaultEpoch: 2,
            conversationId: "conv-1",
            activeConversationIdRef: "conv-1",
            nowMs: now,
          },
        ),
      ).toBe(true);

      // Captured with conv-1 while React state still holds null but ref already points to conv-1.
      expect(
        isReceiptPrivateVisible(
          { ownerId: "owner-1", vaultEpoch: 2, conversationId: "conv-1", expiresAt: now + 60_000 },
          {
            ownerId: "owner-1",
            isVaultUnlocked: true,
            hasVaultKey: true,
            vaultEpoch: 2,
            conversationId: null,
            activeConversationIdRef: "conv-1",
            nowMs: now,
          },
        ),
      ).toBe(true);

      // Switching to a genuinely different conversation redacts cleanly.
      expect(
        isReceiptPrivateVisible(
          { ownerId: "owner-1", vaultEpoch: 2, conversationId: "conv-1", expiresAt: now + 60_000 },
          {
            ownerId: "owner-1",
            isVaultUnlocked: true,
            hasVaultKey: true,
            vaultEpoch: 2,
            conversationId: "conv-2",
            activeConversationIdRef: "conv-2",
            nowMs: now,
          },
        ),
      ).toBe(false);

      // Locking the vault redacts cleanly.
      expect(
        isReceiptPrivateVisible(
          { ownerId: "owner-1", vaultEpoch: 2, conversationId: "conv-1", expiresAt: now + 60_000 },
          {
            ownerId: "owner-1",
            isVaultUnlocked: false,
            hasVaultKey: false,
            vaultEpoch: 2,
            conversationId: "conv-1",
            nowMs: now,
          },
        ),
      ).toBe(false);
    });

    it("unifies total-value math (holdings + cash + receivables), staleness, and per-holding metrics across PKM summary and portfolio context", () => {
      const rawPortfolio = {
        account_info: {
          statement_period_end: "2021-06-30",
          currency: "USD",
          brokerage_name: "Brokerage Co",
        },
        account_summary: {
          cash_balance: 15_000,
          pending_receivables: 5_000,
        },
        holdings: [
          {
            symbol: "AAPL",
            name: "Apple Inc",
            quantity: 100,
            price: 150,
            market_value: 15_000,
            cost_basis: 18_000,
            unrealized_gain_loss: -3_000,
            unrealized_gain_loss_pct: -16.67,
            currency: "USD",
            identifier_type: "ticker" as const,
          },
          {
            symbol: "MSFT",
            name: "Microsoft Corp",
            quantity: 50,
            price: 300,
            market_value: 15_000,
            cost_basis: 10_000,
            unrealized_gain_loss: 5_000,
            unrealized_gain_loss_pct: 50,
            currency: "USD",
            identifier_type: "ticker" as const,
          },
        ],
      };

      const summary = summarizePortfolioSnapshot(rawPortfolio, {
        nowMs: Date.parse("2026-12-12T00:00:00Z"),
      });
      expect(summary.holdings_market_value).toBe(30_000);
      expect(summary.cash_value).toBe(15_000);
      expect(summary.receivables_value).toBe(5_000);
      expect(summary.total_value).toBe(50_000);
      expect(summary.is_stale).toBe(true);
      expect(summary.stale_days).toBeGreaterThan(1000);
      expect(summary.holdings[0]).toMatchObject({
        symbol: "AAPL",
        quantity: 100,
        unit_price: 150,
        cost_basis: 18_000,
        unrealized_gain: -3_000,
      });

      const pkmText = formatConsentedFinancialSummary({ portfolio: rawPortfolio });
      expect(pkmText).toContain("total $50,000");
      expect(pkmText).toContain("stale:");
      expect(pkmText).toContain("receivables $5,000");

      const chatView = activePortfolioChatView({
        userId: "owner-1",
        activeSource: "statement",
        activeStatementSnapshotId: "snap-1",
        statementSnapshots: [
          {
            id: "snap-1",
            fileName: "june-2021.pdf",
            statementPeriodEnd: "2021-06-30",
          },
        ],
        activePortfolio: rawPortfolio,
      } as Parameters<typeof activePortfolioChatView>[0]);
      expect(chatView?.performance.value).toBe(50_000);
      expect(chatView?.is_stale).toBe(true);
      expect(chatView?.positions[0]?.facts).toMatchObject({
        quantity: expect.any(Number),
        unit_price: expect.any(Number),
        cost_basis: expect.any(Number),
      });
    });

    it("surfaces stale statement warning and per-holding Ask an Advisor CTA on FinancePortfolioCard", async () => {
      mocks.readForAnswer.mockResolvedValue({
        isCurrent: () => true,
        resource: {
          userId: "owner-1",
          activeSource: "statement",
          activeStatementSnapshotId: "snap-2021",
          statementSnapshots: [
            {
              id: "snap-2021",
              fileName: "statement-2021.pdf",
              statementPeriodEnd: "2021-06-30",
            },
          ],
          activePortfolio: {
            account_info: { statement_period_end: "2021-06-30", currency: "USD" },
            holdings: [
              {
                symbol: "INTC",
                name: "Intel Corp",
                quantity: 100,
                price: 25,
                market_value: 2500,
                cost_basis: 4000,
                unrealized_gain_loss: -1500,
                unrealized_gain_loss_pct: -37.5,
                currency: "USD",
                identifier_type: "ticker",
              },
            ],
          },
        },
      });

      const onFollowUpPrompt = vi.fn();
      render(
        <FinancePortfolioCard
          section="holdings"
          defaultOpen
          onFollowUpPrompt={onFollowUpPrompt}
        />,
      );

      expect(await screen.findByTestId("portfolio-stale-badge")).toBeVisible();
      expect(screen.getByTestId("portfolio-freshness-warning")).toBeVisible();

      const askAdvisorBtn = screen.getByTestId("holding-ask-advisor-INTC");
      expect(askAdvisorBtn).toHaveTextContent("Ask an Advisor");
      fireEvent.click(askAdvisorBtn);
      expect(onFollowUpPrompt).toHaveBeenCalledWith(
        expect.stringContaining("INTC"),
      );
      expect(onFollowUpPrompt).toHaveBeenCalledWith(
        expect.stringContaining("financial advisor"),
      );
    });
  });

  describe("4. Stop button, Queue integrity, and Actionable error copy", () => {
    it("stops accepting offers immediately on LiveTurnQueue.stop() and returns waiting messages", async () => {
      const ports: QueuedInputPorts = {
        enqueue: vi.fn(async () => "queued"),
        withdraw: vi.fn(async () => "withdrawn"),
        status: vi.fn(async () => ({})),
        stop: vi.fn(async () => ({ stopped: true, returned: ["q1"] })),
      };
      const queue = new LiveTurnQueue(ports);
      queue.begin("conv-stop");
      expect(await queue.offer("q1", "First question?")).toBe("joining");
      const stopped = await queue.stop();
      expect(stopped).toEqual({ stopped: true, waiting: ["q1"] });
      expect(queue.liveConversationId).toBeNull();
      expect(await queue.offer("q2", "Next question?")).toBe("waiting");
    });

    it("surfaces plain-language actionable error copy instead of generic Step could not complete without leaking secrets", () => {
      const reconnectTrace = parseSafeAdkTrace({
        tool: "calendar_events",
        provider: "calendar",
        status: "failed",
        error_code: "reconnect_required",
      });
      expect(reconnectTrace?.error_code).toBe("reconnect_required");
      expect(formatAdkTraceSummary(reconnectTrace!)).toBe(
        "Google Calendar needs to be reconnected before checking that.",
      );

      const timeoutTrace = parseSafeAdkTrace({
        tool: "gmail_search_mail",
        provider: "gmail",
        status: "failed",
        reason: "timeout",
      });
      expect(formatAdkTraceSummary(timeoutTrace!)).toBe(
        "Gmail took too long to respond. Try again in a moment.",
      );

      const leakyTrace = parseSafeAdkTrace({
        tool: "gmail_search_mail",
        provider: "gmail",
        status: "failed",
        error_code: "Bearer eyJhbGciOi.secret traceback line 1",
      });
      expect(leakyTrace?.error_code).toBeUndefined();
      const summary = formatAdkTraceSummary(leakyTrace!);
      expect(summary).toContain("Gmail");
      expect(summary).not.toContain("Bearer");
      expect(summary).not.toContain("traceback");
      expect(summary).not.toBe("Step could not complete.");
    });
  });

  describe("5. Consent inline card & Reminders cancel API / local timezone", () => {
    it("strips Nav-governed jargon and Encrypted badge from inline shared access cards", () => {
      expect(
        humanizeConsentDescription("Personal agent standing read (Nav-governed)"),
      ).toBe("One can read your private memory when you ask.");
      expect(
        resolveConsentSupportingCopy({
          scopeDescription: "Personal agent standing read (Nav-governed)",
        }),
      ).toBe("One can read your private memory when you ask.");

      render(
        <OneStreamEventCard
          item={{
            id: "feed:1",
            eventKind: "shared_access_unlocked",
            actorLabel: "One",
            headline: "Information shared with One",
            detail: "Personal agent standing read (Nav-governed)",
            href: "/one/consent?tab=active",
            status: "pending",
          }}
        />,
      );

      expect(screen.queryByTestId("one-stream-event-badge")).toBeNull();
      expect(screen.queryByText(/Nav-governed/i)).toBeNull();
      expect(screen.queryByText("Encrypted")).toBeNull();
      expect(screen.getByText("One can read your private memory when you ask.")).toBeVisible();
    });

    it("wires ChatScheduleControlReview Cancel run to the real pod cancel API and formats local timezone", async () => {
      expect(
        readPodScheduleControl({
          status: "review_requested",
          type: "pod.schedule_control",
          operation: "cancel",
          query: "Morning check-in",
          refer_to_last: false,
        }),
      ).toEqual({
        operation: "cancel",
        query: "Morning check-in",
        referToLast: false,
      });

      const runAt = Math.floor(Date.now() / 1000) + 7200;
      const taskId = `schedule_${"e".repeat(32)}`;
      const task: ScheduledTask = {
        id: taskId,
        title: "Morning check-in",
        state: "scheduled",
        revision: 1,
        capability: ONE_TASK_TEMPLATE,
        repeat: "daily",
        timezone: "UTC",
        next_run_at: runAt,
        authorization_expires_at: runAt + 3600,
        last_run: null,
      };
      const cancelled: ScheduledTask = { ...task, state: "cancelled", revision: 2 };

      vi.spyOn(PodScheduledTasksClient.prototype, "status").mockResolvedValue({
        available: true,
        code: null,
        authorization_limit_at: runAt + 86400,
        templates: [ONE_TASK_TEMPLATE],
        tasks: [task],
      });
      const controlSpy = vi
        .spyOn(PodScheduledTasksClient.prototype, "control")
        .mockResolvedValue(cancelled);
      const onSettled = vi.fn();

      render(
        <ChatScheduleControlReview
          ownerId="owner-1"
          offer={{ operation: "cancel", query: "Morning check-in", referToLast: false }}
          disabled={false}
          onSettled={onSettled}
          onDismiss={vi.fn()}
        />,
      );

      const cancelBtn = await screen.findByRole("button", { name: "Cancel run" });
      fireEvent.click(cancelBtn);
      await waitFor(() => {
        expect(controlSpy).toHaveBeenCalledWith(task, "cancel", expect.any(AbortSignal));
        expect(onSettled).toHaveBeenCalledWith(cancelled, "cancelled");
      });

      // An explicit proposal zone can differ from the browser's default.
      const proposalTime = Date.parse("2026-12-15T04:30:00Z") / 1000;
      const formatted = formatLocalScheduleDateTime(proposalTime, "Asia/Kolkata");
      expect(formatted).toContain("10:00");

      const proposalView = render(
        <ChatAgentScheduleReview
          requestId="chat-card-1"
          ownerId="owner-1"
          disabled={false}
          proposal={{
            title: "Morning reminder",
            instruction: "Remind me at 9 AM.",
            repeat: "once",
            timezone: "Asia/Kolkata",
            runAt: proposalTime,
            endsAt: null,
          }}
          onReply={vi.fn()}
          onDismiss={vi.fn()}
          onScheduled={vi.fn()}
        />,
      );
      expect(proposalView.container.textContent).toContain(formatted);
      expect(proposalView.container.textContent).toContain("Asia/Kolkata");
    });
  });
});
