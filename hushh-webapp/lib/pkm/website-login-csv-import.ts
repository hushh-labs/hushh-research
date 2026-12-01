// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
import {
  WebsiteCredentialError,
  websiteLoginInput,
  websiteOrigins,
  type WebsiteLoginInput,
} from "./website-credential";

const MAX_CSV_BYTES = 5 * 1024 * 1024;
const MAX_CSV_ROWS = 5_000;

export type CsvWebsiteLoginParseResult = Readonly<{
  inputs: WebsiteLoginInput[];
  skippedNonHttps: number;
  skippedIncomplete: number;
  skippedArchived: number;
}>;

const URL_HEADERS = new Set([
  "url",
  "urls",
  "login_uri",
  "website",
  "websites",
  "site",
  "origin",
  "address",
]);
const USERNAME_HEADERS = new Set([
  "username",
  "login_username",
  "user",
  "email",
  "account",
  "login",
]);
const PASSWORD_HEADERS = new Set(["password", "login_password", "pass"]);
const TITLE_HEADERS = new Set(["title", "name", "label", "service"]);
const NOTES_HEADERS = new Set(["notes", "note", "comment", "comments", "extra"]);
const ARCHIVED_HEADERS = new Set(["archived", "is_archived"]);
const TYPE_HEADERS = new Set(["type", "category"]);

/** Zero-dependency RFC 4180 CSV parser running strictly in browser memory. */
export function parseRfc4180Csv(rawText: string): string[][] {
  if (typeof rawText !== "string") {
    throw new WebsiteCredentialError("WEBSITE_CSV_INVALID");
  }
  const byteLength = new TextEncoder().encode(rawText).length;
  if (byteLength === 0 || byteLength > MAX_CSV_BYTES) {
    throw new WebsiteCredentialError("WEBSITE_CSV_INVALID");
  }
  const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === ",") {
      row.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      row.push(cell);
      cell = "";
      if (row.some((value) => value.trim().length > 0)) {
        rows.push(row);
        if (rows.length > MAX_CSV_ROWS + 1) {
          throw new WebsiteCredentialError("WEBSITE_CSV_TOO_LARGE");
        }
      }
      row = [];
      continue;
    }
    cell += ch;
  }

  if (inQuotes) {
    throw new WebsiteCredentialError("WEBSITE_CSV_INVALID");
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((value) => value.trim().length > 0)) {
      rows.push(row);
      if (rows.length > MAX_CSV_ROWS + 1) {
        throw new WebsiteCredentialError("WEBSITE_CSV_TOO_LARGE");
      }
    }
  }
  return rows;
}

function normalizeHeader(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function extractHttpsOrigins(rawUrlCell: string): string[] {
  const parts = rawUrlCell
    .split(/[\r\n;]+|\s+(?=https?:\/\/)/i)
    .flatMap((chunk) => chunk.split(/,\s*(?=https?:\/\/)/i))
    .map((item) => item.trim())
    .filter(Boolean);
  const origins: string[] = [];
  for (const part of parts) {
    try {
      const parsed = new URL(part);
      if (parsed.protocol === "https:" && parsed.hostname && !parsed.username && !parsed.password) {
        if (!origins.includes(parsed.origin)) {
          origins.push(parsed.origin);
        }
      }
    } catch {
      continue;
    }
    if (origins.length >= 16) break;
  }
  return origins.length ? websiteOrigins(origins) : [];
}

function safeLabel(rawTitle: string, primaryOrigin: string, password: string): string {
  const hostname = new URL(primaryOrigin).hostname;
  const candidate = (rawTitle.trim() || hostname).slice(0, 128);
  if (!candidate || candidate.includes(password)) {
    return hostname.includes(password) ? "Saved website login" : hostname.slice(0, 128);
  }
  return candidate;
}

/**
 * Parse 1Password, Chrome, Bitwarden, and Apple Passwords CSV exports locally.
 * Never imports TOTP secrets for auto-fill and never transmits CSV bytes.
 */
export function parseWebsiteLoginCsv(csvText: string): CsvWebsiteLoginParseResult {
  const matrix = parseRfc4180Csv(csvText);
  if (matrix.length < 2) {
    throw new WebsiteCredentialError("WEBSITE_CSV_EMPTY");
  }
  const headers = matrix[0]!.map(normalizeHeader);
  const findCol = (allowed: ReadonlySet<string>) =>
    headers.findIndex((header) => allowed.has(header));

  const urlCol = findCol(URL_HEADERS);
  const usernameCol = findCol(USERNAME_HEADERS);
  const passwordCol = findCol(PASSWORD_HEADERS);
  const titleCol = findCol(TITLE_HEADERS);
  const notesCol = findCol(NOTES_HEADERS);
  const archivedCol = findCol(ARCHIVED_HEADERS);
  const typeCol = findCol(TYPE_HEADERS);

  if (urlCol < 0 || usernameCol < 0 || passwordCol < 0) {
    throw new WebsiteCredentialError("WEBSITE_CSV_HEADERS_UNSUPPORTED");
  }

  let skippedNonHttps = 0;
  let skippedIncomplete = 0;
  let skippedArchived = 0;
  const deduped = new Map<string, WebsiteLoginInput>();

  for (let rowIndex = 1; rowIndex < matrix.length; rowIndex += 1) {
    const row = matrix[rowIndex]!;
    if (archivedCol >= 0) {
      const archivedRaw = (row[archivedCol] ?? "").trim().toLowerCase();
      if (archivedRaw === "true" || archivedRaw === "1" || archivedRaw === "yes") {
        skippedArchived += 1;
        continue;
      }
    }
    if (typeCol >= 0) {
      const itemType = (row[typeCol] ?? "").trim().toLowerCase();
      if (itemType && itemType !== "login" && itemType !== "password") {
        skippedIncomplete += 1;
        continue;
      }
    }

    const rawUrl = (row[urlCol] ?? "").trim();
    const rawUsername = (row[usernameCol] ?? "").trim();
    const rawPassword = row[passwordCol] ?? "";

    if (!rawUrl || !rawUsername || !rawPassword) {
      skippedIncomplete += 1;
      continue;
    }

    const origins = extractHttpsOrigins(rawUrl);
    if (!origins.length) {
      skippedNonHttps += 1;
      continue;
    }

    const primaryOrigin = origins[0]!;
    const rawTitle = titleCol >= 0 ? (row[titleCol] ?? "") : "";
    const rawNotes = notesCol >= 0 ? (row[notesCol] ?? "").trim().slice(0, 4096) : "";
    try {
      const validated = websiteLoginInput({
        label: safeLabel(rawTitle, primaryOrigin, rawPassword),
        boundOrigins: origins,
        username: rawUsername.slice(0, 1024),
        password: rawPassword,
        ...(rawNotes ? { notes: rawNotes } : {}),
        staySignedInEnabled: true,
      });
      deduped.set(`${primaryOrigin}\u0000${validated.username}`, validated);
    } catch {
      skippedIncomplete += 1;
    }
  }

  return {
    inputs: [...deduped.values()],
    skippedNonHttps,
    skippedIncomplete,
    skippedArchived,
  };
}
