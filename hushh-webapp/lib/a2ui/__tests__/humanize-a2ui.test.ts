import { describe, expect, it } from "vitest";

import {
  coerceA2uiDateObjectToString,
  compactRedundantA2uiProse,
  formatA2uiIsoDateTime,
  formatMarketQuoteCurrencyValue,
  humanizeA2uiCellValue,
  humanizeA2uiCopy,
  humanizeA2uiKeyLabel,
  humanizeA2uiStatusLabel,
} from "../humanize-a2ui";
import {
  a2uiTableRows,
  applyA2uiMessage,
  type A2uiSurfaces,
  ONE_A2UI_CATALOG,
  readA2uiBinding,
  readA2uiString,
} from "../surface-store";

function reduceA2ui(messages: unknown[]): A2uiSurfaces {
  return messages.reduce<A2uiSurfaces>(
    (acc, msg) => applyA2uiMessage(acc, msg),
    new Map(),
  );
}

describe("humanizeA2uiCopy and everyday persona vocabulary", () => {
  it("eliminates sandbox, private pod, and MCP runtime jargon across legacy or remote-pod payloads", () => {
    expect(
      humanizeA2uiCopy(
        "One uses only the permissions you grant. Your credentials remain isolated to your private pod.",
      ),
    ).toBe("One uses only what you allow, and your sign-in stays private to you.");

    expect(humanizeA2uiCopy("Gmail is connected in this Sandbox.")).toBe(
      "Gmail is connected and ready.",
    );
    expect(humanizeA2uiCopy("Google Calendar is connected in this Confidential Sandbox.")).toBe(
      "Google Calendar is connected and ready.",
    );
    expect(humanizeA2uiCopy("Working inside isolated Confidential Sandbox")).toBe(
      "Browsing privately for you",
    );
    expect(humanizeA2uiCopy("Google Calendar is connected in this Private Sandbox.")).toBe(
      "Google Calendar is connected and ready.",
    );
    expect(humanizeA2uiCopy("Working inside isolated Private Sandbox")).toBe(
      "Browsing privately for you",
    );
    expect(humanizeA2uiCopy("Opened in Private Sandbox Browser")).toBe("Opened in Private Browser");
    expect(humanizeA2uiCopy("Custom MCP Connectors")).toBe("Custom connections");
    expect(humanizeA2uiCopy("Add MCP server")).toBe("Add connection");
    expect(humanizeA2uiCopy("Recurring pod schedule")).toBe("Recurring schedule");
    expect(humanizeA2uiCopy("Source: Yahoo Chart (Batch)")).toBe("Source: Market Data");
    expect(humanizeA2uiCopy("Yahoo Chart")).toBe("Market Data");
    expect(humanizeA2uiCopy("yfinance")).toBe("Market Data");
    expect(formatMarketQuoteCurrencyValue("RELIANCE.NS", "$1,246.00")).toBe("₹1,246.00");
    expect(formatMarketQuoteCurrencyValue("RELIANCE.BO", "$1,245.75")).toBe("₹1,245.75");
    expect(formatMarketQuoteCurrencyValue("TCS.NS", "$2,540.00")).toBe("₹2,540.00");
    expect(formatMarketQuoteCurrencyValue("NVDA", "$137.25")).toBe("$137.25");
    expect(humanizeA2uiKeyLabel("Scope")).toBe("Access");
  });

  it("rescues serialized Python/JSON dateTime dicts, truncated dict slices, and raw ISO timestamps", () => {
    const dictFormatted = humanizeA2uiCellValue(
      "{'dateTime': '2026-12-18T10:30:00-08:00', 'timeZone': 'America/Los_Angeles'}",
    );
    expect(dictFormatted).not.toContain("dateTime");
    expect(dictFormatted).toContain("·");

    const allDayFormatted = humanizeA2uiCellValue("{'date': '2026-12-20'}");
    expect(allDayFormatted).not.toContain("{'date'");
    expect(allDayFormatted).toContain("All day");

    expect(humanizeA2uiCellValue("{'dateTime")).toBe("Scheduled");

    const isoFormatted = formatA2uiIsoDateTime("2026-12-19T14:00:00Z");
    expect(isoFormatted).toBeTruthy();
    expect(isoFormatted).not.toContain("2026-12-19T14:00:00Z");
  });

  it("coerces raw { dateTime } and { date } objects in surface-store bindings and table cells", () => {
    expect(coerceA2uiDateObjectToString({ dateTime: "2026-12-19T09:15:00-08:00" })).toContain("·");
    expect(coerceA2uiDateObjectToString({ date: "2026-12-25" })).toContain("All day");

    const surfaces = reduceA2ui([
      {
        version: "1.0",
        createSurface: {
          catalogId: ONE_A2UI_CATALOG,
          surfaceId: "cal-test",
          components: [
            {
              id: "root",
              component: "SurfaceCard",
              title: "Schedule overview",
              children: ["tbl"],
            },
            {
              id: "tbl",
              component: "DataTable",
              label: "Events",
              columns: ["Event", "When", "Status"],
              rows: { "@path": "/rows" },
            },
          ],
        },
      },
      {
        version: "1.0",
        updateDataModel: {
          surfaceId: "cal-test",
          path: "/",
          value: {
            surfaceKind: "calendar_schedule",
            startLabel: { dateTime: "2026-12-19T09:00:00-08:00" } as unknown as string,
            rows: [
              [
                "Founder Sync",
                { dateTime: "2026-12-19T09:00:00-08:00" } as unknown as string,
                "confirmed",
              ],
            ],
          },
        },
      },
    ]);

    const surface = surfaces.get("cal-test")!;
    expect(readA2uiString(surface, { "@path": "/startLabel" })).not.toContain("dateTime");

    const tableRows = a2uiTableRows(readA2uiBinding(surface, { "@path": "/rows" }), 3);
    expect(tableRows).toHaveLength(1);
    expect(String(tableRows![0]![1])).not.toContain("[object Object]");
    expect(String(tableRows![0]![1])).toContain("·");
    expect(humanizeA2uiStatusLabel(String(tableRows![0]![2]))).toBe("Confirmed");
  });
});

describe("compactRedundantA2uiProse", () => {
  it("strips duplicate itemized bullet dumps and tables when a calendar_schedule A2UI card is present while keeping lead takeaway and Action items", () => {
    const surfaces = reduceA2ui([
      {
        version: "1.0",
        createSurface: {
          catalogId: ONE_A2UI_CATALOG,
          surfaceId: "cal-sched",
          components: [
            {
              id: "root",
              component: "SurfaceCard",
              title: "Schedule overview",
              children: ["tbl"],
            },
            {
              id: "tbl",
              component: "DataTable",
              label: "Events",
              columns: ["Event", "When", "Details"],
              rows: [
                ["Design Review", "Fri, Dec 18 · 10:00 AM", "Confirmed"],
                ["Investor Update", "Fri, Dec 18 · 1:00 PM", "Confirmed"],
                ["Architecture Sync", "Fri, Dec 18 · 3:30 PM", "Google Meet"],
              ],
            },
          ],
        },
      },
      {
        version: "1.0",
        updateDataModel: {
          surfaceId: "cal-sched",
          path: "/",
          value: { surfaceKind: "calendar_schedule" },
        },
      },
    ]);

    const verboseReply = [
      "You have 3 meetings on Friday, with a tight transition after Design Review:",
      "",
      "- **Design Review** — 10:00 AM to 11:00 AM (Confirmed)",
      "- **Investor Update** — 1:00 PM to 2:00 PM (Confirmed)",
      "- **Architecture Sync** — 3:30 PM to 4:00 PM (Google Meet)",
      "",
      "**Action items**",
      "- Confirm whether Investor Update needs the Q4 deck attached.",
    ].join("\n");

    const compacted = compactRedundantA2uiProse(verboseReply, surfaces);
    expect(compacted).toContain(
      "You have 3 meetings on Friday, with a tight transition after Design Review.",
    );
    expect(compacted).not.toContain("Architecture Sync");
    expect(compacted).toContain("**Action items**");
    expect(compacted).toContain("Confirm whether Investor Update needs the Q4 deck attached.");
  });

  it("keeps already-concise 1-2 sentence lead synthesis untouched", () => {
    const surfaces = reduceA2ui([
      {
        version: "1.0",
        createSurface: {
          catalogId: ONE_A2UI_CATALOG,
          surfaceId: "conn-gmail",
          components: [
            { id: "root", component: "SurfaceCard", title: "Gmail", children: ["body"] },
            { id: "body", component: "TextBlock", text: "Connected" },
          ],
        },
      },
      {
        version: "1.0",
        updateDataModel: {
          surfaceId: "conn-gmail",
          path: "/",
          value: { surfaceKind: "connector_status", provider: "gmail", status: "connected" },
        },
      },
    ]);

    const concise =
      "Yes, you can link another Gmail account right from the card below whenever you are ready.";
    expect(compactRedundantA2uiProse(concise, surfaces)).toBe(concise);
  });

  it("NEVER truncates Finance verdict, stock comparison table, or advisor prose when SavedPortfolio or Finance DataTable cards attach", () => {
    const financeSurfaces = reduceA2ui([
      {
        version: "1.0",
        createSurface: {
          catalogId: ONE_A2UI_CATALOG,
          surfaceId: "market_quotes_nvda_amd",
          components: [
            { id: "root", component: "SurfaceCard", title: "Live market quotes", children: ["tbl"] },
            {
              id: "tbl",
              component: "DataTable",
              label: "Quotes",
              columns: ["Ticker", "Price", "Change"],
              rows: [
                ["NVDA", "$123.89", "+3.92%"],
                ["AMD", "$457.18", "+9.95%"],
              ],
            },
          ],
        },
      },
      {
        version: "1.0",
        updateDataModel: {
          surfaceId: "market_quotes_nvda_amd",
          path: "/",
          value: { surfaceKind: "market_quotes" },
        },
      },
    ]);

    const comparisonProse = [
      "Side-by-side winner: **NVDA** offers stronger upside and lower forward multiple than AMD.",
      "",
      "### NVDA vs. AMD Comparison",
      "| Metric | NVDA | AMD |",
      "| --- | --- | --- |",
      "| Spot | $123.89 | $457.18 |",
      "| Target Upside | +87.3% | +40.7% |",
      "",
      "- Pullback entry for NVDA: $117.70",
      "- Pullback entry for AMD: $434.32",
      "- Verify advisors on [SEC IAPD](https://adviserinfo.sec.gov) or [FINRA BrokerCheck](https://brokercheck.finra.org).",
    ].join("\n");

    const preserved = compactRedundantA2uiProse(comparisonProse, financeSurfaces);
    expect(preserved).toContain("### NVDA vs. AMD Comparison");
    expect(preserved).toContain("| Target Upside | +87.3% | +40.7% |");
    expect(preserved).toContain("Pullback entry for NVDA: $117.70");
    expect(preserved).toContain("https://adviserinfo.sec.gov");
  });
});
