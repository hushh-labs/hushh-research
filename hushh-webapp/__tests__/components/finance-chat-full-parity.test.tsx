import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AgentAttachmentDraftTray } from "@/components/agent/agent-attachment-composer";
import { FinancePortfolioCard } from "@/components/agent/finance-portfolio-card";
import { FinancePortfolioUploadCard } from "@/components/agent/finance-portfolio-upload-card";
import { FinanceShareProposal } from "@/components/agent/finance-share-proposal";
import type { PendingChatAttachment } from "@/lib/agent/chat-attachments";

const mocks = vi.hoisted(() => ({
  resource: vi.fn(),
  connectPlaid: vi.fn(),
  startImport: vi.fn(),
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

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner" }) }));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ isVaultUnlocked: true, vaultKey: "key", vaultOwnerToken: "token" }),
}));
vi.mock("@/lib/kai/kai-financial-resource", () => ({
  KaiFinancialResourceService: { readForAnswer: mocks.resource },
}));
vi.mock("@/lib/kai/plaid-vault/vault-sync", () => ({
  connectVaultPlaid: mocks.connectPlaid,
}));
vi.mock("@/lib/kai/plaid-vault/wiki-posture-sync", () => ({
  syncPlaidPostureToPersonalWikiBestEffort: vi.fn(async () => undefined),
}));
vi.mock("@/lib/kai/import/chat-statement-import", () => ({
  subscribeChatStatementImport: () => () => {},
  readChatStatementImport: () => mocks.importState,
  readChatStatementImportMeta: () => mocks.importMeta,
  startChatStatementImport: mocks.startImport,
  cancelChatStatementImport: vi.fn(),
  markChatStatementSaved: vi.fn(),
  discardChatStatementReview: vi.fn(),
}));
vi.mock("@/lib/finance-sharing/use-finance-share-context", () => ({
  useFinanceShareContext: () => ({
    capture: mocks.shareCapture,
    ready: true,
    session: "s-1",
  }),
}));
vi.mock("@/components/kai/sharing/finance-sharing-history-action", () => ({
  FinanceSharingHistoryAction: ({ label }: { label: string }) => <button type="button">{label}</button>,
}));
vi.mock("@/components/kai/charts/portfolio-allocation-bar", () => ({ PortfolioAllocationBar: () => null }));
vi.mock("@/components/kai/charts/portfolio-history-chart", () => ({ PortfolioHistoryChart: () => null }));
vi.mock("@/components/kai/performance/performance-strip", () => ({ PerformanceStrip: () => <div>PerformanceStrip</div> }));

describe("Full in-chat Finance parity", () => {
  it("renders dual-path PDF/CSV + Plaid onboarding and post-import follow-up chips in FinancePortfolioUploadCard", () => {
    mocks.importState = null;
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

  it("opens FinancePortfolioCard immediately when defaultOpen is true and wires 1-tap Analyze + Winners & Losers", async () => {
    mocks.resource.mockResolvedValue({
      isCurrent: () => true,
      resource: {
        activeSource: "statement",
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
    });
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
    expect(await screen.findByText(/Winners & losers/i)).toBeVisible();
    expect(screen.getByText(/1 up · 0 flat · 1 down/i)).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Open portfolio score, stress test & advisor match/i }),
    ).toBeVisible();
  });

  it("surfaces Find & recommend advisor inline on FinanceShareProposal(verified_advisor)", () => {
    mocks.resource.mockClear();
    render(<FinanceShareProposal audience="verified_advisor" />);
    expect(screen.getByRole("button", { name: /Find & recommend advisor/i })).toBeVisible();
    expect(screen.getByRole("button", { name: /Choose a verified advisor/i })).toBeVisible();
    expect(mocks.resource).not.toHaveBeenCalled();
  });

  it("shows 1-tap Portfolio import action only on PDF/CSV files in AgentAttachmentDraftTray", () => {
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
    const onImport = vi.fn();
    render(
      <AgentAttachmentDraftTray
        attachments={attachments}
        onRemove={vi.fn()}
        onImportPortfolioFile={onImport}
      />,
    );
    const importButtons = screen.getAllByTestId("agent-draft-attachment-import-portfolio");
    expect(importButtons).toHaveLength(1);
    fireEvent.click(importButtons[0]!);
    expect(onImport).toHaveBeenCalledWith("att-1", pdfFile);
  });
});
