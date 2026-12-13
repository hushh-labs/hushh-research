// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import {
  parseDocxPreview,
  parsePptxPreview,
  parseXlsxPreview,
  parseZipPreview,
} from "@/lib/files/ooxml-preview-parser";
import { isPreviewableTextFilename } from "@/lib/files/files-cache";
import { classifyMediaPreviewKind } from "@/components/files/files-media-preview-sheet";

describe("Unified open-source OOXML & file preview classification", () => {
  it("routes CSV/TSV into spreadsheet table preview rather than plain text editor", () => {
    expect(isPreviewableTextFilename("holdings.csv")).toBe(false);
    expect(isPreviewableTextFilename("notes.md")).toBe(true);
    expect(classifyMediaPreviewKind("holdings.csv")).toBe("csv");
    expect(classifyMediaPreviewKind("holdings.tsv")).toBe("csv");
    expect(classifyMediaPreviewKind("brief.docx")).toBe("docx");
    expect(classifyMediaPreviewKind("budget.xlsx")).toBe("xlsx");
    expect(classifyMediaPreviewKind("deck.pptx")).toBe("pptx");
    expect(classifyMediaPreviewKind("archive.zip")).toBe("zip");
    // Raw SVG scripts stay excluded from inline image preview for XSS safety.
    expect(classifyMediaPreviewKind("logo.svg", "image/svg+xml")).toBeNull();
    expect(
      classifyMediaPreviewKind("notes.md", "text/markdown", {
        includeTextAndBinary: true,
      }),
    ).toBe("markdown");
    expect(
      classifyMediaPreviewKind("query.sql", "text/x-sql", {
        includeTextAndBinary: true,
      }),
    ).toBe("code");
    expect(
      classifyMediaPreviewKind("raw.bin", "application/octet-stream", {
        includeTextAndBinary: true,
      }),
    ).toBe("binary");
  });

  it("parses DOCX headings, paragraphs, bullet lists, and tables", () => {
    const docx = zipSync({
      "word/document.xml": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
        <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:body>
            <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly Brief</w:t></w:r></w:p>
            <w:p><w:r><w:t>Executive summary paragraph.</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr/></w:pPr><w:r><w:t>Item one</w:t></w:r></w:p>
            <w:p><w:pPr><w:numPr/></w:pPr><w:r><w:t>Item two</w:t></w:r></w:p>
            <w:tbl>
              <w:tr><w:tc><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc></w:tr>
              <w:tr><w:tc><w:p><w:r><w:t>NPS</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>78</w:t></w:r></w:p></w:tc></w:tr>
            </w:tbl>
          </w:body>
        </w:document>`,
      ),
    });

    expect(parseDocxPreview(docx)).toEqual([
      { kind: "heading", level: 1, text: "Quarterly Brief" },
      { kind: "paragraph", text: "Executive summary paragraph." },
      { kind: "list", items: ["Item one", "Item two"] },
      {
        kind: "table",
        rows: [
          ["Metric", "Value"],
          ["NPS", "78"],
        ],
      },
    ]);
  });

  it("parses multi-sheet XLSX workbooks with shared strings and numeric cells", () => {
    const xlsx = zipSync({
      "xl/workbook.xml": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
        <workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheets>
            <sheet name="Summary" sheetId="1"/>
            <sheet name="Details" sheetId="2"/>
          </sheets>
        </workbook>`,
      ),
      "xl/sharedStrings.xml": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
        <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <si><t>Ticker</t></si>
          <si><t>AAPL</t></si>
          <si><t>Note</t></si>
        </sst>`,
      ),
      "xl/worksheets/sheet1.xml": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Shares</t></is></c></row>
            <row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>42</v></c></row>
          </sheetData>
        </worksheet>`,
      ),
      "xl/worksheets/sheet2.xml": strToU8(
        `<?xml version="1.0" encoding="UTF-8"?>
        <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <sheetData>
            <row r="1"><c r="A1" t="s"><v>2</v></c></row>
          </sheetData>
        </worksheet>`,
      ),
    });

    expect(parseXlsxPreview(xlsx)).toEqual([
      {
        name: "Summary",
        rows: [
          ["Ticker", "Shares"],
          ["AAPL", "42"],
        ],
      },
      {
        name: "Details",
        rows: [["Note"]],
      },
    ]);
  });

  it("parses PPTX slides in numeric order and ZIP archive listings", () => {
    const pptx = zipSync({
      "ppt/slides/slide2.xml": strToU8(
        `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <a:p><a:r><a:t>Architecture</a:t></a:r></a:p>
          <a:p><a:r><a:t>Zero cloud leak</a:t></a:r></a:p>
        </p:sld>`,
      ),
      "ppt/slides/slide1.xml": strToU8(
        `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <a:p><a:r><a:t>hussh One</a:t></a:r></a:p>
          <a:p><a:r><a:t>Personal agent</a:t></a:r></a:p>
        </p:sld>`,
      ),
    });

    expect(parsePptxPreview(pptx)).toEqual([
      { index: 1, title: "hussh One", lines: ["Personal agent"] },
      { index: 2, title: "Architecture", lines: ["Zero cloud leak"] },
    ]);

    const entries = parseZipPreview(pptx);
    expect(entries.map((entry) => entry.path)).toEqual([
      "ppt/slides/slide1.xml",
      "ppt/slides/slide2.xml",
    ]);
    expect(entries.every((entry) => entry.byteSize > 0 && !entry.isDirectory)).toBe(true);
  });
});
