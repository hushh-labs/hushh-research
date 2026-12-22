import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentAttachmentDraftTray } from "@/components/agent/agent-attachment-composer";
import { FinancePortfolioCard } from "@/components/agent/finance-portfolio-card";
import { FinancePortfolioUploadCard } from "@/components/agent/finance-portfolio-upload-card";
import { FinanceShareProposal } from "@/components/agent/finance-share-proposal";
import { FinanceStockPreviewCard } from "@/components/agent/finance-stock-preview-card";
import { AgentBubble } from "@/components/agent/workspace/agent-bubble";
import { applyA2uiMessage, ONE_A2UI_CATALOG } from "@/lib/a2ui/surface-store";
import type { PendingChatAttachment } from "@/lib/agent/chat-attachments";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const mocks = vi.hoisted(() => ({
  userId: "owner" as string | null,
  unlocked: true,
  vaultKey: "key" as string | null,
  vaultOwnerToken: "token" as string | null,
  resource: vi.fn(),
  connectPlaid: vi.fn(),
  wikiSync: vi.fn(async () => undefined),
  startImport: vi.fn(),
  stockPreview: vi.fn(),
  advisorHistory: vi.fn(async () => ({ items: [] })),
  routerReplace: vi.fn(),
  importState: null as null | Record<string, unknown>,
  importMeta: null as null | Record<string, unknown>,
  shareCapture: vi.fn(() => ({
    userId: "owner",
    vaultKey: "key",
    vaultOwnerToken: "token",
    getIdToken: async () => "id-token",
    isCurrent: () => true,
    isSessionCurrent: () => true,
  })),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mocks.routerReplace, push: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: mocks.userId }) }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: mocks.unlocked,
    vaultKey: mocks.vaultKey,
    vaultOwnerToken: mocks.vaultOwnerToken,
  }),
}));
vi.mock("@/lib/finance/finance-financial-resource", () => ({
  KaiFinancialResourceService: { readForAnswer: mocks.resource },
}));
vi.mock("@/lib/finance/plaid-vault/vault-sync", () => ({
  connectVaultPlaid: mocks.connectPlaid,
}));
vi.mock("@/lib/finance/plaid-vault/wiki-posture-sync", () => ({
  syncPlaidPostureToPersonalWikiBestEffort: mocks.wikiSync,
}));
vi.mock("@/lib/services/api-service", () => ({
  ApiService: { getKaiStockPreview: mocks.stockPreview },
}));
vi.mock("@/lib/finance/actions/voice-surface-metadata", () => ({
  usePublishVoiceSurfaceMetadata: vi.fn(),
}));
vi.mock("@/lib/agent/local-onboarding-actions", () => ({
  useLocalOnboardingActionHandler: vi.fn(),
}));
vi.mock("@/lib/finance/import/chat-statement-import", () => ({
  subscribeChatStatementImport: () => () => {},
  readChatStatementImport: () => mocks.importState,
  readChatStatementImportMeta: () => mocks.importMeta,
  isChatStatementImportBusy: () =>
    mocks.importState?.phase === "processing" || mocks.importState?.phase === "review",
  startChatStatementImport: mocks.startImport,
  tryStartAttachedPortfolioImport: (req: { onStarted?: () => void }) => {
    const busy =
      mocks.importState?.phase === "processing" || mocks.importState?.phase === "review";
    if (busy) {
      return { started: false, busy: true, promise: Promise.resolve(false) };
    }
    req.onStarted?.();
    return { started: true, busy: false, promise: Promise.resolve(true) };
  },
  cancelChatStatementImport: vi.fn(),
  markChatStatementSaved: vi.fn(),
  discardChatStatementReview: vi.fn(),
}));
vi.mock("@/lib/finance-sharing/use-finance-share-context", () => ({
  useFinanceShareContext: () => ({
    capture: mocks.shareCapture,
    ready: mocks.unlocked,
    session: "s-1",
  }),
}));
vi.mock("@/lib/finance-sharing/use-portfolio-review", () => ({
  usePortfolioReview: () => ({
    state: { status: "ready" },
    input: null,
    review: {
      score: 82,
      takeaway: "Well-balanced core portfolio.",
      next_step: "Keep cash cushion steady.",
      reason: "Diversified across large-cap holdings.",
      advisor_reason: "Optional human check-in.",
    },
    refresh: vi.fn(),
  }),
}));
vi.mock("@/lib/advisor-review/service", () => ({
  AdvisorReviewService: {
    history: mocks.advisorHistory,
  },
}));
vi.mock("@/components/finance/advisor/portfolio-agent-review", () => ({
  PortfolioAgentReview: ({ onConnectAdvisor }: { onConnectAdvisor: () => void }) => (
    <div data-testid="inline-portfolio-agent-review">
      <span>Portfolio score 82/100</span>
      <button type="button" onClick={onConnectAdvisor}>
        Connect advisor from review
      </button>
    </div>
  ),
}));
vi.mock("@/components/finance/advisor/advisor-request-flow", () => ({
  AdvisorRequestFlow: ({
    onClose,
    onSent,
  }: {
    onClose: () => void;
    onSent: (id: string) => void;
  }) => (
    <div data-testid="mock-advisor-request-flow">
      <button type="button" onClick={() => onSent("11111111-2222-3333-4444-555555555555")}>
        Complete advisor send
      </button>
      <button type="button" onClick={onClose}>
        Close advisor request
      </button>
    </div>
  ),
}));
vi.mock("@/components/finance/advisor/advisor-workspace", () => ({
  AdvisorWorkspace: ({ id, onClose }: { id: string; onClose: () => void }) => (
    <div data-testid="mock-advisor-workspace" data-review-id={id}>
      <span>Advisor workspace {id}</span>
      <button type="button" onClick={onClose}>
        Close advisor workspace
      </button>
    </div>
  ),
}));
vi.mock("@/components/finance/sharing/finance-sharing-history-action", () => ({
  FinanceSharingHistoryAction: ({ label }: { label: string }) => <button type="button">{label}</button>,
}));
vi.mock("@/components/finance/charts/portfolio-allocation-bar", () => ({ PortfolioAllocationBar: () => null }));
vi.mock("@/components/finance/charts/portfolio-history-chart", () => ({ PortfolioHistoryChart: () => null }));
vi.mock("@/components/finance/performance/performance-strip", () => ({ PerformanceStrip: () => <div>PerformanceStrip</div> }));

const SAMPLE_PORTFOLIO_RESOURCE = {
  isCurrent: () => true,
  resource: {
    activeSource: "statement" as const,
    activeStatementSnapshotId: "snap-1",
    statementSnapshots: [],
    activePortfolio: {
      holdings: [
        {
          symbol: "VOO",
          name: "Vanguard S&P 500 ETF",
          identifier_type: "ticker",
          quantity: 100,
          price: 720.53,
          market_value: 72053,
          cost_basis: 58318,
          currency: "USD",
        },
        {
          symbol: "JNJ",
          name: "Johnson & Johnson",
          identifier_type: "ticker",
          quantity: 100,
          price: 182.78,
          market_value: 18278,
          cost_basis: 19730,
          currency: "USD",
        },
      ],
    },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.userId = "owner";
  mocks.unlocked = true;
  mocks.vaultKey = "key";
  mocks.vaultOwnerToken = "token";
  mocks.importState = null;
  mocks.importMeta = null;
  mocks.advisorHistory.mockResolvedValue({ items: [] });
  mocks.stockPreview.mockResolvedValue({
    symbol: "NVDA",
    active_pick_source: "default",
    quote: { company_name: "NVIDIA", price: 140.25, change_pct: 2.5, currency: "USD" },
  });
});

describe("Full in-chat Finance parity", () => {
  it("renders dual-path PDF/CSV + Plaid onboarding and post-import follow-up chips in FinancePortfolioUploadCard", () => {
    const onFollowUp = vi.fn();
    const { rerender } = render(
      <FinancePortfolioUploadCard offerId="offer-1" allowUpload onFollowUpPrompt={onFollowUp} />,
    );
    expect(screen.getByRole("button", { name: /Upload your portfolio/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Link via Plaid/i })).toBeEnabled();

    mocks.importState = {
      userId: "owner",
      offerId: "offer-1",
      phase: "saved",
    };
    mocks.importMeta = {
      userId: "owner",
      offerId: "offer-1",
      fileName: "fidelity.pdf",
      holdingsCount: 12,
    };
    rerender(
      <FinancePortfolioUploadCard offerId="offer-1" allowUpload onFollowUpPrompt={onFollowUp} />,
    );
    expect(screen.getByText(/Portfolio saved to your vault \(12 holdings\)/i)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Portfolio health & score" }));
    expect(onFollowUp).toHaveBeenCalledWith("Review my portfolio performance, score, and risk");
  });

  it("clears Plaid connected state on vault lock / epoch rotation and suppresses post-lock wiki sync", async () => {
    const onFollowUp = vi.fn();
    mocks.connectPlaid.mockResolvedValueOnce({ status: "connected", institutionName: "Fidelity" });
    const view = render(
      <FinancePortfolioUploadCard offerId="offer-plaid" allowUpload onFollowUpPrompt={onFollowUp} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Link via Plaid/i }));
    expect(await screen.findByText(/Fidelity connected and synced to your encrypted vault/i)).toBeVisible();
    expect(screen.getByRole("button", { name: "View portfolio" })).toBeVisible();
    expect(mocks.wikiSync).toHaveBeenCalledTimes(1);

    // Locking the vault must immediately clear prior connection banner & action chips
    mocks.unlocked = false;
    mocks.vaultKey = null;
    view.rerender(
      <FinancePortfolioUploadCard offerId="offer-plaid" allowUpload onFollowUpPrompt={onFollowUp} />,
    );
    expect(screen.queryByText(/Fidelity connected/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "View portfolio" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show my holdings" })).toBeNull();

    // Unlock fresh session and test in-flight Plaid connect race + double-click ref lock
    mocks.unlocked = true;
    mocks.vaultKey = "key-2";
    mocks.wikiSync.mockClear();
    let resolvePlaid!: (value: { status: "connected"; institutionName: string }) => void;
    mocks.connectPlaid.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePlaid = resolve; }),
    );
    view.rerender(
      <FinancePortfolioUploadCard offerId="offer-plaid" allowUpload onFollowUpPrompt={onFollowUp} />,
    );
    const plaidBtn = screen.getByRole("button", { name: /Link via Plaid/i });
    fireEvent.click(plaidBtn);
    fireEvent.click(plaidBtn);
    expect(mocks.connectPlaid).toHaveBeenCalledTimes(2); // 1 from earlier + 1 guarded click

    // Rotate vault session epoch while Plaid Link is still in-flight
    act(() => {
      advanceVaultSessionEpoch();
    });
    await act(async () => {
      resolvePlaid({ status: "connected", institutionName: "Schwab" });
    });
    expect(mocks.wikiSync).not.toHaveBeenCalled();
    expect(screen.queryByText(/Schwab connected/i)).toBeNull();
  });

  it("auto-opens FinanceStockPreviewCard when allowStart flips false -> true after streaming and honors manual collapse", async () => {
    const view = render(
      <FinanceStockPreviewCard ticker="NVDA" defaultOpen allowStart={false} />,
    );
    expect(screen.getByText("NVDA stock analysis preview")).toBeVisible();
    expect(mocks.stockPreview).not.toHaveBeenCalled();

    // Streaming finishes: allowStart flips false -> true
    view.rerender(
      <FinanceStockPreviewCard ticker="NVDA" defaultOpen allowStart />,
    );
    const details = screen.getByText("NVDA stock analysis").closest("details")!;
    expect(details.open).toBe(true);
    await waitFor(() => expect(mocks.stockPreview).toHaveBeenCalledWith(expect.objectContaining({ symbol: "NVDA" })));

    // Negative control: user collapses card and parent re-renders with allowStart=true -> stays closed
    details.open = false;
    fireEvent(details, new Event("toggle"));
    expect(details.open).toBe(false);

    view.rerender(
      <FinanceStockPreviewCard ticker="NVDA" defaultOpen allowStart />,
    );
    expect(screen.getByText("NVDA stock analysis").closest("details")!.open).toBe(false);
  });

  it("re-renders memoized AgentBubble when onA2uiFollowUpPrompt rotates so follow-up chips invoke the latest handler", async () => {
    mocks.resource.mockResolvedValue(SAMPLE_PORTFOLIO_RESOURCE);
    const surface = applyA2uiMessage(new Map(), {
      version: "1.0",
      createSurface: {
        surfaceId: "portfolio-holdings-1",
        catalogId: ONE_A2UI_CATALOG,
        components: [{ id: "root", component: "SavedPortfolio", section: "holdings" }],
      },
    }).get("portfolio-holdings-1")!;
    const nativeSurfaces = new Map([["portfolio-holdings-1", surface]]);
    const stableMessage = {
      id: "assistant-msg-1",
      role: "assistant" as const,
      text: "Here are your holdings.",
      timestamp: "9:41 AM",
      status: "done" as const,
    };

    const staleHandler = vi.fn();
    const freshHandler = vi.fn();
    const view = render(
      <AgentBubble
        message={stableMessage}
        nativeSurfaces={nativeSurfaces}
        allowNativeFinanceActions
        conversationId="thread-1"
        onA2uiFollowUpPrompt={staleHandler}
      />,
    );
    const chip = await screen.findByRole("button", { name: "Performance & health score" });

    // Simulate responseScope rotating while message & nativeSurfaces keep identical references
    view.rerender(
      <AgentBubble
        message={stableMessage}
        nativeSurfaces={nativeSurfaces}
        allowNativeFinanceActions
        conversationId="thread-1"
        onA2uiFollowUpPrompt={freshHandler}
      />,
    );

    fireEvent.click(chip);
    expect(freshHandler).toHaveBeenCalledWith("Review my portfolio performance, score, and risk");
    expect(staleHandler).not.toHaveBeenCalled();
  });

  it("opens FinancePortfolioCard immediately when defaultOpen is true and wires 1-tap Analyze + Winners & Losers", async () => {
    mocks.resource.mockResolvedValue(SAMPLE_PORTFOLIO_RESOURCE);
    const onFollowUp = vi.fn();
    const { rerender } = render(
      <FinancePortfolioCard
        section="holdings"
        conversationId="thread-1"
        defaultOpen
        onFollowUpPrompt={onFollowUp}
      />,
    );
    const analyzeBtn = await screen.findByRole("button", { name: "Analyze VOO" });
    fireEvent.click(analyzeBtn);
    expect(onFollowUp).toHaveBeenCalledWith("Run full stock analysis on VOO");

    rerender(
      <FinancePortfolioCard
        section="performance"
        conversationId="thread-1"
        defaultOpen
        onFollowUpPrompt={onFollowUp}
      />,
    );
    expect(await screen.findByText(/Losers & winners/i)).toBeVisible();
    expect(screen.getByText(/1 down · 0 flat · 1 up/i)).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Open portfolio score, stress test & advisor match/i }),
    ).toBeVisible();
  });

  it("keeps in-chat advisor review local to each FinancePortfolioCard without mutating /?advisorReview= or stacking overlays", async () => {
    mocks.resource.mockResolvedValue(SAMPLE_PORTFOLIO_RESOURCE);
    render(
      <div>
        <FinancePortfolioCard section="performance" conversationId="thread-1" defaultOpen />
        <FinancePortfolioCard section="performance" conversationId="thread-1" defaultOpen />
      </div>,
    );

    const openButtons = await screen.findAllByRole("button", {
      name: /Open portfolio score, stress test & advisor match/i,
    });
    expect(openButtons).toHaveLength(2);

    // Expand inline health score & review on BOTH cards in the same thread
    fireEvent.click(openButtons[0]!);
    fireEvent.click(openButtons[1]!);

    const connectButtons = await screen.findAllByRole("button", {
      name: "Connect advisor from review",
    });
    expect(connectButtons).toHaveLength(2);
    expect(mocks.routerReplace).not.toHaveBeenCalled();

    // Open advisor request flow from Card 1 only -> must mount exactly ONE request flow
    fireEvent.click(connectButtons[0]!);
    expect(await screen.findAllByTestId("mock-advisor-request-flow")).toHaveLength(1);

    // Completing request opens AdvisorWorkspace ONLY in Card 1 (no collision on Card 2, no URL mutation)
    fireEvent.click(screen.getByRole("button", { name: "Complete advisor send" }));
    const workspaces = await screen.findAllByTestId("mock-advisor-workspace");
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]).toHaveAttribute("data-review-id", "11111111-2222-3333-4444-555555555555");
    expect(mocks.routerReplace).not.toHaveBeenCalled();
    expect(window.location.search).toBe("");
  });

  it("uses sign-derived tone/labels and ignores non-positive cost_basis in PortfolioWinnersLosersStrip", async () => {
    mocks.resource.mockResolvedValue({
      isCurrent: () => true,
      resource: {
        activeSource: "statement",
        activeStatementSnapshotId: "snap-down",
        statementSnapshots: [],
        activePortfolio: {
          holdings: [
            {
              symbol: "AAA",
              name: "Same Label Co",
              identifier_type: "ticker",
              quantity: 10,
              price: 90,
              market_value: 900,
              cost_basis: 1000,
              unrealized_gain_loss_pct: -10,
              currency: "USD",
            },
            {
              symbol: "BBB",
              name: "Same Label Co",
              identifier_type: "ticker",
              quantity: 10,
              price: 75,
              market_value: 750,
              cost_basis: 0,
              unrealized_gain_loss_pct: -25,
              currency: "USD",
            },
          ],
        },
      },
    });
    render(<FinancePortfolioCard section="performance" conversationId="thread-1" defaultOpen />);
    expect(await screen.findByText(/2 down · 0 flat · 0 up/i)).toBeVisible();
    const smallestLoss = screen.getByText(/Smallest loss · AAA/i);
    const biggestLoss = screen.getByText(/Biggest loss · BBB/i);
    expect(smallestLoss).toBeVisible();
    expect(biggestLoss).toBeVisible();
    // The biggest loss leads (Finance report R23).
    expect(biggestLoss.compareDocumentPosition(smallestLoss) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // BBB had cost_basis: 0 so dollar amount should not fabricate +$750; only percentage should appear
    expect(screen.queryByText(/\+\$750/)).toBeNull();
  });

  it("surfaces Find & recommend advisor inline on FinanceShareProposal(verified_advisor) and guards missing portfolio", async () => {
    mocks.resource.mockResolvedValue({
      isCurrent: () => true,
      resource: {
        activeSource: "statement",
        activeStatementSnapshotId: null,
        statementSnapshots: [],
        activePortfolio: null,
      },
    });
    render(<FinanceShareProposal audience="verified_advisor" />);
    const findBtn = screen.getByRole("button", { name: /Find & recommend advisor/i });
    expect(findBtn).toBeVisible();
    expect(screen.getByRole("button", { name: /Choose a verified advisor/i })).toBeVisible();
    expect(mocks.resource).not.toHaveBeenCalled();

    fireEvent.click(findBtn);
    expect(await screen.findByText("Add a portfolio before matching with an advisor.")).toBeVisible();
    expect(screen.queryByTestId("mock-advisor-request-flow")).toBeNull();
  });

  it("shows 1-tap Portfolio import only on PDF/CSV files and preserves attachment when another import is busy", async () => {
    const pdfFile = new File(["%PDF-1.4"], "fidelity_statement.pdf", { type: "application/pdf" });
    const pngFile = new File(["png"], "screenshot.png", { type: "image/png" });
    const attachments: PendingChatAttachment[] = [
      {
        localId: "att-1",
        fileId: "file-1",
        name: "fidelity_statement.pdf",
        mimeType: "application/pdf",
        byteSize: 2048,
        lane: "workspace",
        source: "files",
        status: "ready",
        progress: 100,
        file: pdfFile,
      },
      {
        localId: "att-2",
        fileId: "file-2",
        name: "screenshot.png",
        mimeType: "image/png",
        byteSize: 1024,
        lane: "media",
        source: "photos",
        status: "ready",
        progress: 100,
        file: pngFile,
      },
    ];
    mocks.importState = { userId: "owner", offerId: "other-offer", phase: "processing" };
    const onRemove = vi.fn();
    const { tryStartAttachedPortfolioImport } = await import("@/lib/finance/import/chat-statement-import");
    const onImport = (localId: string, file: File) => {
      tryStartAttachedPortfolioImport({
        offerId: "composer-portfolio-import",
        userId: "owner",
        file,
        vaultKey: "key",
        vaultOwnerToken: "token",
        onStarted: () => onRemove(localId),
      });
    };
    render(
      <AgentAttachmentDraftTray
        attachments={attachments}
        onRemove={onRemove}
        onImportPortfolioFile={onImport}
      />,
    );
    const importButtons = screen.getAllByTestId("agent-draft-attachment-import-portfolio");
    expect(importButtons).toHaveLength(1);
    fireEvent.click(importButtons[0]!);
    expect(onRemove).not.toHaveBeenCalled();
    expect(screen.getByText("fidelity_statement.pdf")).toBeVisible();
  });

  it("accepts XLSX brokerage statements in upload validation, label display, and 1-tap composer import", async () => {
    const { statementFileError } = await import("@/lib/finance/import/statement-upload");
    const { portfolioImportLabel } = await import("@/components/finance/views/portfolio-display-facts");

    const xlsxFile = new File(["xlsx-bytes"], "brokerage_holdings.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const txtFile = new File(["plain"], "notes.txt", { type: "text/plain" });
    expect(statementFileError(xlsxFile)).toBeNull();
    expect(statementFileError(txtFile)).toMatch(/PDF, CSV, or XLSX/i);
    expect(
      portfolioImportLabel(
        "statement",
        [{ id: "s1", label: "Brokerage", fileName: "brokerage_holdings.xlsx" } as never],
        "s1",
      ),
    ).toBe("XLSX");

    const attachments: PendingChatAttachment[] = [
      {
        localId: "att-xlsx",
        fileId: "file-xlsx",
        name: "brokerage_holdings.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        byteSize: 4096,
        lane: "workspace",
        source: "files",
        status: "ready",
        progress: 100,
        file: xlsxFile,
      },
    ];
    render(
      <AgentAttachmentDraftTray
        attachments={attachments}
        onRemove={vi.fn()}
        onImportPortfolioFile={vi.fn()}
      />,
    );
    expect(screen.getAllByTestId("agent-draft-attachment-import-portfolio")).toHaveLength(1);
  });
});
