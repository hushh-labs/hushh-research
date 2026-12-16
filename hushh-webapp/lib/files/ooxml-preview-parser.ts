// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

import { unzipSync, strFromU8 } from "fflate";

export type DocxBlock =
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "table"; rows: string[][] };

export type XlsxSheetPreview = {
  name: string;
  rows: string[][];
};

export type PptxSlidePreview = {
  index: number;
  title: string;
  lines: string[];
};

export type ZipEntryPreview = {
  path: string;
  byteSize: number;
  isDirectory: boolean;
};

const MAX_XML_NODES = 12_000;
const MAX_TABLE_ROWS = 400;
const MAX_TABLE_COLS = 40;

function parseXml(xml: string): Document | null {
  if (typeof DOMParser === "undefined") return null;
  try {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) return null;
    return doc;
  } catch {
    return null;
  }
}

function localName(node: Element): string {
  const idx = node.nodeName.indexOf(":");
  return idx >= 0 ? node.nodeName.slice(idx + 1) : node.nodeName;
}

function textRunsIn(element: Element): string {
  const parts: string[] = [];
  let visited = 0;
  const walk = (node: Node) => {
    if (++visited > MAX_XML_NODES) return;
    if (node.nodeType === 1) {
      const el = node as Element;
      const name = localName(el);
      if (name === "t") {
        if (el.textContent) parts.push(el.textContent);
        return;
      }
      if (name === "tab") {
        parts.push("\t");
        return;
      }
      if (name === "br" || name === "cr") {
        parts.push("\n");
        return;
      }
      for (let i = 0; i < el.childNodes.length; i += 1) {
        walk(el.childNodes[i]!);
      }
    }
  };
  walk(element);
  return parts.join("").trim();
}

/** Parse .docx bytes into structured React-safe blocks using bundled fflate + DOMParser. */
export function parseDocxPreview(bytes: Uint8Array): DocxBlock[] {
  const files = unzipSync(bytes);
  const docEntry = files["word/document.xml"];
  if (!docEntry) {
    throw new Error("Document body not found in archive.");
  }
  const doc = parseXml(strFromU8(docEntry));
  if (!doc) throw new Error("Unable to parse Word document XML.");

  const body = Array.from(doc.getElementsByTagName("*")).find(
    (el) => localName(el) === "body",
  );
  if (!body) return [];

  const blocks: DocxBlock[] = [];
  let pendingList: string[] = [];
  const flushList = () => {
    if (pendingList.length > 0) {
      blocks.push({ kind: "list", items: pendingList });
      pendingList = [];
    }
  };

  for (let i = 0; i < body.children.length; i += 1) {
    const child = body.children[i]!;
    const tag = localName(child);
    if (tag === "p") {
      const text = textRunsIn(child);
      if (!text) continue;
      const pPr = Array.from(child.children).find((el) => localName(el) === "pPr");
      const pStyle = pPr
        ? Array.from(pPr.children).find((el) => localName(el) === "pStyle")
        : null;
      const numPr = pPr
        ? Array.from(pPr.children).find((el) => localName(el) === "numPr")
        : null;
      const styleVal = (
        pStyle?.getAttribute("w:val") ??
        pStyle?.getAttribute("val") ??
        ""
      ).toLowerCase();

      if (styleVal.includes("heading1") || styleVal === "title") {
        flushList();
        blocks.push({ kind: "heading", level: 1, text });
      } else if (styleVal.includes("heading2") || styleVal === "subtitle") {
        flushList();
        blocks.push({ kind: "heading", level: 2, text });
      } else if (styleVal.includes("heading")) {
        flushList();
        blocks.push({ kind: "heading", level: 3, text });
      } else if (numPr || styleVal.includes("list")) {
        pendingList.push(text);
      } else {
        flushList();
        blocks.push({ kind: "paragraph", text });
      }
    } else if (tag === "tbl") {
      flushList();
      const rows: string[][] = [];
      for (let r = 0; r < child.children.length && rows.length < MAX_TABLE_ROWS; r += 1) {
        const rowEl = child.children[r]!;
        if (localName(rowEl) !== "tr") continue;
        const cells: string[] = [];
        for (let c = 0; c < rowEl.children.length && cells.length < MAX_TABLE_COLS; c += 1) {
          const cellEl = rowEl.children[c]!;
          if (localName(cellEl) !== "tc") continue;
          cells.push(textRunsIn(cellEl));
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) {
        blocks.push({ kind: "table", rows });
      }
    }
  }
  flushList();
  return blocks;
}

function columnRefToIndex(ref: string): number {
  const letters = ref.replace(/[^A-Za-z]/g, "").toUpperCase();
  if (!letters) return -1;
  let index = 0;
  for (let i = 0; i < letters.length; i += 1) {
    index = index * 26 + (letters.charCodeAt(i) - 64);
  }
  return index - 1;
}

/** Parse .xlsx bytes into named multi-sheet row grids using bundled fflate + DOMParser. */
export function parseXlsxPreview(bytes: Uint8Array): XlsxSheetPreview[] {
  const files = unzipSync(bytes);
  const sharedStrings: string[] = [];
  const sstEntry = files["xl/sharedStrings.xml"];
  if (sstEntry) {
    const sstDoc = parseXml(strFromU8(sstEntry));
    if (sstDoc) {
      const sis = Array.from(sstDoc.getElementsByTagName("*")).filter(
        (el) => localName(el) === "si",
      );
      for (const si of sis) {
        sharedStrings.push(textRunsIn(si));
      }
    }
  }

  const sheetNames: string[] = [];
  const wbEntry = files["xl/workbook.xml"];
  if (wbEntry) {
    const wbDoc = parseXml(strFromU8(wbEntry));
    if (wbDoc) {
      const sheets = Array.from(wbDoc.getElementsByTagName("*")).filter(
        (el) => localName(el) === "sheet",
      );
      for (const sheet of sheets) {
        sheetNames.push(sheet.getAttribute("name") || `Sheet ${sheetNames.length + 1}`);
      }
    }
  }

  const worksheetPaths = Object.keys(files)
    .filter((key) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(key))
    .sort((a, b) => {
      const na = Number.parseInt(a.match(/sheet(\d+)\.xml/i)?.[1] ?? "0", 10);
      const nb = Number.parseInt(b.match(/sheet(\d+)\.xml/i)?.[1] ?? "0", 10);
      return na - nb;
    });

  const previews: XlsxSheetPreview[] = [];
  for (let idx = 0; idx < worksheetPaths.length; idx += 1) {
    const path = worksheetPaths[idx]!;
    const doc = parseXml(strFromU8(files[path]!));
    if (!doc) continue;
    const rowEls = Array.from(doc.getElementsByTagName("*")).filter(
      (el) => localName(el) === "row",
    );
    const rows: string[][] = [];
    for (let r = 0; r < rowEls.length && rows.length < MAX_TABLE_ROWS; r += 1) {
      const rowEl = rowEls[r]!;
      const rowValues: string[] = [];
      for (let c = 0; c < rowEl.children.length; c += 1) {
        const cell = rowEl.children[c]!;
        if (localName(cell) !== "c") continue;
        const ref = cell.getAttribute("r") ?? "";
        const colIdx = columnRefToIndex(ref);
        const targetIdx = colIdx >= 0 ? Math.min(colIdx, MAX_TABLE_COLS - 1) : rowValues.length;
        if (targetIdx >= MAX_TABLE_COLS) continue;
        const type = cell.getAttribute("t") ?? "";
        let value = "";
        if (type === "inlineStr") {
          value = textRunsIn(cell);
        } else {
          const vEl = Array.from(cell.children).find((el) => localName(el) === "v");
          const raw = vEl?.textContent ?? "";
          if (type === "s") {
            const sstIdx = Number.parseInt(raw, 10);
            value = Number.isFinite(sstIdx) ? (sharedStrings[sstIdx] ?? raw) : raw;
          } else if (type === "b") {
            value = raw === "1" ? "TRUE" : "FALSE";
          } else {
            value = raw;
          }
        }
        while (rowValues.length < targetIdx) rowValues.push("");
        rowValues[targetIdx] = value;
      }
      if (rowValues.some((v) => v.trim().length > 0)) {
        rows.push(rowValues);
      }
    }
    previews.push({
      name: sheetNames[idx] ?? `Sheet ${idx + 1}`,
      rows,
    });
  }
  return previews;
}

/** Parse .pptx bytes into ordered slide preview cards using bundled fflate + DOMParser. */
export function parsePptxPreview(bytes: Uint8Array): PptxSlidePreview[] {
  const files = unzipSync(bytes);
  const slidePaths = Object.keys(files)
    .filter((key) => /^ppt\/slides\/slide\d+\.xml$/i.test(key))
    .sort((a, b) => {
      const na = Number.parseInt(a.match(/slide(\d+)\.xml/i)?.[1] ?? "0", 10);
      const nb = Number.parseInt(b.match(/slide(\d+)\.xml/i)?.[1] ?? "0", 10);
      return na - nb;
    });

  const slides: PptxSlidePreview[] = [];
  for (let i = 0; i < slidePaths.length; i += 1) {
    const doc = parseXml(strFromU8(files[slidePaths[i]!]!));
    if (!doc) continue;
    const paragraphs = Array.from(doc.getElementsByTagName("*"))
      .filter((el) => localName(el) === "p")
      .map((el) => textRunsIn(el))
      .filter((line) => line.length > 0);
    const [first, ...rest] = paragraphs;
    slides.push({
      index: i + 1,
      title: first ?? `Slide ${i + 1}`,
      lines: rest,
    });
  }
  return slides;
}

/** Parse .zip archive directory entries cleanly without extracting to disk. */
export function parseZipPreview(bytes: Uint8Array): ZipEntryPreview[] {
  const files = unzipSync(bytes);
  return Object.entries(files)
    .map(([path, content]) => ({
      path,
      byteSize: content.byteLength,
      isDirectory: path.endsWith("/"),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
}
