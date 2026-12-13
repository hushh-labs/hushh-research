import catalog from "../../contracts/a2ui/morphy-one.v1.catalog.json";
import {
  isA2uiCapabilityAccent,
  isA2uiDensity,
  isA2uiSemanticRole,
  isA2uiSurfaceTone,
  type A2uiCapabilityAccent,
  type A2uiDensity,
  type A2uiInstitutionBadge,
  type A2uiSemanticRole,
  type A2uiSurfaceTone,
} from "./theme";

export const ONE_A2UI_CATALOG = catalog.catalogId;
export const ONE_A2UI_CATALOG_COMPONENTS = Object.freeze(
  Object.keys(catalog.components),
);

export type A2uiJson = null | boolean | number | string | A2uiJson[] | { [key: string]: A2uiJson };
export type A2uiJsonObject = Record<string, A2uiJson>;
export type A2uiBinding = { "@path": string };
export type A2uiDynamicString = string | A2uiBinding;
export type A2uiTableCell = string | number | null;

export type A2uiOptionItem = {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
};

export type A2uiActionItem = {
  id?: string;
  label: string;
  intent: string;
  variant?: "primary" | "secondary" | "outline" | "ghost" | "destructive";
  semanticRole?: A2uiSemanticRole;
  density?: A2uiDensity;
  disabled?: boolean;
  requiresConfirmation?: boolean;
};

export type A2uiKeyValueRow = {
  label: string;
  value: A2uiDynamicString;
  description?: A2uiDynamicString;
  semanticRole?: A2uiSemanticRole;
};

export type A2uiMetricItem = {
  label: string;
  value: A2uiDynamicString;
  delta?: A2uiDynamicString;
  semanticRole?: A2uiSemanticRole;
};

export type A2uiTabItem = {
  value: string;
  label: string;
  childId: string;
};

export type A2uiStepItem = {
  label: string;
  status: "pending" | "active" | "completed" | "attention";
};

export type A2uiCitationItem = {
  label: string;
  detail?: string;
  domain?: string;
};

export type A2uiAllocationItem = {
  name: string;
  value: number;
  displayValue?: string;
};

export type A2uiChartPoint = {
  label: string;
  value: number;
};

export type A2uiFollowUpChip = {
  label: string;
  prompt: string;
};

export type A2uiComponent =
  // Containers & Layout
  | {
      id: string;
      component: "SurfaceCard";
      title?: A2uiDynamicString;
      subtitle?: A2uiDynamicString;
      capabilityAccent?: A2uiCapabilityAccent;
      semanticRole?: A2uiSemanticRole;
      surfaceTone?: A2uiSurfaceTone;
      density?: A2uiDensity;
      institutionBadge?: A2uiInstitutionBadge;
      children: string[];
    }
  | { id: string; component: "SectionStack"; direction?: "vertical" | "horizontal"; gap?: "tight" | "default" | "relaxed"; children: string[] }
  | { id: string; component: "ComparisonGrid"; columns?: number; children: string[] }
  | { id: string; component: "DisclosureSection"; title: A2uiDynamicString; summary?: A2uiDynamicString; defaultOpen?: boolean; children: string[] }
  | { id: string; component: "CarouselDeck"; label: string; children: string[] }
  | { id: string; component: "TabsView"; fieldName?: string; tabs: A2uiTabItem[]; defaultValue?: string }
  | { id: string; component: "ScrollAreaBox"; maxHeightPx?: number; children: string[] }
  | { id: string; component: "SeparatorLine"; orientation?: "horizontal" | "vertical" }
  | { id: string; component: "EmptyState"; title: A2uiDynamicString; description?: A2uiDynamicString; capabilityAccent?: A2uiCapabilityAccent; action?: A2uiActionItem }
  // Overlays & Menus
  | { id: string; component: "DialogSurface"; triggerLabel: string; title: A2uiDynamicString; description?: A2uiDynamicString; children: string[] }
  | { id: string; component: "SheetSurface"; triggerLabel: string; title: A2uiDynamicString; description?: A2uiDynamicString; side?: "right" | "bottom" | "left" | "top"; children: string[] }
  | { id: string; component: "DrawerSurface"; triggerLabel: string; title: A2uiDynamicString; description?: A2uiDynamicString; children: string[] }
  | { id: string; component: "AlertDialogSurface"; triggerLabel: string; title: A2uiDynamicString; description: A2uiDynamicString; confirmLabel: string; cancelLabel?: string; confirmIntent: string; destructive?: boolean }
  | { id: string; component: "PopoverSurface"; triggerLabel: string; children: string[] }
  | { id: string; component: "HoverCardSurface"; triggerLabel: string; title: A2uiDynamicString; description?: A2uiDynamicString; meta?: A2uiDynamicString }
  | { id: string; component: "DropdownMenuControl"; triggerLabel: string; items: A2uiActionItem[] }
  | { id: string; component: "CommandSurface"; placeholder?: string; emptyLabel?: string; items: A2uiActionItem[] }
  // Typography, Identity & Metadata
  | { id: string; component: "TextBlock"; text: A2uiDynamicString; emphasis?: "title" | "body" | "muted" | "code"; semanticRole?: A2uiSemanticRole }
  | { id: string; component: "KeyValueList"; title?: A2uiDynamicString; rows: A2uiKeyValueRow[] }
  | { id: string; component: "PersonBadge"; name: A2uiDynamicString; subtitle?: A2uiDynamicString; initials?: string; roleLabel?: string; semanticRole?: A2uiSemanticRole }
  | { id: string; component: "StatusBadge"; label: A2uiDynamicString; semanticRole?: A2uiSemanticRole }
  | { id: string; component: "AlertBanner"; title: A2uiDynamicString; description?: A2uiDynamicString; semanticRole?: A2uiSemanticRole }
  | { id: string; component: "CitationList"; items: A2uiCitationItem[] }
  | { id: string; component: "BreadcrumbTrail"; items: string[] }
  | { id: string; component: "ProgressBar"; label?: A2uiDynamicString; value: number; detail?: A2uiDynamicString }
  | { id: string; component: "StepTracker"; steps: A2uiStepItem[] }
  | { id: string; component: "SkeletonPlaceholder"; lines?: number }
  | { id: string; component: "SpinnerIndicator"; label?: A2uiDynamicString }
  | { id: string; component: "KbdHint"; keys: string[]; label?: A2uiDynamicString }
  | { id: string; component: "TooltipHint"; label: A2uiDynamicString; content: A2uiDynamicString }
  // Data Viz & Tables
  | { id: string; component: "MetricStrip"; items: A2uiMetricItem[] }
  | { id: string; component: "DataTable"; label: string; columns: string[]; rows: A2uiTableCell[][] | A2uiBinding; previewRows?: number }
  | { id: string; component: "PaginationBar"; page: number; totalPages: number; intentPrefix?: string }
  | { id: string; component: "AllocationBar"; label?: A2uiDynamicString; items: A2uiAllocationItem[] | A2uiBinding }
  | { id: string; component: "TimeSeriesChart"; label: A2uiDynamicString; unit?: string; delayed?: boolean; points: A2uiChartPoint[] | A2uiBinding }
  | { id: string; component: "BarChart"; label: A2uiDynamicString; unit?: string; bars: A2uiChartPoint[] | A2uiBinding }
  // Live Media & Computer Use
  | {
      id: string;
      component: "LivePreviewFrame";
      taskId?: string;
      title: A2uiDynamicString;
      origin?: string;
      phase: "running" | "needs_owner" | "halted" | "completed";
      statusText?: A2uiDynamicString;
      openIntent?: string;
      haltIntent?: string;
      resumeIntent?: string;
    }
  | {
      id: string;
      component: "DocumentPreviewTile";
      fileName: A2uiDynamicString;
      subtitle?: A2uiDynamicString;
      badge?: string;
      institutionBadge?: A2uiInstitutionBadge;
      previewIntent?: string;
    }
  // Interactive Controls & Actions
  | { id: string; component: "ActionRow"; actions: A2uiActionItem[]; align?: "start" | "end" | "between" }
  | { id: string; component: "ButtonGroupRow"; actions: A2uiActionItem[] }
  | { id: string; component: "FollowUpChips"; chips: A2uiFollowUpChip[] }
  | { id: string; component: "SegmentedFilter"; fieldName: string; label?: A2uiDynamicString; options: A2uiOptionItem[]; defaultValue?: string }
  | { id: string; component: "TextField"; fieldName: string; label: A2uiDynamicString; placeholder?: string; description?: A2uiDynamicString; defaultValue?: string; multiline?: boolean; required?: boolean }
  | { id: string; component: "SelectField"; fieldName: string; label: A2uiDynamicString; placeholder?: string; options: A2uiOptionItem[]; defaultValue?: string }
  | { id: string; component: "ComboboxField"; fieldName: string; label: A2uiDynamicString; placeholder?: string; options: A2uiOptionItem[]; defaultValue?: string }
  | { id: string; component: "DateRangeField"; fieldName: string; label: A2uiDynamicString; defaultStart?: string; defaultEnd?: string }
  | { id: string; component: "CurrencyField"; fieldName: string; label: A2uiDynamicString; description?: A2uiDynamicString; currency?: string; defaultAmount?: number; min?: number; max?: number }
  | { id: string; component: "SliderField"; fieldName: string; label: A2uiDynamicString; min: number; max: number; step?: number; defaultValue?: number; unit?: string }
  | { id: string; component: "SwitchRow"; fieldName: string; label: A2uiDynamicString; description?: A2uiDynamicString; defaultChecked?: boolean }
  | { id: string; component: "CheckboxGroup"; fieldName: string; label: A2uiDynamicString; options: A2uiOptionItem[]; defaultValues?: string[] }
  | { id: string; component: "RadioChoice"; fieldName: string; label: A2uiDynamicString; options: A2uiOptionItem[]; defaultValue?: string }
  | { id: string; component: "OtpField"; fieldName: string; label: A2uiDynamicString; secretRef: string; length?: number; masked?: boolean }
  | { id: string; component: "PasswordField"; fieldName: string; label: A2uiDynamicString; secretRef: string; placeholder?: string }
  // Backward-compatible existing Finance surfaces
  | { id: string; component: "PortfolioAllocation" | "PortfolioPerformance" | "PortfolioSources"; snapshot: A2uiBinding }
  | { id: string; component: "SavedPortfolio"; section: "holdings" | "allocation" | "performance" | "sources" }
  | { id: string; component: "FinancePortfolioUpload" }
  | { id: string; component: "FinanceStockPreview"; ticker: string }
  | { id: string; component: "MarketSnapshot"; view: "gainers" | "losers" | "movers" }
  | { id: string; component: "FinanceTopGainers" }
  | { id: string; component: "FinancePlaidConnection" }
  | { id: string; component: "FinancePortfolioPicker"; mode: "switch" | "delete" }
  | { id: string; component: "FinanceShareProposal"; audience: "connection" | "verified_advisor" | "received" }
  | { id: string; component: "PortfolioOptimizerSurface"; riskProfile: "conservative" | "balanced" | "growth" }
  | { id: string; component: "FinanceStockDecision"; ticker: string; decision: "BUY" | "HOLD" | "REDUCE" };

export type A2uiSurface = Readonly<{
  components: ReadonlyMap<string, A2uiComponent>;
  dataModel: A2uiJsonObject;
}>;
export type A2uiSurfaces = ReadonlyMap<string, A2uiSurface>;

const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_COMPONENTS = 64;
const MAX_SURFACES = 12;
const INTENT_RE = /^[a-z][a-zA-Z0-9_.:-]{1,159}$/;
const SECRET_REF_RE = /^[a-zA-Z0-9._:-]{3,64}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, allowed: readonly string[]) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[_\p{ID_Start}][\p{ID_Continue}]{0,79}$/u.test(value);
}

function boundedString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

function boundedJson(value: unknown, depth = 0): value is A2uiJson {
  if (depth > 10) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= 4000;
  if (Array.isArray(value)) return value.length <= 1000 && value.every((item) => boundedJson(item, depth + 1));
  if (!record(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= 100 && entries.every(([key, item]) =>
    key.length <= 100 && !RESERVED_KEYS.has(key) && boundedJson(item, depth + 1));
}

function pointerTokens(pointer: unknown): string[] | null {
  if (pointer === undefined || pointer === "" || pointer === "/") return [];
  if (typeof pointer !== "string" || pointer.length > 500 || !pointer.startsWith("/") || /~(?![01])/u.test(pointer)) return null;
  const tokens = pointer.slice(1).split("/").map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
  return tokens.length <= 10 && !tokens.some((token) => RESERVED_KEYS.has(token)) ? tokens : null;
}

function binding(value: unknown): value is A2uiBinding {
  return record(value) && keys(value, ["@path"]) && typeof value["@path"] === "string" && pointerTokens(value["@path"]) !== null;
}

function dynamicString(value: unknown, maxLength = 2000): value is A2uiDynamicString {
  return boundedString(value, maxLength) || binding(value);
}

function parseChildren(value: unknown, max = 32): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) return null;
  if (!value.every(identifier)) return null;
  if (new Set(value).size !== value.length) return null;
  return [...value];
}

function parseInstitutionBadge(value: unknown): A2uiInstitutionBadge | null {
  if (!record(value) || !keys(value, ["name", "subtitle", "monogram"])) return null;
  if (!boundedString(value.name, 80)) return null;
  if (value.subtitle !== undefined && !boundedString(value.subtitle, 120)) return null;
  if (value.monogram !== undefined && !boundedString(value.monogram, 4)) return null;
  return {
    name: value.name,
    ...(value.subtitle !== undefined ? { subtitle: value.subtitle } : {}),
    ...(value.monogram !== undefined ? { monogram: value.monogram } : {}),
  };
}

function parseOptionItem(value: unknown): A2uiOptionItem | null {
  if (!record(value) || !keys(value, ["value", "label", "description", "disabled"])) return null;
  if (!boundedString(value.value, 80) || !boundedString(value.label, 120)) return null;
  if (value.description !== undefined && !boundedString(value.description, 200)) return null;
  if (value.disabled !== undefined && typeof value.disabled !== "boolean") return null;
  return {
    value: value.value,
    label: value.label,
    ...(value.description !== undefined ? { description: value.description } : {}),
    ...(value.disabled !== undefined ? { disabled: value.disabled } : {}),
  };
}

function parseOptionList(value: unknown, min: number, max: number): A2uiOptionItem[] | null {
  if (!Array.isArray(value) || value.length < min || value.length > max) return null;
  const out: A2uiOptionItem[] = [];
  for (const item of value) {
    const parsed = parseOptionItem(item);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

function parseActionItem(value: unknown): A2uiActionItem | null {
  if (
    !record(value) ||
    !keys(value, [
      "id",
      "label",
      "intent",
      "variant",
      "semanticRole",
      "density",
      "disabled",
      "requiresConfirmation",
    ])
  ) {
    return null;
  }
  if (!boundedString(value.label, 80)) return null;
  if (typeof value.intent !== "string" || !INTENT_RE.test(value.intent)) return null;
  if (value.id !== undefined && !boundedString(value.id, 80)) return null;
  if (
    value.variant !== undefined &&
    value.variant !== "primary" &&
    value.variant !== "secondary" &&
    value.variant !== "outline" &&
    value.variant !== "ghost" &&
    value.variant !== "destructive"
  ) {
    return null;
  }
  if (value.semanticRole !== undefined && !isA2uiSemanticRole(value.semanticRole)) return null;
  if (value.density !== undefined && !isA2uiDensity(value.density)) return null;
  if (value.disabled !== undefined && typeof value.disabled !== "boolean") return null;
  if (value.requiresConfirmation !== undefined && typeof value.requiresConfirmation !== "boolean") return null;
  return {
    ...(value.id !== undefined ? { id: value.id } : {}),
    label: value.label,
    intent: value.intent,
    ...(value.variant !== undefined ? { variant: value.variant } : {}),
    ...(value.semanticRole !== undefined ? { semanticRole: value.semanticRole } : {}),
    ...(value.density !== undefined ? { density: value.density } : {}),
    ...(value.disabled !== undefined ? { disabled: value.disabled } : {}),
    ...(value.requiresConfirmation !== undefined ? { requiresConfirmation: value.requiresConfirmation } : {}),
  };
}

function parseActionList(value: unknown, min: number, max: number): A2uiActionItem[] | null {
  if (!Array.isArray(value) || value.length < min || value.length > max) return null;
  const out: A2uiActionItem[] = [];
  for (const item of value) {
    const parsed = parseActionItem(item);
    if (!parsed) return null;
    out.push(parsed);
  }
  return out;
}

import { coerceA2uiDateObjectToString } from "./humanize-a2ui";

export function readA2uiBinding(surface: A2uiSurface, value: A2uiJson | A2uiBinding): A2uiJson | undefined {
  if (!binding(value)) return value;
  let node: A2uiJson | undefined = surface.dataModel;
  for (const token of pointerTokens(value["@path"]) ?? []) {
    if (Array.isArray(node) && /^(?:0|[1-9]\d*)$/.test(token)) node = node[Number(token)];
    else if (record(node) && Object.hasOwn(node, token)) node = (node as A2uiJsonObject)[token];
    else return undefined;
  }
  return node;
}

export function readA2uiString(surface: A2uiSurface, value: A2uiDynamicString | undefined): string | null {
  if (value === undefined) return null;
  const resolved = readA2uiBinding(surface, value);
  if (typeof resolved === "string") return resolved;
  const coercedDate = coerceA2uiDateObjectToString(resolved);
  return coercedDate;
}

export function a2uiTableRows(value: unknown, columnCount: number): A2uiTableCell[][] | null {
  if (!Array.isArray(value) || value.length > 1000) return null;
  const rows: A2uiTableCell[][] = [];
  for (const row of value) {
    if (!Array.isArray(row) || row.length !== columnCount) return null;
    const cells: A2uiTableCell[] = [];
    for (const cell of row) {
      if (cell === null || (typeof cell === "number" && Number.isFinite(cell))) {
        cells.push(cell);
      } else if (typeof cell === "string") {
        cells.push(cell.length <= 200 ? cell : `${cell.slice(0, 197)}…`);
      } else {
        const coercedDate = coerceA2uiDateObjectToString(cell);
        if (coercedDate !== null) {
          cells.push(coercedDate.slice(0, 200));
        } else {
          return null;
        }
      }
    }
    rows.push(cells);
  }
  return rows;
}

function parseChartPoints(value: unknown, min: number, max: number): A2uiChartPoint[] | null {
  if (!Array.isArray(value) || value.length < min || value.length > max) return null;
  const out: A2uiChartPoint[] = [];
  for (const item of value) {
    if (!record(item) || !keys(item, ["label", "value"])) return null;
    if (!boundedString(item.label, 40) || typeof item.value !== "number" || !Number.isFinite(item.value)) return null;
    out.push({ label: item.label, value: item.value });
  }
  return out;
}

function parseAllocationItems(value: unknown): A2uiAllocationItem[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) return null;
  const out: A2uiAllocationItem[] = [];
  for (const item of value) {
    if (!record(item) || !keys(item, ["name", "value", "displayValue"])) return null;
    if (!boundedString(item.name, 60) || typeof item.value !== "number" || !Number.isFinite(item.value) || item.value < 0) return null;
    if (item.displayValue !== undefined && !boundedString(item.displayValue, 40)) return null;
    out.push({
      name: item.name,
      value: item.value,
      ...(item.displayValue !== undefined ? { displayValue: item.displayValue } : {}),
    });
  }
  return out;
}

export function resolveA2uiChartPoints(
  surface: A2uiSurface,
  value: A2uiChartPoint[] | A2uiBinding,
  min = 1,
): A2uiChartPoint[] | null {
  return parseChartPoints(readA2uiBinding(surface, value as A2uiJson | A2uiBinding), min, 200);
}

export function resolveA2uiAllocationItems(
  surface: A2uiSurface,
  value: A2uiAllocationItem[] | A2uiBinding,
): A2uiAllocationItem[] | null {
  return parseAllocationItems(readA2uiBinding(surface, value as A2uiJson | A2uiBinding));
}

function parseComponent(value: unknown): A2uiComponent | null {
  if (!record(value) || !identifier(value.id) || typeof value.component !== "string") return null;
  const { id, component } = value;

  switch (component) {
    case "SurfaceCard": {
      if (
        !keys(value, [
          "id",
          "component",
          "title",
          "subtitle",
          "capabilityAccent",
          "semanticRole",
          "surfaceTone",
          "density",
          "institutionBadge",
          "children",
        ])
      ) {
        return null;
      }
      const children = parseChildren(value.children);
      if (!children) return null;
      if (value.title !== undefined && !dynamicString(value.title, 200)) return null;
      if (value.subtitle !== undefined && !dynamicString(value.subtitle, 400)) return null;
      if (value.capabilityAccent !== undefined && !isA2uiCapabilityAccent(value.capabilityAccent)) return null;
      if (value.semanticRole !== undefined && !isA2uiSemanticRole(value.semanticRole)) return null;
      if (value.surfaceTone !== undefined && !isA2uiSurfaceTone(value.surfaceTone)) return null;
      if (value.density !== undefined && !isA2uiDensity(value.density)) return null;
      const badge = value.institutionBadge !== undefined ? parseInstitutionBadge(value.institutionBadge) : undefined;
      if (value.institutionBadge !== undefined && !badge) return null;
      return {
        id,
        component,
        ...(value.title !== undefined ? { title: value.title } : {}),
        ...(value.subtitle !== undefined ? { subtitle: value.subtitle } : {}),
        ...(value.capabilityAccent !== undefined ? { capabilityAccent: value.capabilityAccent } : {}),
        ...(value.semanticRole !== undefined ? { semanticRole: value.semanticRole } : {}),
        ...(value.surfaceTone !== undefined ? { surfaceTone: value.surfaceTone } : {}),
        ...(value.density !== undefined ? { density: value.density } : {}),
        ...(badge ? { institutionBadge: badge } : {}),
        children,
      };
    }
    case "SectionStack": {
      if (!keys(value, ["id", "component", "direction", "gap", "children"])) return null;
      const children = parseChildren(value.children);
      if (!children) return null;
      if (value.direction !== undefined && value.direction !== "vertical" && value.direction !== "horizontal") return null;
      if (value.gap !== undefined && value.gap !== "tight" && value.gap !== "default" && value.gap !== "relaxed") return null;
      return {
        id,
        component,
        ...(value.direction !== undefined ? { direction: value.direction } : {}),
        ...(value.gap !== undefined ? { gap: value.gap } : {}),
        children,
      };
    }
    case "ComparisonGrid": {
      if (!keys(value, ["id", "component", "columns", "children"])) return null;
      const children = parseChildren(value.children);
      if (!children) return null;
      if (value.columns !== undefined && (typeof value.columns !== "number" || !Number.isInteger(value.columns) || value.columns < 1 || value.columns > 3)) return null;
      return { id, component, ...(value.columns !== undefined ? { columns: value.columns } : {}), children };
    }
    case "DisclosureSection": {
      if (!keys(value, ["id", "component", "title", "summary", "defaultOpen", "children"])) return null;
      const children = parseChildren(value.children);
      if (!children || !dynamicString(value.title, 200)) return null;
      if (value.summary !== undefined && !dynamicString(value.summary, 240)) return null;
      if (value.defaultOpen !== undefined && typeof value.defaultOpen !== "boolean") return null;
      return {
        id,
        component,
        title: value.title,
        ...(value.summary !== undefined ? { summary: value.summary } : {}),
        ...(value.defaultOpen !== undefined ? { defaultOpen: value.defaultOpen } : {}),
        children,
      };
    }
    case "CarouselDeck": {
      if (!keys(value, ["id", "component", "label", "children"])) return null;
      const children = parseChildren(value.children);
      if (!children || !boundedString(value.label, 80)) return null;
      return { id, component, label: value.label, children };
    }
    case "TabsView": {
      if (!keys(value, ["id", "component", "fieldName", "tabs", "defaultValue"])) return null;
      if (!Array.isArray(value.tabs) || value.tabs.length < 2 || value.tabs.length > 6) return null;
      const tabs: A2uiTabItem[] = [];
      for (const tab of value.tabs) {
        if (!record(tab) || !keys(tab, ["value", "label", "childId"])) return null;
        if (!boundedString(tab.value, 64) || !boundedString(tab.label, 64) || !identifier(tab.childId)) return null;
        tabs.push({ value: tab.value, label: tab.label, childId: tab.childId });
      }
      if (value.fieldName !== undefined && !boundedString(value.fieldName, 64)) return null;
      if (value.defaultValue !== undefined && !boundedString(value.defaultValue, 64)) return null;
      return {
        id,
        component,
        ...(value.fieldName !== undefined ? { fieldName: value.fieldName } : {}),
        tabs,
        ...(value.defaultValue !== undefined ? { defaultValue: value.defaultValue } : {}),
      };
    }
    case "ScrollAreaBox": {
      if (!keys(value, ["id", "component", "maxHeightPx", "children"])) return null;
      const children = parseChildren(value.children);
      if (!children) return null;
      if (value.maxHeightPx !== undefined && (typeof value.maxHeightPx !== "number" || !Number.isInteger(value.maxHeightPx) || value.maxHeightPx < 80 || value.maxHeightPx > 640)) return null;
      return { id, component, ...(value.maxHeightPx !== undefined ? { maxHeightPx: value.maxHeightPx } : {}), children };
    }
    case "SeparatorLine": {
      if (!keys(value, ["id", "component", "orientation"])) return null;
      if (value.orientation !== undefined && value.orientation !== "horizontal" && value.orientation !== "vertical") return null;
      return { id, component, ...(value.orientation !== undefined ? { orientation: value.orientation } : {}) };
    }
    case "EmptyState": {
      if (!keys(value, ["id", "component", "title", "description", "capabilityAccent", "action"])) return null;
      if (!dynamicString(value.title, 200)) return null;
      if (value.description !== undefined && !dynamicString(value.description, 400)) return null;
      if (value.capabilityAccent !== undefined && !isA2uiCapabilityAccent(value.capabilityAccent)) return null;
      const action = value.action !== undefined ? parseActionItem(value.action) : undefined;
      if (value.action !== undefined && !action) return null;
      return {
        id,
        component,
        title: value.title,
        ...(value.description !== undefined ? { description: value.description } : {}),
        ...(value.capabilityAccent !== undefined ? { capabilityAccent: value.capabilityAccent } : {}),
        ...(action ? { action } : {}),
      };
    }
    case "DialogSurface":
    case "DrawerSurface": {
      if (!keys(value, ["id", "component", "triggerLabel", "title", "description", "children"])) return null;
      const children = parseChildren(value.children);
      if (!children || !boundedString(value.triggerLabel, 80) || !dynamicString(value.title, 200)) return null;
      if (value.description !== undefined && !dynamicString(value.description, 400)) return null;
      return {
        id,
        component,
        triggerLabel: value.triggerLabel,
        title: value.title,
        ...(value.description !== undefined ? { description: value.description } : {}),
        children,
      };
    }
    case "SheetSurface": {
      if (!keys(value, ["id", "component", "triggerLabel", "title", "description", "side", "children"])) return null;
      const children = parseChildren(value.children);
      if (!children || !boundedString(value.triggerLabel, 80) || !dynamicString(value.title, 200)) return null;
      if (value.description !== undefined && !dynamicString(value.description, 400)) return null;
      if (value.side !== undefined && value.side !== "right" && value.side !== "bottom" && value.side !== "left" && value.side !== "top") return null;
      return {
        id,
        component,
        triggerLabel: value.triggerLabel,
        title: value.title,
        ...(value.description !== undefined ? { description: value.description } : {}),
        ...(value.side !== undefined ? { side: value.side } : {}),
        children,
      };
    }
    case "AlertDialogSurface": {
      if (!keys(value, ["id", "component", "triggerLabel", "title", "description", "confirmLabel", "cancelLabel", "confirmIntent", "destructive"])) return null;
      if (
        !boundedString(value.triggerLabel, 80) ||
        !dynamicString(value.title, 200) ||
        !dynamicString(value.description, 400) ||
        !boundedString(value.confirmLabel, 80) ||
        typeof value.confirmIntent !== "string" ||
        !INTENT_RE.test(value.confirmIntent)
      ) {
        return null;
      }
      if (value.cancelLabel !== undefined && !boundedString(value.cancelLabel, 80)) return null;
      if (value.destructive !== undefined && typeof value.destructive !== "boolean") return null;
      return {
        id,
        component,
        triggerLabel: value.triggerLabel,
        title: value.title,
        description: value.description,
        confirmLabel: value.confirmLabel,
        ...(value.cancelLabel !== undefined ? { cancelLabel: value.cancelLabel } : {}),
        confirmIntent: value.confirmIntent,
        ...(value.destructive !== undefined ? { destructive: value.destructive } : {}),
      };
    }
    case "PopoverSurface": {
      if (!keys(value, ["id", "component", "triggerLabel", "children"])) return null;
      const children = parseChildren(value.children);
      if (!children || !boundedString(value.triggerLabel, 80)) return null;
      return { id, component, triggerLabel: value.triggerLabel, children };
    }
    case "HoverCardSurface": {
      if (!keys(value, ["id", "component", "triggerLabel", "title", "description", "meta"])) return null;
      if (!boundedString(value.triggerLabel, 80) || !dynamicString(value.title, 200)) return null;
      if (value.description !== undefined && !dynamicString(value.description, 400)) return null;
      if (value.meta !== undefined && !dynamicString(value.meta, 200)) return null;
      return {
        id,
        component,
        triggerLabel: value.triggerLabel,
        title: value.title,
        ...(value.description !== undefined ? { description: value.description } : {}),
        ...(value.meta !== undefined ? { meta: value.meta } : {}),
      };
    }
    case "DropdownMenuControl": {
      if (!keys(value, ["id", "component", "triggerLabel", "items"])) return null;
      const items = parseActionList(value.items, 1, 12);
      if (!items || !boundedString(value.triggerLabel, 80)) return null;
      return { id, component, triggerLabel: value.triggerLabel, items };
    }
    case "CommandSurface": {
      if (!keys(value, ["id", "component", "placeholder", "emptyLabel", "items"])) return null;
      const items = parseActionList(value.items, 1, 30);
      if (!items) return null;
      if (value.placeholder !== undefined && !boundedString(value.placeholder, 120)) return null;
      if (value.emptyLabel !== undefined && !boundedString(value.emptyLabel, 120)) return null;
      return {
        id,
        component,
        ...(value.placeholder !== undefined ? { placeholder: value.placeholder } : {}),
        ...(value.emptyLabel !== undefined ? { emptyLabel: value.emptyLabel } : {}),
        items,
      };
    }
    case "TextBlock": {
      if (!keys(value, ["id", "component", "text", "emphasis", "semanticRole"])) return null;
      if (!dynamicString(value.text)) return null;
      if (
        value.emphasis !== undefined &&
        value.emphasis !== "title" &&
        value.emphasis !== "body" &&
        value.emphasis !== "muted" &&
        value.emphasis !== "code"
      ) {
        return null;
      }
      if (value.semanticRole !== undefined && !isA2uiSemanticRole(value.semanticRole)) return null;
      return {
        id,
        component,
        text: value.text,
        ...(value.emphasis !== undefined ? { emphasis: value.emphasis } : {}),
        ...(value.semanticRole !== undefined ? { semanticRole: value.semanticRole } : {}),
      };
    }
    case "KeyValueList": {
      if (!keys(value, ["id", "component", "title", "rows"])) return null;
      if (value.title !== undefined && !dynamicString(value.title, 120)) return null;
      if (!Array.isArray(value.rows) || value.rows.length < 1 || value.rows.length > 24) return null;
      const rows: A2uiKeyValueRow[] = [];
      for (const row of value.rows) {
        if (!record(row) || !keys(row, ["label", "value", "description", "semanticRole"])) return null;
        if (!boundedString(row.label, 80) || !dynamicString(row.value, 400)) return null;
        if (row.description !== undefined && !dynamicString(row.description, 300)) return null;
        if (row.semanticRole !== undefined && !isA2uiSemanticRole(row.semanticRole)) return null;
        rows.push({
          label: row.label,
          value: row.value,
          ...(row.description !== undefined ? { description: row.description } : {}),
          ...(row.semanticRole !== undefined ? { semanticRole: row.semanticRole } : {}),
        });
      }
      return { id, component, ...(value.title !== undefined ? { title: value.title } : {}), rows };
    }
    case "PersonBadge": {
      if (!keys(value, ["id", "component", "name", "subtitle", "initials", "roleLabel", "semanticRole"])) return null;
      if (!dynamicString(value.name, 120)) return null;
      if (value.subtitle !== undefined && !dynamicString(value.subtitle, 200)) return null;
      if (value.initials !== undefined && !boundedString(value.initials, 3)) return null;
      if (value.roleLabel !== undefined && !boundedString(value.roleLabel, 40)) return null;
      if (value.semanticRole !== undefined && !isA2uiSemanticRole(value.semanticRole)) return null;
      return {
        id,
        component,
        name: value.name,
        ...(value.subtitle !== undefined ? { subtitle: value.subtitle } : {}),
        ...(value.initials !== undefined ? { initials: value.initials } : {}),
        ...(value.roleLabel !== undefined ? { roleLabel: value.roleLabel } : {}),
        ...(value.semanticRole !== undefined ? { semanticRole: value.semanticRole } : {}),
      };
    }
    case "StatusBadge": {
      if (!keys(value, ["id", "component", "label", "semanticRole"])) return null;
      if (!dynamicString(value.label, 80)) return null;
      if (value.semanticRole !== undefined && !isA2uiSemanticRole(value.semanticRole)) return null;
      return { id, component, label: value.label, ...(value.semanticRole !== undefined ? { semanticRole: value.semanticRole } : {}) };
    }
    case "AlertBanner": {
      if (!keys(value, ["id", "component", "title", "description", "semanticRole"])) return null;
      if (!dynamicString(value.title, 200)) return null;
      if (value.description !== undefined && !dynamicString(value.description, 500)) return null;
      if (value.semanticRole !== undefined && !isA2uiSemanticRole(value.semanticRole)) return null;
      return {
        id,
        component,
        title: value.title,
        ...(value.description !== undefined ? { description: value.description } : {}),
        ...(value.semanticRole !== undefined ? { semanticRole: value.semanticRole } : {}),
      };
    }
    case "CitationList": {
      if (!keys(value, ["id", "component", "items"])) return null;
      if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > 12) return null;
      const items: A2uiCitationItem[] = [];
      for (const item of value.items) {
        if (!record(item) || !keys(item, ["label", "detail", "domain"])) return null;
        if (!boundedString(item.label, 80)) return null;
        if (item.detail !== undefined && !boundedString(item.detail, 200)) return null;
        if (item.domain !== undefined && !boundedString(item.domain, 80)) return null;
        items.push({
          label: item.label,
          ...(item.detail !== undefined ? { detail: item.detail } : {}),
          ...(item.domain !== undefined ? { domain: item.domain } : {}),
        });
      }
      return { id, component, items };
    }
    case "BreadcrumbTrail": {
      if (!keys(value, ["id", "component", "items"])) return null;
      if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > 6) return null;
      if (!value.items.every((item) => boundedString(item, 60))) return null;
      return { id, component, items: [...value.items] };
    }
    case "ProgressBar": {
      if (!keys(value, ["id", "component", "label", "value", "detail"])) return null;
      if (typeof value.value !== "number" || !Number.isFinite(value.value) || value.value < 0 || value.value > 100) return null;
      if (value.label !== undefined && !dynamicString(value.label, 120)) return null;
      if (value.detail !== undefined && !dynamicString(value.detail, 120)) return null;
      return {
        id,
        component,
        value: value.value,
        ...(value.label !== undefined ? { label: value.label } : {}),
        ...(value.detail !== undefined ? { detail: value.detail } : {}),
      };
    }
    case "StepTracker": {
      if (!keys(value, ["id", "component", "steps"])) return null;
      if (!Array.isArray(value.steps) || value.steps.length < 2 || value.steps.length > 8) return null;
      const steps: A2uiStepItem[] = [];
      for (const step of value.steps) {
        if (!record(step) || !keys(step, ["label", "status"])) return null;
        if (!boundedString(step.label, 60)) return null;
        if (step.status !== "pending" && step.status !== "active" && step.status !== "completed" && step.status !== "attention") return null;
        steps.push({ label: step.label, status: step.status });
      }
      return { id, component, steps };
    }
    case "SkeletonPlaceholder": {
      if (!keys(value, ["id", "component", "lines"])) return null;
      if (value.lines !== undefined && (typeof value.lines !== "number" || !Number.isInteger(value.lines) || value.lines < 1 || value.lines > 6)) return null;
      return { id, component, ...(value.lines !== undefined ? { lines: value.lines } : {}) };
    }
    case "SpinnerIndicator": {
      if (!keys(value, ["id", "component", "label"])) return null;
      if (value.label !== undefined && !dynamicString(value.label, 120)) return null;
      return { id, component, ...(value.label !== undefined ? { label: value.label } : {}) };
    }
    case "KbdHint": {
      if (!keys(value, ["id", "component", "keys", "label"])) return null;
      if (!Array.isArray(value.keys) || value.keys.length < 1 || value.keys.length > 4) return null;
      if (!value.keys.every((item) => boundedString(item, 16))) return null;
      if (value.label !== undefined && !dynamicString(value.label, 120)) return null;
      return { id, component, keys: [...value.keys], ...(value.label !== undefined ? { label: value.label } : {}) };
    }
    case "TooltipHint": {
      if (!keys(value, ["id", "component", "label", "content"])) return null;
      if (!dynamicString(value.label, 120) || !dynamicString(value.content, 300)) return null;
      return { id, component, label: value.label, content: value.content };
    }
    case "MetricStrip": {
      if (!keys(value, ["id", "component", "items"])) return null;
      if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > 4) return null;
      const items: A2uiMetricItem[] = [];
      for (const item of value.items) {
        if (!record(item) || !keys(item, ["label", "value", "delta", "semanticRole"])) return null;
        if (!boundedString(item.label, 60) || !dynamicString(item.value, 80)) return null;
        if (item.delta !== undefined && !dynamicString(item.delta, 60)) return null;
        if (item.semanticRole !== undefined && !isA2uiSemanticRole(item.semanticRole)) return null;
        items.push({
          label: item.label,
          value: item.value,
          ...(item.delta !== undefined ? { delta: item.delta } : {}),
          ...(item.semanticRole !== undefined ? { semanticRole: item.semanticRole } : {}),
        });
      }
      return { id, component, items };
    }
    case "DataTable": {
      if (!keys(value, ["id", "component", "label", "columns", "rows", "previewRows"])) return null;
      if (!boundedString(value.label, 80)) return null;
      if (!Array.isArray(value.columns) || value.columns.length < 1 || value.columns.length > 8) return null;
      if (!value.columns.every((column) => boundedString(column, 80))) return null;
      const previewRows = value.previewRows;
      if (previewRows !== undefined && (typeof previewRows !== "number" || !Number.isInteger(previewRows) || previewRows < 1 || previewRows > 20)) return null;
      const rows = binding(value.rows) ? value.rows : a2uiTableRows(value.rows, value.columns.length);
      if (!rows) return null;
      return { id, component, label: value.label, columns: [...value.columns], rows, ...(previewRows === undefined ? {} : { previewRows }) };
    }
    case "PaginationBar": {
      if (!keys(value, ["id", "component", "page", "totalPages", "intentPrefix"])) return null;
      if (typeof value.page !== "number" || !Number.isInteger(value.page) || value.page < 1 || value.page > 999) return null;
      if (typeof value.totalPages !== "number" || !Number.isInteger(value.totalPages) || value.totalPages < 1 || value.totalPages > 999) return null;
      if (value.intentPrefix !== undefined && (typeof value.intentPrefix !== "string" || !INTENT_RE.test(value.intentPrefix))) return null;
      return {
        id,
        component,
        page: value.page,
        totalPages: value.totalPages,
        ...(value.intentPrefix !== undefined ? { intentPrefix: value.intentPrefix } : {}),
      };
    }
    case "AllocationBar": {
      if (!keys(value, ["id", "component", "label", "items"])) return null;
      if (value.label !== undefined && !dynamicString(value.label, 120)) return null;
      const items = binding(value.items) ? value.items : parseAllocationItems(value.items);
      if (!items) return null;
      return { id, component, ...(value.label !== undefined ? { label: value.label } : {}), items };
    }
    case "TimeSeriesChart": {
      if (!keys(value, ["id", "component", "label", "unit", "delayed", "points"])) return null;
      if (!dynamicString(value.label, 120)) return null;
      if (value.unit !== undefined && !boundedString(value.unit, 16)) return null;
      if (value.delayed !== undefined && typeof value.delayed !== "boolean") return null;
      const points = binding(value.points) ? value.points : parseChartPoints(value.points, 2, 200);
      if (!points) return null;
      return {
        id,
        component,
        label: value.label,
        ...(value.unit !== undefined ? { unit: value.unit } : {}),
        ...(value.delayed !== undefined ? { delayed: value.delayed } : {}),
        points,
      };
    }
    case "BarChart": {
      if (!keys(value, ["id", "component", "label", "unit", "bars"])) return null;
      if (!dynamicString(value.label, 120)) return null;
      if (value.unit !== undefined && !boundedString(value.unit, 16)) return null;
      const bars = binding(value.bars) ? value.bars : parseChartPoints(value.bars, 1, 24);
      if (!bars) return null;
      return { id, component, label: value.label, ...(value.unit !== undefined ? { unit: value.unit } : {}), bars };
    }
    case "LivePreviewFrame": {
      if (!keys(value, ["id", "component", "taskId", "title", "origin", "phase", "statusText", "openIntent", "haltIntent", "resumeIntent"])) return null;
      if (!dynamicString(value.title, 160)) return null;
      if (value.phase !== "running" && value.phase !== "needs_owner" && value.phase !== "halted" && value.phase !== "completed") return null;
      if (value.taskId !== undefined && !boundedString(value.taskId, 100)) return null;
      if (value.origin !== undefined && !boundedString(value.origin, 160)) return null;
      if (value.statusText !== undefined && !dynamicString(value.statusText, 240)) return null;
      for (const intentKey of ["openIntent", "haltIntent", "resumeIntent"] as const) {
        const v = value[intentKey];
        if (v !== undefined && (typeof v !== "string" || !INTENT_RE.test(v))) return null;
      }
      return {
        id,
        component,
        ...(value.taskId !== undefined ? { taskId: value.taskId } : {}),
        title: value.title,
        ...(value.origin !== undefined ? { origin: value.origin } : {}),
        phase: value.phase,
        ...(value.statusText !== undefined ? { statusText: value.statusText } : {}),
        ...(typeof value.openIntent === "string" ? { openIntent: value.openIntent } : {}),
        ...(typeof value.haltIntent === "string" ? { haltIntent: value.haltIntent } : {}),
        ...(typeof value.resumeIntent === "string" ? { resumeIntent: value.resumeIntent } : {}),
      };
    }
    case "DocumentPreviewTile": {
      if (!keys(value, ["id", "component", "fileName", "subtitle", "badge", "institutionBadge", "previewIntent"])) return null;
      if (!dynamicString(value.fileName, 200)) return null;
      if (value.subtitle !== undefined && !dynamicString(value.subtitle, 240)) return null;
      if (value.badge !== undefined && !boundedString(value.badge, 40)) return null;
      const inst = value.institutionBadge !== undefined ? parseInstitutionBadge(value.institutionBadge) : undefined;
      if (value.institutionBadge !== undefined && !inst) return null;
      if (value.previewIntent !== undefined && (typeof value.previewIntent !== "string" || !INTENT_RE.test(value.previewIntent))) return null;
      return {
        id,
        component,
        fileName: value.fileName,
        ...(value.subtitle !== undefined ? { subtitle: value.subtitle } : {}),
        ...(value.badge !== undefined ? { badge: value.badge } : {}),
        ...(inst ? { institutionBadge: inst } : {}),
        ...(typeof value.previewIntent === "string" ? { previewIntent: value.previewIntent } : {}),
      };
    }
    case "ActionRow": {
      if (!keys(value, ["id", "component", "actions", "align"])) return null;
      const actions = parseActionList(value.actions, 1, 4);
      if (!actions) return null;
      if (value.align !== undefined && value.align !== "start" && value.align !== "end" && value.align !== "between") return null;
      return { id, component, actions, ...(value.align !== undefined ? { align: value.align } : {}) };
    }
    case "ButtonGroupRow": {
      if (!keys(value, ["id", "component", "actions"])) return null;
      const actions = parseActionList(value.actions, 2, 4);
      if (!actions) return null;
      return { id, component, actions };
    }
    case "FollowUpChips": {
      if (!keys(value, ["id", "component", "chips"])) return null;
      if (!Array.isArray(value.chips) || value.chips.length < 1 || value.chips.length > 6) return null;
      const chips: A2uiFollowUpChip[] = [];
      for (const chip of value.chips) {
        if (!record(chip) || !keys(chip, ["label", "prompt"])) return null;
        if (!boundedString(chip.label, 80) || !boundedString(chip.prompt, 240)) return null;
        chips.push({ label: chip.label, prompt: chip.prompt });
      }
      return { id, component, chips };
    }
    case "SegmentedFilter": {
      if (!keys(value, ["id", "component", "fieldName", "label", "options", "defaultValue"])) return null;
      const options = parseOptionList(value.options, 2, 5);
      if (!options || !boundedString(value.fieldName, 64)) return null;
      if (value.label !== undefined && !dynamicString(value.label, 120)) return null;
      if (value.defaultValue !== undefined && !boundedString(value.defaultValue, 80)) return null;
      return {
        id,
        component,
        fieldName: value.fieldName,
        ...(value.label !== undefined ? { label: value.label } : {}),
        options,
        ...(value.defaultValue !== undefined ? { defaultValue: value.defaultValue } : {}),
      };
    }
    case "TextField": {
      if (!keys(value, ["id", "component", "fieldName", "label", "placeholder", "description", "defaultValue", "multiline", "required"])) return null;
      if (!boundedString(value.fieldName, 64) || !dynamicString(value.label, 120)) return null;
      if (value.placeholder !== undefined && !boundedString(value.placeholder, 120)) return null;
      if (value.description !== undefined && !dynamicString(value.description, 240)) return null;
      if (value.defaultValue !== undefined && (typeof value.defaultValue !== "string" || value.defaultValue.length > 1000)) return null;
      if (value.multiline !== undefined && typeof value.multiline !== "boolean") return null;
      if (value.required !== undefined && typeof value.required !== "boolean") return null;
      return {
        id,
        component,
        fieldName: value.fieldName,
        label: value.label,
        ...(value.placeholder !== undefined ? { placeholder: value.placeholder } : {}),
        ...(value.description !== undefined ? { description: value.description } : {}),
        ...(value.defaultValue !== undefined ? { defaultValue: value.defaultValue } : {}),
        ...(value.multiline !== undefined ? { multiline: value.multiline } : {}),
        ...(value.required !== undefined ? { required: value.required } : {}),
      };
    }
    case "SelectField":
    case "ComboboxField": {
      if (!keys(value, ["id", "component", "fieldName", "label", "placeholder", "options", "defaultValue"])) return null;
      const options = parseOptionList(value.options, 1, component === "ComboboxField" ? 30 : 20);
      if (!options || !boundedString(value.fieldName, 64) || !dynamicString(value.label, 120)) return null;
      if (value.placeholder !== undefined && !boundedString(value.placeholder, 80)) return null;
      if (value.defaultValue !== undefined && !boundedString(value.defaultValue, 80)) return null;
      return {
        id,
        component,
        fieldName: value.fieldName,
        label: value.label,
        ...(value.placeholder !== undefined ? { placeholder: value.placeholder } : {}),
        options,
        ...(value.defaultValue !== undefined ? { defaultValue: value.defaultValue } : {}),
      };
    }
    case "DateRangeField": {
      if (!keys(value, ["id", "component", "fieldName", "label", "defaultStart", "defaultEnd"])) return null;
      if (!boundedString(value.fieldName, 64) || !dynamicString(value.label, 120)) return null;
      if (value.defaultStart !== undefined && (typeof value.defaultStart !== "string" || !ISO_DATE_RE.test(value.defaultStart))) return null;
      if (value.defaultEnd !== undefined && (typeof value.defaultEnd !== "string" || !ISO_DATE_RE.test(value.defaultEnd))) return null;
      return {
        id,
        component,
        fieldName: value.fieldName,
        label: value.label,
        ...(typeof value.defaultStart === "string" ? { defaultStart: value.defaultStart } : {}),
        ...(typeof value.defaultEnd === "string" ? { defaultEnd: value.defaultEnd } : {}),
      };
    }
    case "CurrencyField": {
      if (!keys(value, ["id", "component", "fieldName", "label", "description", "currency", "defaultAmount", "min", "max"])) return null;
      if (!boundedString(value.fieldName, 64) || !dynamicString(value.label, 120)) return null;
      if (value.description !== undefined && !dynamicString(value.description, 240)) return null;
      if (value.currency !== undefined && (typeof value.currency !== "string" || !/^[A-Z]{3}$/.test(value.currency))) return null;
      for (const n of ["defaultAmount", "min", "max"] as const) {
        const v = value[n];
        if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 100000)) return null;
      }
      return {
        id,
        component,
        fieldName: value.fieldName,
        label: value.label,
        ...(value.description !== undefined ? { description: value.description } : {}),
        ...(typeof value.currency === "string" ? { currency: value.currency } : {}),
        ...(typeof value.defaultAmount === "number" ? { defaultAmount: value.defaultAmount } : {}),
        ...(typeof value.min === "number" ? { min: value.min } : {}),
        ...(typeof value.max === "number" ? { max: value.max } : {}),
      };
    }
    case "SliderField": {
      if (!keys(value, ["id", "component", "fieldName", "label", "min", "max", "step", "defaultValue", "unit"])) return null;
      if (!boundedString(value.fieldName, 64) || !dynamicString(value.label, 120)) return null;
      if (typeof value.min !== "number" || !Number.isFinite(value.min) || typeof value.max !== "number" || !Number.isFinite(value.max) || value.min >= value.max) return null;
      if (value.step !== undefined && (typeof value.step !== "number" || !Number.isFinite(value.step) || value.step <= 0)) return null;
      if (value.defaultValue !== undefined && (typeof value.defaultValue !== "number" || !Number.isFinite(value.defaultValue))) return null;
      if (value.unit !== undefined && !boundedString(value.unit, 16)) return null;
      return {
        id,
        component,
        fieldName: value.fieldName,
        label: value.label,
        min: value.min,
        max: value.max,
        ...(typeof value.step === "number" ? { step: value.step } : {}),
        ...(typeof value.defaultValue === "number" ? { defaultValue: value.defaultValue } : {}),
        ...(typeof value.unit === "string" ? { unit: value.unit } : {}),
      };
    }
    case "SwitchRow": {
      if (!keys(value, ["id", "component", "fieldName", "label", "description", "defaultChecked"])) return null;
      if (!boundedString(value.fieldName, 64) || !dynamicString(value.label, 120)) return null;
      if (value.description !== undefined && !dynamicString(value.description, 240)) return null;
      if (value.defaultChecked !== undefined && typeof value.defaultChecked !== "boolean") return null;
      return {
        id,
        component,
        fieldName: value.fieldName,
        label: value.label,
        ...(value.description !== undefined ? { description: value.description } : {}),
        ...(value.defaultChecked !== undefined ? { defaultChecked: value.defaultChecked } : {}),
      };
    }
    case "CheckboxGroup": {
      if (!keys(value, ["id", "component", "fieldName", "label", "options", "defaultValues"])) return null;
      const options = parseOptionList(value.options, 1, 20);
      if (!options || !boundedString(value.fieldName, 64) || !dynamicString(value.label, 120)) return null;
      if (value.defaultValues !== undefined && (!Array.isArray(value.defaultValues) || !value.defaultValues.every((item) => boundedString(item, 80)))) return null;
      return {
        id,
        component,
        fieldName: value.fieldName,
        label: value.label,
        options,
        ...(Array.isArray(value.defaultValues) ? { defaultValues: [...value.defaultValues] } : {}),
      };
    }
    case "RadioChoice": {
      if (!keys(value, ["id", "component", "fieldName", "label", "options", "defaultValue"])) return null;
      const options = parseOptionList(value.options, 2, 10);
      if (!options || !boundedString(value.fieldName, 64) || !dynamicString(value.label, 120)) return null;
      if (value.defaultValue !== undefined && !boundedString(value.defaultValue, 80)) return null;
      return {
        id,
        component,
        fieldName: value.fieldName,
        label: value.label,
        options,
        ...(value.defaultValue !== undefined ? { defaultValue: value.defaultValue } : {}),
      };
    }
    case "OtpField": {
      if (!keys(value, ["id", "component", "fieldName", "label", "secretRef", "length", "masked"])) return null;
      if (!boundedString(value.fieldName, 64) || !dynamicString(value.label, 120)) return null;
      if (typeof value.secretRef !== "string" || !SECRET_REF_RE.test(value.secretRef)) return null;
      if (value.length !== undefined && (typeof value.length !== "number" || !Number.isInteger(value.length) || value.length < 4 || value.length > 8)) return null;
      if (value.masked !== undefined && typeof value.masked !== "boolean") return null;
      return {
        id,
        component,
        fieldName: value.fieldName,
        label: value.label,
        secretRef: value.secretRef,
        ...(typeof value.length === "number" ? { length: value.length } : {}),
        ...(typeof value.masked === "boolean" ? { masked: value.masked } : {}),
      };
    }
    case "PasswordField": {
      if (!keys(value, ["id", "component", "fieldName", "label", "secretRef", "placeholder"])) return null;
      if (!boundedString(value.fieldName, 64) || !dynamicString(value.label, 120)) return null;
      if (typeof value.secretRef !== "string" || !SECRET_REF_RE.test(value.secretRef)) return null;
      if (value.placeholder !== undefined && !boundedString(value.placeholder, 120)) return null;
      return {
        id,
        component,
        fieldName: value.fieldName,
        label: value.label,
        secretRef: value.secretRef,
        ...(typeof value.placeholder === "string" ? { placeholder: value.placeholder } : {}),
      };
    }
    // Backward-compatible existing Finance catalog components
    case "PortfolioAllocation":
    case "PortfolioPerformance":
    case "PortfolioSources":
      return keys(value, ["id", "component", "snapshot"]) && binding(value.snapshot)
        ? { id, component, snapshot: value.snapshot }
        : null;
    case "FinanceShareProposal":
      return keys(value, ["id", "component", "audience"]) &&
        (value.audience === "connection" || value.audience === "verified_advisor" || value.audience === "received")
        ? { id, component, audience: value.audience }
        : null;
    case "FinancePortfolioUpload":
    case "FinanceTopGainers":
    case "FinancePlaidConnection":
      return id === "root" && keys(value, ["id", "component"]) ? { id, component } : null;
    case "MarketSnapshot":
      return id === "root" && keys(value, ["id", "component", "view"]) &&
        (value.view === "gainers" || value.view === "losers" || value.view === "movers")
        ? { id, component, view: value.view }
        : null;
    case "FinanceStockPreview":
      return id === "root" && keys(value, ["id", "component", "ticker"]) &&
        typeof value.ticker === "string" && /^[A-Z0-9][A-Z0-9.-]{0,15}$/.test(value.ticker)
        ? { id, component, ticker: value.ticker }
        : null;
    case "FinancePortfolioPicker":
      return id === "root" && keys(value, ["id", "component", "mode"]) &&
        (value.mode === "switch" || value.mode === "delete")
        ? { id, component, mode: value.mode }
        : null;
    case "SavedPortfolio": {
      const { section } = value;
      return id === "root" && keys(value, ["id", "component", "section"]) &&
        (section === "holdings" || section === "allocation" || section === "performance" || section === "sources")
        ? { id, component, section }
        : null;
    }
    case "PortfolioOptimizerSurface": {
      const { riskProfile } = value;
      return id === "root" && keys(value, ["id", "component", "riskProfile"]) &&
        (riskProfile === "conservative" || riskProfile === "balanced" || riskProfile === "growth")
        ? { id, component, riskProfile }
        : null;
    }
    case "FinanceStockDecision": {
      const { ticker, decision } = value;
      return id === "root" && keys(value, ["id", "component", "ticker", "decision"]) &&
        typeof ticker === "string" && /^[A-Z0-9][A-Z0-9.-]{0,15}$/.test(ticker) &&
        (decision === "BUY" || decision === "HOLD" || decision === "REDUCE")
        ? { id, component, ticker, decision }
        : null;
    }
    default:
      return null;
  }
}

function parseComponents(value: unknown, previous = new Map<string, A2uiComponent>()) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_COMPONENTS) return null;
  const next = new Map(previous);
  const incoming = new Set<string>();
  for (const item of value) {
    const component = parseComponent(item);
    if (!component || incoming.has(component.id)) return null;
    incoming.add(component.id);
    next.set(component.id, component);
  }
  return next.size <= MAX_COMPONENTS ? next : null;
}

function setAtPath(node: A2uiJson, tokens: readonly string[], value: A2uiJson): A2uiJson | undefined {
  const [key, ...remaining] = tokens;
  if (key === undefined) return value;
  const removing = remaining.length === 0 && value === null;
  if (Array.isArray(node)) {
    if (!/^(?:0|[1-9]\d*)$/.test(key)) return undefined;
    const index = Number(key);
    if (index >= node.length) return undefined;
    if (removing) return node.filter((_, itemIndex) => itemIndex !== index);
    const replacement = setAtPath(node[index]!, remaining, value);
    return replacement === undefined ? undefined : node.map((item, itemIndex) => (itemIndex === index ? replacement : item));
  }
  if (!record(node)) return undefined;
  const current = node as A2uiJsonObject;
  if (removing) return Object.fromEntries(Object.entries(current).filter(([name]) => name !== key));
  const replacement = setAtPath(current[key] ?? {}, remaining, value);
  return replacement === undefined ? undefined : { ...current, [key]: replacement };
}

/** Reduce Morphy-One A2UI v1.0 messages. Unsupported or invalid messages never alter state. */
export function applyA2uiMessage(state: A2uiSurfaces, message: unknown): A2uiSurfaces {
  if (!record(message) || message.version !== "1.0" || Object.keys(message).length !== 2) return state;
  const operation = Object.keys(message).find((key) => key !== "version");
  const payload = operation ? message[operation] : undefined;
  if (!record(payload) || !boundedString(payload.surfaceId, 100)) return state;
  const id = payload.surfaceId;
  const existing = state.get(id);
  switch (operation) {
    case "createSurface": {
      if (
        existing ||
        state.size >= MAX_SURFACES ||
        !keys(payload, ["surfaceId", "catalogId", "sendDataModel", "components", "dataModel"]) ||
        payload.catalogId !== ONE_A2UI_CATALOG ||
        (payload.sendDataModel !== undefined && payload.sendDataModel !== false)
      ) {
        return state;
      }
      const components = payload.components === undefined ? new Map<string, A2uiComponent>() : parseComponents(payload.components);
      const dataModel = payload.dataModel === undefined ? {} : payload.dataModel;
      if (!components || !record(dataModel) || !boundedJson(dataModel)) return state;
      return new Map(state).set(id, { components, dataModel });
    }
    case "updateComponents": {
      if (!existing || !keys(payload, ["surfaceId", "components"])) return state;
      const components = parseComponents(payload.components, new Map(existing.components));
      return components ? new Map(state).set(id, { ...existing, components }) : state;
    }
    case "updateDataModel": {
      if (!existing || !keys(payload, ["surfaceId", "path", "value"]) || !boundedJson(payload.value)) return state;
      const tokens = pointerTokens(payload.path);
      if (!tokens) return state;
      const dataModel = setAtPath(existing.dataModel, tokens, payload.value);
      return record(dataModel) && boundedJson(dataModel)
        ? new Map(state).set(id, { ...existing, dataModel })
        : state;
    }
    case "deleteSurface": {
      if (!existing || !keys(payload, ["surfaceId"])) return state;
      const next = new Map(state);
      next.delete(id);
      return next;
    }
    default:
      return state;
  }
}

/**
 * Transitions an interactive proposal surface into a settled state by removing
 * live ActionRow/ButtonGroupRow controls and appending a catalog-valid StatusBadge.
 */
export function settleA2uiProposalSurface(
  surface: A2uiSurface,
  statusLabel: string,
  semanticRole: A2uiSemanticRole = "neutral",
): A2uiSurface {
  const cleanLabel = statusLabel.trim().slice(0, 80) || "Updated";
  const removedActionIds = new Set<string>();
  for (const [compId, comp] of surface.components.entries()) {
    if (comp.component === "ActionRow" || comp.component === "ButtonGroupRow") {
      removedActionIds.add(compId);
    }
  }
  const nextComponents = new Map<string, A2uiComponent>();
  let settledBadgeId = "settled_status";
  while (surface.components.has(settledBadgeId) && surface.components.get(settledBadgeId)?.component !== "StatusBadge") {
    settledBadgeId = `${settledBadgeId}_item`;
  }
  for (const [compId, comp] of surface.components.entries()) {
    if (removedActionIds.has(compId)) continue;
    if ("children" in comp && Array.isArray(comp.children)) {
      const filteredChildren = comp.children.filter((childId) => !removedActionIds.has(childId));
      const updatedChildren =
        compId === "root" && !filteredChildren.includes(settledBadgeId)
          ? [...filteredChildren, settledBadgeId]
          : filteredChildren;
      nextComponents.set(compId, { ...comp, children: updatedChildren });
    } else {
      nextComponents.set(compId, comp);
    }
  }
  nextComponents.set(settledBadgeId, {
    id: settledBadgeId,
    component: "StatusBadge",
    label: cleanLabel,
    semanticRole,
  });
  return {
    components: nextComponents,
    dataModel: {
      ...surface.dataModel,
      settledStatus: cleanLabel,
    },
  };
}
