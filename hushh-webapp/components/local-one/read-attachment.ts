// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { classifyClientAttachmentLane, normalizeClientMimeType } from "@/lib/agent/chat-attachments";
import type { LocalAttachment } from "@/lib/desktop/agent";
import { parseDocxPreview, parsePptxPreview, parseXlsxPreview } from "@/lib/files/ooxml-preview-parser";

/** What the file picker offers. Pictures and sound need a model that can see and hear. */
export const READABLE_FILES =
  ".txt,.md,.csv,.tsv,.json,.xml,.html,.yaml,.yml,.log,.pdf,.docx,.xlsx,.pptx,text/*";
const FILE_MAX_BYTES = 50 * 1024 * 1024;
const OFFICE = "application/vnd.openxmlformats-officedocument.";

/** The words of a file, up to `room` characters. Throws a sentence for the person when it can't. */
export async function readAttachment(file: File, room: number): Promise<LocalAttachment> {
  if (file.size > FILE_MAX_BYTES) throw new Error(`${file.name} is larger than 50 MB.`);
  if (room <= 0) throw new Error("There is no room for more files in this message.");
  const words = (await textOf(file, room).catch(() => {
    throw new Error(`${file.name} couldn't be read. It may be damaged or have a password.`);
  }))?.trim();
  if (words === undefined) throw new Error(`One can't read ${file.name} on this computer yet.`);
  if (!words)
    throw new Error(
      /\.pdf$/i.test(file.name) ? `${file.name} has no text to read. It may be a scan.` : `${file.name} is empty.`,
    );
  return { name: file.name, text: words.slice(0, room), cut: words.length > room };
}

async function textOf(file: File, room: number): Promise<string | undefined> {
  const type = normalizeClientMimeType(file.type, file.name);
  const bytes = async () => new Uint8Array(await file.arrayBuffer());
  if (type === "application/pdf") return pdfText(await bytes(), room);
  if (type === `${OFFICE}wordprocessingml.document`)
    return parseDocxPreview(await bytes())
      .map((block) => {
        if (block.kind === "list") return block.items.map((item) => `- ${item}`).join("\n");
        return block.kind === "table" ? rows(block.rows) : block.text;
      })
      .join("\n\n");
  if (type === `${OFFICE}spreadsheetml.sheet`)
    return parseXlsxPreview(await bytes())
      .map((sheet) => `# ${sheet.name}\n${rows(sheet.rows)}`)
      .join("\n\n");
  if (type === `${OFFICE}presentationml.presentation`)
    return parsePptxPreview(await bytes())
      .map((slide) => `# Slide ${slide.index}: ${slide.title}\n${slide.lines.join("\n")}`)
      .join("\n\n");
  const readable = /^text\/|json$|xml$|yaml$|typescript$/.test(type) && type !== "image/svg+xml";
  if (readable && classifyClientAttachmentLane(file.type, file.name)) return file.text();
  return undefined;
}

const rows = (table: string[][]) => table.map((cells) => cells.join("\t")).join("\n");

async function pdfText(data: Uint8Array, room: number) {
  const pdfjs = await import("pdfjs-dist");
  pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    "pdfjs-dist/build/pdf.worker.min.mjs",
    import.meta.url,
  ).toString();
  const loading = pdfjs.getDocument({ data, enableXfa: false, useWasm: false, verbosity: 0 });
  try {
    const pdf = await loading.promise;
    let words = "";
    for (let number = 1; number <= pdf.numPages && words.length <= room; number += 1) {
      const { items } = await (await pdf.getPage(number)).getTextContent();
      const page = items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""));
      words += `${page.join("")}\n\n`;
    }
    return words;
  } finally {
    await loading.destroy();
  }
}
