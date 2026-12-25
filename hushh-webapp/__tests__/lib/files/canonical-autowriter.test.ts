// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { describe, expect, it } from "vitest";
import {
  extractLeadingTldr,
  filterNonDuplicateWikiClaims,
  hasExplicitMemoryAsk,
  prepareCanonicalWikiFacts,
} from "@/lib/files/wiki/canonical-autowriter";
import {
  classifyMediaPreviewKind,
  parseDelimitedRows,
} from "@/components/files/files-media-preview-sheet";

describe("canonical Wiki Autowriter & native media preview helpers", () => {
  it("gates low-confidence facts unless explicitly requested by the owner and deduplicates against markdown body", () => {
    const result = prepareCanonicalWikiFacts(
      [
        {
          domain: "chat_memory",
          statement: "Prefers window seats on long-haul flights",
          sourceLabel: "Chat",
          confidence: 0.91,
        },
        {
          domain: "chat_memory",
          statement: "Maybe likes dark chocolate",
          sourceLabel: "Chat",
          confidence: 0.45,
        },
        {
          domain: "identity",
          statement: "Call me Kushal",
          sourceLabel: "Chat",
          confidence: 0.3,
          explicitOwnerAsk: true,
        },
        {
          domain: "location",
          statement: "Home base is Seattle, WA",
          sourceLabel: "Location",
          confidence: 0.95,
        },
      ],
      "# Notes\n- Home base is Seattle, WA\n",
    );

    expect(result.accepted.map((f) => f.statement)).toEqual([
      "Prefers window seats on long-haul flights",
      "Call me Kushal",
    ]);
    expect(result.droppedLowConfidence).toBe(1);
    expect(result.deduplicated).toBe(1);
  });

  it("removes wiki claims that repeat lines already shown inside the Markdown body", () => {
    const claims = [
      { claimId: "1", statement: "Prefers quiet cabin window seats" },
      { claimId: "2", statement: "Flies out of SEA airport frequently" },
      { claimId: "3", statement: "Flies out of SEA airport frequently" },
    ];
    const body = "- Prefers quiet cabin window seats\n- Drinks oat flat whites";
    const distinct = filterNonDuplicateWikiClaims(claims, body);
    expect(distinct.map((c) => c.claimId)).toEqual(["2"]);
  });

  it("detects explicit owner memory asks and extracts leading TLDR blocks", () => {
    expect(hasExplicitMemoryAsk("Please remember that I am vegetarian.")).toBe(true);
    expect(hasExplicitMemoryAsk("Save this to my wiki: board meets Thursdays.")).toBe(true);
    expect(hasExplicitMemoryAsk("What is the weather tomorrow?")).toBe(false);
    // An ordinary preference, not a request to save: "ask before saving" must hold it.
    expect(hasExplicitMemoryAsk("I always prefer aisle seats.")).toBe(false);

    expect(extractLeadingTldr("Concise summary", "Body text")).toBe("Concise summary");
    expect(extractLeadingTldr("", "**TL;DR:** Key takeaway line.\n\nDetails")).toBe(
      "Key takeaway line.",
    );
  });

  it("classifies previewable media safely (excluding raw SVG scripts) and parses RFC 4180 CSV", () => {
    expect(classifyMediaPreviewKind("statement.pdf")).toBe("pdf");
    expect(classifyMediaPreviewKind("receipt.JPEG")).toBe("image");
    expect(classifyMediaPreviewKind("vector.svg", "image/svg+xml")).toBeNull();
    expect(classifyMediaPreviewKind("demo.mp4")).toBe("video");
    expect(classifyMediaPreviewKind("memo.m4a")).toBe("audio");
    expect(classifyMediaPreviewKind("ledger.csv")).toBe("csv");

    expect(
      parseDelimitedRows('Name,Amount,Note\n"Acme, Inc.",120.50,"Paid ""Q4"""\nBeta,45,OK'),
    ).toEqual([
      ["Name", "Amount", "Note"],
      ["Acme, Inc.", "120.50", 'Paid "Q4"'],
      ["Beta", "45", "OK"],
    ]);
  });
});
