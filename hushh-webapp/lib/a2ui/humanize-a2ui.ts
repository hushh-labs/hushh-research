/**
 * Everyday-human copy, date/time normalization, and prose-to-A2UI complementarity
 * helpers for Morphy-One A2UI surfaces.
 *
 * Ensures technical runtime strings ("sandbox", "private pod", "MCP", raw ISO-8601
 * timestamps, or serialized `{dateTime: ...}` dictionaries) never reach the user UI,
 * and distills duplicate itemized Markdown dumps when a structured A2UI table/card
 * already presents those exact rows.
 */

import type { A2uiSurface } from "./surface-store";

const PYTHON_OR_JSON_DATETIME_RE =
  /['"]dateTime['"]\s*:\s*['"]([^'"]+)['"]/i;
const PYTHON_OR_JSON_DATE_ONLY_RE =
  /['"]date['"]\s*:\s*['"](\d{4}-\d{2}-\d{2})['"]/i;
const TRUNCATED_DATETIME_DICT_RE =
  /^\s*\{['"]date(?:Time)?\b/i;

const STANDALONE_ISO_DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const INLINE_ISO_DATETIME_RE =
  /\b(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?\b/g;
const CIVIL_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const STATUS_LABEL_MAP: Record<string, string> = {
  connected: "Connected",
  active: "Connected",
  ready: "Connected",
  synced: "Connected",
  primary: "Primary",
  confirmed: "Confirmed",
  tentative: "Tentative",
  cancelled: "Cancelled",
  canceled: "Cancelled",
  needs_reauth: "Reconnect needed",
  reconnect_needed: "Reconnect needed",
  reauth_required: "Reconnect needed",
  expired: "Reconnect needed",
  not_connected: "Not connected",
  connect_required: "Not connected",
  disconnected: "Not connected",
  saved: "Saved",
  disabled: "Off",
};

function formatCivilDate(year: number, month: number, day: number): string {
  const utc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  if (Number.isNaN(utc.getTime())) return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const now = new Date();
  const isSameYear = utc.getUTCFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(isSameYear ? {} : { year: "numeric" }),
    timeZone: "UTC",
  }).format(utc);
}

export function formatA2uiIsoDateTime(rawIso: string, allDayHint = false): string | null {
  const trimmed = rawIso.trim();
  const civilMatch = CIVIL_DATE_ONLY_RE.exec(trimmed);
  if (civilMatch) {
    const label = formatCivilDate(
      Number(civilMatch[1]),
      Number(civilMatch[2]),
      Number(civilMatch[3]),
    );
    return allDayHint ? `${label} · All day` : label;
  }

  const isoMatch = STANDALONE_ISO_DATETIME_RE.exec(trimmed);
  if (!isoMatch || !isoMatch[1] || !isoMatch[2]) return null;

  // If timezone offset is omitted (e.g. local naive `2026-12-14T07:30`), parse as local civil time.
  const hasZone = Boolean(isoMatch[3]);
  let parsed: Date;
  if (hasZone) {
    parsed = new Date(trimmed.replace(" ", "T"));
  } else {
    const dateParts = isoMatch[1].split("-").map(Number);
    const timeParts = isoMatch[2].split(":").map(Number);
    parsed = new Date(
      dateParts[0] ?? 1970,
      (dateParts[1] ?? 1) - 1,
      dateParts[2] ?? 1,
      timeParts[0] ?? 0,
      timeParts[1] ?? 0,
      0,
    );
  }
  if (Number.isNaN(parsed.getTime())) return null;

  const now = new Date();
  const sameDay =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate();

  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const isTomorrow =
    parsed.getFullYear() === tomorrow.getFullYear() &&
    parsed.getMonth() === tomorrow.getMonth() &&
    parsed.getDate() === tomorrow.getDate();

  const timeStr = new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(parsed);

  if (sameDay) return `Today · ${timeStr}`;
  if (isTomorrow) return `Tomorrow · ${timeStr}`;

  const dateStr = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(parsed.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(parsed);

  return `${dateStr} · ${timeStr}`;
}

/**
 * Normalizes technical/infrastructure phrasing into calm everyday user copy.
 */
export function humanizeA2uiCopy(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  let text = raw.trim();
  if (!text) return "";

  // First rescue any serialized `{dateTime: ...}` or `{date: ...}` dict fragments.
  const dtDictMatch = PYTHON_OR_JSON_DATETIME_RE.exec(text);
  if (dtDictMatch?.[1] && text.startsWith("{")) {
    const formatted = formatA2uiIsoDateTime(dtDictMatch[1]);
    if (formatted) return formatted;
  }
  const dDictMatch = PYTHON_OR_JSON_DATE_ONLY_RE.exec(text);
  if (dDictMatch?.[1] && text.startsWith("{")) {
    const formatted = formatA2uiIsoDateTime(dDictMatch[1], true);
    if (formatted) return formatted;
  }
  if (TRUNCATED_DATETIME_DICT_RE.test(text)) {
    const partialIso = /(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?)/.exec(text);
    if (partialIso?.[1]) {
      const formatted = formatA2uiIsoDateTime(partialIso[1]);
      if (formatted) return formatted;
    }
    return "Scheduled";
  }

  // Standalone ISO timestamp -> friendly date/time
  const standaloneIso = formatA2uiIsoDateTime(text);
  if (standaloneIso && STANDALONE_ISO_DATETIME_RE.test(text)) {
    return standaloneIso;
  }

  // Inline ISO timestamps (e.g. "Weekly · 2026-12-14T07:30")
  text = text.replace(INLINE_ISO_DATETIME_RE, (full) => formatA2uiIsoDateTime(full) ?? full);

  // Everyday persona copy replacements (eliminating "sandbox", "private pod", "MCP", "OAuth", etc.)
  text = text
    .replace(
      /One uses only the permissions you grant\.\s*Your credentials remain isolated to your private pod\./gi,
      "One uses only what you allow, and your sign-in stays private to you.",
    )
    .replace(
      /Your credentials remain isolated to your private pod\./gi,
      "Your sign-in stays private to you.",
    )
    .replace(
      /\bis connected in this (?:Confidential |Private |Personal |private )?Sandbox\b\.?/gi,
      "is connected and ready.",
    )
    .replace(
      /\bis connected (?:directly )?in (?:this|your) (?:private |owner-cloud )?(?:sandbox|pod)\b\.?/gi,
      "is connected and ready.",
    )
    .replace(
      /\bin this (?:Confidential |Private |Personal |private )?Sandbox\b/gi,
      "in your private workspace",
    )
    .replace(
      /Working inside isolated (?:Confidential|Private) Sandbox/gi,
      "Browsing privately for you",
    )
    .replace(/Isolated gVisor Sandbox/gi, "Private session")
    .replace(/(?:Confidential|Private) Sandbox Browser|Confidential Browser|Private Pod Browser/gi, "Private Browser")
    .replace(/(?:Confidential|Private) Sandbox|Personal Sandbox/gi, "private workspace")
    .replace(/\bRecurring pod schedule\b/gi, "Recurring schedule")
    .replace(/\bPrivate pod task\b/gi, "Scheduled task")
    .replace(
      /Runs inside your private pod on the schedule you approve\./gi,
      "Runs automatically on the schedule you approve.",
    )
    .replace(/\binside your (?:dedicated )?(?:private pod|owner-cloud deployment|owner-cloud pod)\b/gi, "privately for you")
    .replace(/\byour private pod\b/gi, "your private agent")
    .replace(/\bprivate pod\b/gi, "private workspace")
    .replace(/\bCustom MCP Connectors\b/gi, "Custom connections")
    .replace(/\bCustom MCP\b/gi, "Custom connection")
    .replace(/\bAdd MCP server\b/gi, "Add connection")
    .replace(/\bMCP server\b/gi, "connection")
    .replace(/\bHTTPS MCP tools\b/gi, "connected tools")
    .replace(/\bMCP tools\b/gi, "connected tools")
    .replace(/\bYahoo\s+Chart(?:\s*\([^)]*\))?|\byfinance\b/gi, "Market Data")
    .replace(/\bDrawdown control\b/g, "Downside protection")
    .replace(/\blook-through tech\b/gi, "total tech (with ETFs)");

  return text;
}

/**
 * Ensures non-US market quotes (e.g. Indian NSE `.NS` / BSE `.BO`, LSE `.L`,
 * HKEX `.HK`, TSE `.T`) display their native currency symbol instead of a
 * hardcoded `$` USD prefix on live market quote cards and tables.
 */
export function formatMarketQuoteCurrencyValue(symbolHint: string, rawValue: string): string {
  const sym = symbolHint.trim().toUpperCase();
  const trimmed = rawValue.trim();
  if (!sym || !trimmed.startsWith("$")) return rawValue;
  if (!/^\$[\d,]+(?:\.\d+)?$/.test(trimmed)) return rawValue;
  const amount = trimmed.slice(1);
  if (sym.endsWith(".NS") || sym.endsWith(".BO")) return `₹${amount}`;
  if (sym.endsWith(".L")) return `£${amount}`;
  if (sym.endsWith(".HK")) return `HK$${amount}`;
  if (sym.endsWith(".T")) return `¥${amount}`;
  if (/\.(?:PA|DE|AS|MI|MC)$/.test(sym)) return `€${amount}`;
  return rawValue;
}

export function humanizeA2uiKeyLabel(label: string): string {
  const trimmed = label.trim();
  if (/^scope$/i.test(trimmed)) return "Access";
  return humanizeA2uiCopy(trimmed) ?? trimmed;
}

export function humanizeA2uiStatusLabel(raw: string | null | undefined): string {
  if (!raw) return "Connected";
  const trimmed = raw.trim();
  const mapped = STATUS_LABEL_MAP[trimmed.toLowerCase()];
  if (mapped) return mapped;
  return humanizeA2uiCopy(trimmed) ?? trimmed;
}

/**
 * Formats any table cell or metric value, rescuing serialized `{dateTime: ...}` dicts,
 * raw ISO-8601 strings, and lowercase backend status enums.
 */
export function humanizeA2uiCellValue(cell: string | number | null | undefined): string {
  if (cell === null || cell === undefined) return "Unavailable";
  if (typeof cell === "number") return String(cell);
  const trimmed = cell.trim();
  if (!trimmed) return "Unavailable";

  const mappedStatus = STATUS_LABEL_MAP[trimmed.toLowerCase()];
  if (mappedStatus) return mappedStatus;

  const humanized = humanizeA2uiCopy(trimmed);
  return humanized && humanized.length > 0 ? humanized : trimmed;
}

/**
 * Extracts a clean string if an A2UI field/cell was accidentally given an object
 * like `{ dateTime: "2026-12-12T10:00:00-08:00" }` or `{ date: "2026-12-12" }`.
 */
export function coerceA2uiDateObjectToString(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.dateTime === "string" && rec.dateTime.trim()) {
    return formatA2uiIsoDateTime(rec.dateTime) ?? rec.dateTime.trim();
  }
  if (typeof rec.date === "string" && rec.date.trim()) {
    return formatA2uiIsoDateTime(rec.date, true) ?? rec.date.trim();
  }
  return null;
}

const FINANCE_COMPANION_SURFACE_KINDS = new Set([
  "stock_preview",
  "stock_verdict",
  "market_quotes",
  "advisor_directory",
  "advisor_review_brief",
  "portfolio_overview",
  "portfolio_health",
  "portfolio_optimizer",
  "plaid_cashflow",
  "finance_share",
]);

const FINANCE_COMPANION_COMPONENTS = new Set([
  "SavedPortfolio",
  "FinanceStockPreview",
  "FinancePortfolioShare",
  "FinanceHealthScore",
]);

const FINANCE_TABLE_COLUMN_RE = /\b(?:ticker|symbol|crd|advisor|fee|holding|shares|price|change|upside|verdict|p\/e)\b/i;

function isFinanceCompanionSurface(surfaceId: string, surface: A2uiSurface): boolean {
  const kind = typeof surface.dataModel?.surfaceKind === "string"
    ? surface.dataModel.surfaceKind.trim().toLowerCase()
    : "";
  if (
    FINANCE_COMPANION_SURFACE_KINDS.has(kind) ||
    /^(?:finance|portfolio|stock|market|advisor|plaid|kai)[_-]/.test(kind) ||
    /^(?:finance|portfolio|stock|market|advisor|plaid|kai)[_-]/i.test(surfaceId)
  ) {
    return true;
  }
  for (const comp of surface.components.values()) {
    if (FINANCE_COMPANION_COMPONENTS.has(comp.component)) {
      return true;
    }
    if (
      comp.component === "DataTable" &&
      Array.isArray(comp.columns) &&
      comp.columns.some((col) => typeof col === "string" && FINANCE_TABLE_COLUMN_RE.test(col))
    ) {
      return true;
    }
  }
  return false;
}

const TABLE_ROW_RE = /^\s*\|.+\|\s*$/;
const TABLE_RULE_RE = /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/;

function plainCell(value: unknown): string {
  return typeof value === "string"
    ? value.replace(/[*_`~]/g, "").replace(/\s+/g, " ").trim().toLowerCase()
    : "";
}

/** Each table on screen, as the words that belong to only one of its rows. */
function cardTables(surfaces: ReadonlyMap<string, A2uiSurface>) {
  const tables: { columns: number; rowOf: Map<string, number> }[] = [];
  for (const [surfaceId, surface] of surfaces.entries()) {
    if (isFinanceCompanionSurface(surfaceId, surface)) continue;
    for (const comp of surface.components.values()) {
      if (comp.component !== "DataTable" || !Array.isArray(comp.rows)) continue;
      const rowOf = new Map<string, number>();
      const shared = new Set<string>();
      comp.rows.forEach((row, index) => {
        for (const cell of new Set((Array.isArray(row) ? row : []).map(plainCell))) {
          if (!cell || shared.has(cell)) continue;
          if (rowOf.has(cell)) {
            rowOf.delete(cell);
            shared.add(cell);
          } else {
            rowOf.set(cell, index);
          }
        }
      });
      tables.push({ columns: Array.isArray(comp.columns) ? comp.columns.length : 0, rowOf });
    }
  }
  return tables;
}

/**
 * Drops a Markdown table only when a card beside it already shows the same rows.
 *
 * Every row has to name its own row of one card, and the table may not have a column the
 * card lacks. Lists, headings and sentences are the answer itself, so they always stay:
 * a ranked list next to a schedule card is not a copy of the schedule.
 */
export function compactRedundantA2uiProse(
  rawText: string,
  surfaces?: ReadonlyMap<string, A2uiSurface>,
): string {
  if (!rawText || !surfaces || surfaces.size === 0) return rawText;
  const text = humanizeA2uiCopy(rawText) ?? rawText;
  const cards = cardTables(surfaces);
  if (!cards.length) return text;

  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let dropped = false;
  for (let i = 0; i < lines.length; i += 1) {
    let end = i;
    while (end < lines.length && TABLE_ROW_RE.test(lines[end]!)) end += 1;
    if (end - i >= 3 && TABLE_RULE_RE.test(lines[i + 1]!)) {
      const rows = lines.slice(i, end).map((line) => line.trim().slice(1, -1).split("|").map(plainCell));
      const repeats = cards.some(({ columns, rowOf }) => {
        if (rows[0]!.length > columns) return false;
        const named = rows.slice(2).map((row) => row.map((cell) => rowOf.get(cell)).find((at) => at !== undefined));
        return named.every((at) => at !== undefined) && new Set(named).size === named.length;
      });
      if (repeats) {
        // The sentence that introduced the table now ends the thought itself.
        const lead = kept.findLastIndex((line) => line.trim());
        if (lead >= 0) kept[lead] = kept[lead]!.replace(/:\s*$/, ".");
        dropped = true;
        i = end - 1;
        continue;
      }
    }
    // One pass over a table that stays, so its later rows are never read as a new one.
    for (; i < end - 1; i += 1) kept.push(lines[i]!);
    kept.push(lines[i]!);
  }
  return dropped ? kept.join("\n").replace(/\n{3,}/g, "\n\n").trim() : text;
}
