import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  getConnectorAdapter,
  isHiddenContinuationMessage,
  listConnectorAdapters,
} from "@/lib/connections/connector-adapter-registry";
import { AgentMarkdown } from "@/components/agent/agent-markdown";
import { summarizePlaidVaultProjection } from "@/lib/finance/plaid-vault/projection-summary";

describe("Craft elevation: typed connector continuations, brokerage tables, and Plaid metrics", () => {
  it("suppresses hidden connector continuation turns strictly via typed metadata across every connector", () => {
    for (const adapter of listConnectorAdapters()) {
      const spec = adapter.buildContinuation();
      expect(spec.provider).toBe(adapter.provider);
      expect(spec.hidden).toBe(true);
      expect(spec.prompt.length).toBeGreaterThan(20);
      expect(isHiddenContinuationMessage({ role: "user", hiddenContinuation: true })).toBe(true);
      expect(
        isHiddenContinuationMessage({ role: "user", metadata: { hiddenContinuation: true } }),
      ).toBe(true);
    }
    const plaidConnect = getConnectorAdapter("plaid").buildContinuation({
      institutionName: "Charles Schwab",
      action: "connected",
    });
    expect(plaidConnect).toMatchObject({
      provider: "plaid",
      hidden: true,
      prompt: expect.stringContaining("Charles Schwab"),
    });
    // Status/setup connect flows must never scold the user that there was no pending request
    // or ask the model to re-emit a duplicate status card.
    for (const provider of ["calendar", "gmail", "drive", "contacts", "custom"] as const) {
      const prompt = getConnectorAdapter(provider).buildContinuation().prompt.toLowerCase();
      expect(prompt).toContain("without saying there is no pending request");
    }
    expect(getConnectorAdapter("calendar").buildContinuation().prompt.toLowerCase()).toContain(
      "without emitting another connection status card",
    );
    // Negative control: plain user text without typed hiddenContinuation metadata is never hidden,
    // even if a user types words resembling a continuation prompt.
    expect(isHiddenContinuationMessage({ role: "user" })).toBe(false);
    expect(isHiddenContinuationMessage({ role: "assistant", hiddenContinuation: true })).toBe(false);
  });

  it("formats brokerage holdings tables with right-aligned tabular numeric columns", () => {
    const markdown = [
      "Shared Investment Portfolio (**$76,339** across 2 positions):",
      "",
      "| Holding | Shares | Value | Weight |",
      "| --- | --- | --- | --- |",
      "| AAPL | 200 | $46,200 | 60.5% |",
      "| VTI | 110 | $30,139 | 39.5% |",
    ].join("\n");

    const { container } = render(<AgentMarkdown text={markdown} />);
    expect(screen.getByRole("region", { name: "Table" })).toBeInTheDocument();
    const cells = Array.from(container.querySelectorAll("tbody td"));
    expect(cells[0]?.textContent).toBe("AAPL");
    expect(cells[0]?.className).not.toContain("text-right");
    expect(cells[1]?.textContent).toBe("200");
    expect(cells[1]?.className).toContain("text-right");
    expect(cells[2]?.textContent).toBe("$46,200");
    expect(cells[2]?.className).toContain("text-right");
    expect(cells[3]?.textContent).toBe("60.5%");
    expect(cells[3]?.className).toContain("text-right");
  });

  it("projects structured Plaid metrics and Investment Portfolio shareable scope metadata", () => {
    const summary = summarizePlaidVaultProjection({
      derived_v1: {
        schema: "plaid-derived-v1",
        net_worth: { value: 185000 },
        liquid_cash: { value: 42000 },
        investable_assets: { value: 143000 },
      },
      portfolio: {
        total_value: 143000,
        holdings: [{ symbol: "AAPL", market_value: 143000 }],
      },
      accounts: {
        schema: "plaid-accounts-v1",
        total_depository_balance: 42000,
      },
    });

    expect(summary.metrics).toEqual([
      { key: "net_worth", label: "Net worth", formatted: "$185,000" },
      { key: "liquid_cash", label: "Liquid cash", formatted: "$42,000" },
      { key: "investable", label: "Investable", formatted: "$143,000" },
    ]);
    expect(summary.scopes).toEqual([
      {
        key: "accounts",
        label: "Bank Accounts",
        valueLabel: "$42,000",
        machineScope: "attr.financial.accounts.*",
      },
      {
        key: "portfolio",
        label: "Investment Portfolio",
        valueLabel: "$143,000",
        machineScope: "attr.financial.portfolio.*",
      },
    ]);
  });
});
