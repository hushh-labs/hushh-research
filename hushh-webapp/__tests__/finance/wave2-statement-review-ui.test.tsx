// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { FinancePortfolioUploadCard } from "@/components/agent/finance-portfolio-upload-card";
import {
  readChatStatementImport,
  requestOpenChatStatementReview,
  startChatStatementImport,
} from "@/lib/finance/import/chat-statement-import";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const uiMocks = vi.hoisted(() => ({
  importPortfolioStream: vi.fn(),
  invalidateDomain: vi.fn(),
  getStaleFirst: vi.fn().mockResolvedValue(null),
  saveCalls: 0,
}));

vi.mock("next/dynamic", () => ({
  default: () => {
    const MockPortfolioReviewView = (props: {
      portfolioData: { holdings?: Array<{ symbol: string }> };
      onSaveComplete?: (saved: { holdings?: Array<{ symbol: string }> }) => void;
      onReimport?: () => void;
    }) => (
      <div data-testid="mock-portfolio-review-view">
        <span>Holdings count: {props.portfolioData.holdings?.length ?? 0}</span>
        <button
          type="button"
          onClick={() => {
            uiMocks.saveCalls += 1;
            props.onSaveComplete?.(props.portfolioData);
          }}
        >
          Confirm save to vault
        </button>
        <button type="button" onClick={() => props.onReimport?.()}>
          Decline statement
        </button>
      </div>
    );
    return MockPortfolioReviewView;
  },
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children: React.ReactNode;
  }) =>
    open ? (
      <div data-testid="review-dialog" role="dialog">
        <button type="button" onClick={() => onOpenChange?.(false)}>
          Close dialog
        </button>
        {children}
      </div>
    ) : null,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ userId: "owner-ui-review" }),
}));

vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({
    isVaultUnlocked: true,
    vaultKey: "test-vault-key",
    vaultOwnerToken: "HCT:test-owner-token",
  }),
}));

vi.mock("@/lib/services/api-service", () => ({
  ApiService: {
    importPortfolioStream: uiMocks.importPortfolioStream,
  },
}));

vi.mock("@/lib/services/vault-service", () => ({
  VaultService: {},
}));

vi.mock("@/lib/pkm/pkm-domain-resource", () => ({
  PkmDomainResourceService: {
    invalidateDomain: uiMocks.invalidateDomain,
    getStaleFirst: uiMocks.getStaleFirst,
    peek: () => null,
  },
}));

vi.mock("@/lib/finance/plaid-vault/vault-sync", () => ({
  connectVaultPlaid: vi.fn(),
}));

vi.mock("@/lib/finance/plaid-vault/wiki-posture-sync", () => ({
  syncPlaidPostureToPersonalWikiBestEffort: vi.fn().mockResolvedValue(undefined),
}));

function makeCompletionResponse() {
  const envelope = {
    schema_version: "1.0",
    stream_id: "ui-import-run",
    stream_kind: "portfolio_import",
    seq: 1,
    event: "complete",
    terminal: true,
    payload: {
      portfolio_data_v2: {
        holdings: [
          { symbol: "AAPL", name: "Apple Inc.", quantity: 25, price: 210, market_value: 5250 },
          { symbol: "VOO", name: "Vanguard S&P 500 ETF", quantity: 10, price: 500, market_value: 5000 },
        ],
      },
    },
  };
  return new Response(`event: complete\ndata: ${JSON.stringify(envelope)}\n\n`);
}

describe("FinancePortfolioUploadCard review dialog open/close/re-open/save/decline flow", () => {
  const USER_ID = "owner-ui-review";
  const OFFER_ID = "offer-ui-review";

  beforeEach(() => {
    uiMocks.saveCalls = 0;
    uiMocks.importPortfolioStream.mockReset();
    uiMocks.invalidateDomain.mockReset();
    uiMocks.getStaleFirst.mockClear();
  });

  afterEach(() => {
    cleanup();
    advanceVaultSessionEpoch();
    vi.clearAllMocks();
  });

  it("opens review dialog, stays closed on re-render after user dismisses, re-opens on fresh requestOpenChatStatementReview, and saves cleanly", async () => {
    uiMocks.importPortfolioStream.mockResolvedValue(makeCompletionResponse());

    await startChatStatementImport({
      userId: USER_ID,
      offerId: OFFER_ID,
      file: new File(["Symbol,Quantity\nAAPL,25\nVOO,10\n"], "schwab_ui.csv", { type: "text/csv" }),
      vaultKey: "test-vault-key",
      vaultOwnerToken: "HCT:test-owner-token",
    });

    const onFollowUp = vi.fn();
    const { rerender } = render(
      <FinancePortfolioUploadCard offerId={OFFER_ID} allowUpload onFollowUpPrompt={onFollowUp} />,
    );

    // 1. Opens review dialog automatically on review arrival.
    await waitFor(() => {
      expect(screen.getByTestId("review-dialog")).toBeTruthy();
    });
    expect(screen.getByText("Holdings count: 2")).toBeTruthy();

    // 2. Requesting review open via Pod directive opens it once; closing and re-rendering keeps it closed!
    act(() => {
      expect(requestOpenChatStatementReview(USER_ID)).toBe(true);
    });
    fireEvent.click(screen.getByRole("button", { name: "Close dialog" }));
    await waitFor(() => {
      expect(screen.queryByTestId("review-dialog")).toBeNull();
    });

    rerender(
      <FinancePortfolioUploadCard offerId={OFFER_ID} allowUpload onFollowUpPrompt={onFollowUp} />,
    );
    expect(screen.queryByTestId("review-dialog")).toBeNull();

    // 3. A fresh requestOpenChatStatementReview reliably re-opens the dialog.
    act(() => {
      expect(requestOpenChatStatementReview(USER_ID)).toBe(true);
    });
    await waitFor(() => {
      expect(screen.getByTestId("review-dialog")).toBeTruthy();
    });

    // 4. Confirming save marks statement saved, invalidates financial domain cache, and closes dialog.
    fireEvent.click(screen.getByRole("button", { name: "Confirm save to vault" }));
    await waitFor(() => {
      expect(screen.getByText(/Portfolio saved to your vault \(2 holdings\)/i)).toBeTruthy();
    });
    expect(uiMocks.saveCalls).toBe(1);
    expect(uiMocks.invalidateDomain).toHaveBeenCalledWith(USER_ID, "financial");
    expect(readChatStatementImport()?.phase).toBe("saved");
  });

  it("discards review with zero vault writes when user declines inside the review dialog", async () => {
    uiMocks.importPortfolioStream.mockResolvedValue(makeCompletionResponse());

    await startChatStatementImport({
      userId: USER_ID,
      offerId: OFFER_ID,
      file: new File(["Symbol,Quantity\nAAPL,25\n"], "decline_ui.csv", { type: "text/csv" }),
      vaultKey: "test-vault-key",
      vaultOwnerToken: "HCT:test-owner-token",
    });

    render(<FinancePortfolioUploadCard offerId={OFFER_ID} allowUpload />);
    await waitFor(() => {
      expect(screen.getByTestId("review-dialog")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Decline statement" }));
    await waitFor(() => {
      expect(screen.queryByTestId("review-dialog")).toBeNull();
    });
    expect(uiMocks.saveCalls).toBe(0);
    expect(readChatStatementImport()).toBeNull();
  });
});
