"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { A2uiCatalogMatrixSpecimen } from "./a2ui-catalog-matrix-specimen";
import { CoreLabSpecimens } from "./core-lab-specimens";
import { HoldingsSurfaceSpecimen } from "./holdings-surface-specimen";
import {
  ArrowUpRight,
  Cloud,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Upload,
} from "@/components/icons";
import {
  AppPageContentRegion,
  AppPageHeaderRegion,
  AppPageShell,
} from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { AgentMarkdown } from "@/components/agent/agent-markdown";
import {
  OneStreamEventCard,
  type OneStreamEventItem,
} from "@/components/agent/specialist-directive-card";
import { SharedWithYouCardView } from "@/components/agent/consent/shared-with-you-card-view";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

type PreviewFrameWidth = "full" | "drawer" | "mobile";
type PreviewSurfaceTheme = "system" | "light" | "dark";
type PreviewAccentMode = "blue" | "gold";

const SAMPLE_HOLDINGS_MARKDOWN = `### Shared Brokerage Holdings · Kushal Trivedi

| Ticker | Holding | Shares | Price | Market Value | Day |
| :--- | :--- | ---: | ---: | ---: | ---: |
| NVDA | NVIDIA Corp. | 185 | $142.80 | $26,418.00 | +2.14% |
| AAPL | Apple Inc. | 110 | $229.40 | $25,234.00 | +0.68% |
| VOO | Vanguard S&P 500 ETF | 42 | $549.25 | $23,068.50 | +0.41% |
| SPAXX | Fidelity Gov Money Market | 1,618.5 | $1.00 | $1,618.50 | 0.00% |

*Source: Plaid Investments live holdings projection · Decrypted on this device only.*`;

const STREAM_SPECIMENS: OneStreamEventItem[] = [
  {
    id: "spec-shared-portfolio",
    eventKind: "shared_access_unlocked",
    actorLabel: "Kushal Trivedi",
    headline: "Kushal Trivedi shared access",
    detail: "Financial · Investment Portfolio · 7 days · Decrypted on this device",
    href: "/one/consent?tab=active",
    status: "pending",
  },
  {
    id: "spec-settlement",
    eventKind: "commerce_settlement",
    actorLabel: "One",
    headline: "Payment settlement update",
    detail: "500 Hussh coins ($5.00) reserved for Kushal Trivedi · Portfolio",
    href: "/one/feed",
    status: "pending",
  },
  {
    id: "spec-connection",
    eventKind: "incoming_connection",
    actorLabel: "Ankit Kumar Singh",
    headline: "Ankit Kumar Singh wants to connect",
    detail: "Direct encrypted sharing · Ask first by default",
    href: "/one/connect",
    status: "pending",
  },
];

function SpecimenSection({
  eyebrow,
  title,
  description,
  children,
}: {
  eyebrow: string;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-3" data-testid={`storybook-section-${eyebrow.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`}>
      <div className="space-y-1">
        <p className="text-one-action uppercase text-[color:var(--app-secondary-label)]">
          {eyebrow}
        </p>
        <h2 className="text-one-heading text-foreground">
          {title}
        </h2>
        <p className="text-one-caption text-[color:var(--app-secondary-label)]">
          {description}
        </p>
      </div>
      {children}
    </section>
  );
}

/**
 * Scoped semantic CSS variables mirroring `:root` (light) and `.dark` in
 * `app/globals.css`, plus `colorScheme`, so Surface -> Light/Dark renders
 * accurate tokens regardless of the document `<html>` theme class.
 */
const LIGHT_SURFACE_VARS = {
  colorScheme: "light",
  "--background": "#f2f2f7",
  "--one-launcher-background": "#f3f3f7",
  "--foreground": "oklch(0.232 0.004 286.1)",
  "--card": "#ffffff",
  "--card-foreground": "oklch(0.232 0.004 286.1)",
  "--popover": "#ffffff",
  "--popover-foreground": "oklch(0.232 0.004 286.1)",
  "--primary": "oklch(0.232 0.004 286.1)",
  "--primary-foreground": "oklch(1 0 0)",
  "--secondary": "oklch(0.96 0.003 264)",
  "--secondary-foreground": "oklch(0.2 0.01 264)",
  "--muted": "oklch(0.96 0.003 264)",
  "--muted-foreground": "oklch(0.6 0.005 264)",
  "--accent": "var(--app-accent)",
  "--accent-foreground": "var(--app-accent-fg)",
  "--destructive": "oklch(0.446 0.162 26.9)",
  "--destructive-foreground": "oklch(1 0 0)",
  "--critical-solid": "oklch(0.446 0.162 26.9)",
  "--critical-foreground": "oklch(0.98 0 0)",
  "--critical-soft-bg": "oklch(0.95 0.03 26)",
  "--critical-soft-border": "oklch(0.73 0.12 26)",
  "--critical-soft-text": "oklch(0.48 0.16 26)",
  "--border": "oklch(0.92 0.004 264)",
  "--input": "oklch(0.87 0.006 264)",
  "--ring": "var(--app-accent-ring)",
  "--switch-on": "#34c759",
  "--switch-off": "#e9e9ea",
  "--switch-thumb": "#ffffff",
  "--app-screen-background": "#ffffff",
  "--app-grouped-background": "#f2f2f7",
  "--app-layout-surface": "#f2f2f7",
  "--app-primary-surface": "#ffffff",
  "--app-secondary-surface": "#f9f9fb",
  "--app-elevated-surface": "#ffffff",
  "--app-label": "#1d1d1f",
  "--app-secondary-label": "#6e6e73",
  "--app-section-label": "#6e6e73",
  "--app-tertiary-label": "#8e8e93",
  "--app-disabled-label": "#aeaeb2",
  "--app-quaternary-label": "#c7c7cc",
  "--app-separator": "rgba(15, 23, 42, 0.08)",
  "--app-opaque-separator": "#e6e6eb",
  "--app-neutral-fill": "rgba(15, 23, 42, 0.055)",
  "--app-neutral-fill-strong": "rgba(15, 23, 42, 0.095)",
  "--app-card-surface-data": "#f7f7fa",
  "--app-card-surface-compact": "#fcfcfd",
  "--app-card-surface-default": "#ffffff",
  "--app-card-surface-default-solid": "#ffffff",
  "--app-card-surface-surface": "#fbfbfd",
  "--app-card-surface-hero": "#ffffff",
  "--app-card-surface-sticky-header": "#f6f7fb",
  "--app-card-surface-sticky-header-solid": "#f6f7fb",
  "--app-card-border-standard": "rgba(15, 23, 42, 0.075)",
  "--app-card-border-strong": "rgba(15, 23, 42, 0.14)",
  "--app-card-specular": "rgba(255, 255, 255, 0.9)",
  "--app-border": "rgba(15, 23, 42, 0.075)",
  "--app-text-secondary": "#6e6e73",
  "--app-card-shadow-standard": "none",
  "--app-card-shadow-feature": "0 8px 24px rgba(15, 23, 42, 0.05)",
  "--app-list-row-surface": "color-mix(in srgb, #ffffff 90%, transparent)",
  "--app-segmented-track-surface": "rgba(15, 23, 42, 0.055)",
  "--app-segmented-active-surface": "#ffffff",
  "--app-segmented-active-foreground": "var(--app-accent)",
  "--app-segmented-active-border": "transparent",
  "--app-segmented-active-shadow": "0 1px 2px rgba(0, 0, 0, 0.1)",
  "--app-destructive": "#ff3b30",
  "--app-destructive-tint": "rgba(255, 59, 48, 0.1)",
  "--app-destructive-surface": "rgba(255, 59, 48, 0.18)",
  "--app-destructive-border": "rgba(255, 59, 48, 0.32)",
  "--app-destructive-deep": "#c31d13",
  "--app-destructive-bright": "#ff6961",
  "--app-destructive-fg": "#ffffff",
  "--app-success": "#34c759",
  "--app-success-tint": "rgba(52, 199, 89, 0.1)",
  "--app-success-surface": "rgba(52, 199, 89, 0.18)",
  "--app-success-border": "rgba(52, 199, 89, 0.32)",
  "--app-success-deep": "#137a35",
  "--app-success-bright": "#30d158",
  "--app-success-fg": "#1d1d1f",
  "--app-warning": "#ff9500",
  "--app-warning-tint": "rgba(255, 149, 0, 0.1)",
  "--app-warning-surface": "rgba(255, 149, 0, 0.18)",
  "--app-warning-border": "rgba(255, 149, 0, 0.32)",
  "--app-warning-deep": "#9a5b00",
  "--app-warning-bright": "#ff9f0a",
  "--app-warning-fg": "#1d1d1f",
  "--app-people": "#5856d6",
  "--app-people-tint": "rgba(88, 86, 214, 0.1)",
  "--app-people-surface": "rgba(88, 86, 214, 0.18)",
  "--app-people-border": "rgba(88, 86, 214, 0.32)",
  "--app-people-deep": "#4340b8",
  "--app-people-bright": "#a5a3ff",
  "--app-people-fg": "#ffffff",
  "--app-glass-surface": "rgba(255, 255, 255, 0.78)",
  "--app-glass-border": "rgba(60, 60, 67, 0.18)",
  "--app-shell-surface-bg": "rgba(255, 255, 255, 0.78)",
  "--app-shell-surface-bg-hover": "rgba(255, 255, 255, 0.9)",
  "--app-shell-surface-border": "rgba(60, 60, 67, 0.18)",
  "--app-shell-surface-foreground": "#111827",
  "--app-shell-surface-fill": "rgba(255, 255, 255, 0.78)",
  "--app-top-frost-tint": "color-mix(in srgb, #f2f2f7 78%, transparent)",
  "--app-top-frost-cushion-start": "color-mix(in srgb, #f2f2f7 94%, transparent)",
  "--app-top-frost-cushion-mid": "color-mix(in srgb, #f2f2f7 62%, transparent)",
  "--text-primary": "#1d1d1f",
  "--text-secondary": "#6e6e73",
  "--text-tertiary": "#8e8e93",
  "--text-disabled": "#aeaeb2",
  "--foundation-ink": "#1d1d1f",
  "--foundation-dim": "#86868b",
  "--foundation-off": "#f5f5f7",
  "--foundation-surface": "#ffffff",
  "--foundation-hairline": "#e5e5ea",
  "--ios-account-screen-background": "#f2f2f7",
  "--ios-account-card-background": "#ffffff",
  "--ios-account-label": "#1d1d1f",
  "--ios-account-secondary-label": "oklch(0.6 0.005 264)",
  "--ios-account-tertiary-label": "#aeaeb2",
  "--ios-account-separator": "rgba(15, 23, 42, 0.075)",
  "--ios-account-icon-tile-background": "rgba(120, 120, 128, 0.12)",
  "--ios-account-service-icon-tile-background": "#1c1c1e",
  "--ios-account-nav-material-background": "rgba(255, 255, 255, 0.84)",
  "--ios-account-nav-material-border": "rgba(60, 60, 67, 0.18)",
  "--ambient-chrome-top-bg": "#ffffff",
  "--ambient-chrome-top-fg": "#1d1d1f",
  "--ambient-chrome-bottom-bg": "#ffffff",
  "--ambient-chrome-bottom-fg": "#1d1d1f",
  "--one-chat-bubble": "#ebebee",
  "--one-chat-raised": "#ffffff",
  "--agent-md-surface": "#ffffff",
  "--agent-md-well": "#f4f4f7",
  "--agent-md-rule": "rgba(15, 23, 42, 0.12)",
  "--agent-md-rule-strong": "rgba(15, 23, 42, 0.28)",
  "--agent-md-muted": "rgba(29, 29, 31, 0.62)",
  "--agent-md-quote": "rgba(29, 29, 31, 0.8)",
} as CSSProperties;

/**
 * Overrides Tailwind `dark:*` utilities and `.dark` `!important` chrome rules
 * inside the storybook's explicit Light preview when `<html class="dark">` is
 * active, keeping Specimens 05, 09, 12, and 14 true-to-token without touching
 * `app/globals.css`.
 */
const LIGHT_SURFACE_OVERRIDE_CSS = `
html.dark [data-storybook-surface="light"] .agent-markdown,
[data-storybook-surface="light"] .agent-markdown {
  --agent-md-surface: #ffffff;
  --agent-md-well: #f4f4f7;
  --agent-md-rule: rgba(15, 23, 42, 0.12);
  --agent-md-rule-strong: rgba(15, 23, 42, 0.28);
  --agent-md-muted: rgba(29, 29, 31, 0.62);
  --agent-md-quote: rgba(29, 29, 31, 0.8);
  --agent-md-link: color-mix(in oklab, var(--app-accent-deep) 76%, black);
  --agent-md-link-rule: color-mix(in oklab, var(--agent-md-link) 35%, transparent);
  --agent-md-tok-keyword: #5b21b6;
  --agent-md-tok-string: #065f46;
  --agent-md-tok-comment: #525b6b;
  --agent-md-tok-number: #9a3412;
  --agent-md-tok-function: #1d4ed8;
  --agent-md-tok-type: #115e59;
  --agent-md-tok-property: #9d174d;
  --agent-md-tok-operator: #374151;
  --agent-md-tok-punctuation: #4b5563;
  --agent-md-tok-tag: #1d4ed8;
  --agent-md-tok-attr: #9d174d;
  --agent-md-tok-variable: #7c2d12;
  --agent-md-callout-note-bg: color-mix(in oklab, var(--app-accent) 7%, #ffffff);
  --agent-md-callout-note-border: color-mix(in oklab, var(--app-accent) 26%, transparent);
  --agent-md-callout-note-ink: var(--agent-md-link);
  --agent-md-callout-tip-bg: rgba(16, 185, 129, 0.08);
  --agent-md-callout-tip-border: rgba(5, 150, 105, 0.28);
  --agent-md-callout-tip-ink: #065f46;
  --agent-md-callout-important-bg: rgba(124, 58, 237, 0.07);
  --agent-md-callout-important-border: rgba(109, 40, 217, 0.26);
  --agent-md-callout-important-ink: #5b21b6;
  --agent-md-callout-warning-bg: rgba(217, 119, 6, 0.09);
  --agent-md-callout-warning-border: rgba(180, 83, 9, 0.28);
  --agent-md-callout-warning-ink: #92400e;
  --agent-md-callout-caution-bg: rgba(220, 38, 38, 0.08);
  --agent-md-callout-caution-border: rgba(185, 28, 28, 0.28);
  --agent-md-callout-caution-ink: #991b1b;
}

html.dark [data-storybook-surface="light"] .agent-markdown h3,
[data-storybook-surface="light"] .agent-markdown h3 {
  color: var(--app-accent-deep) !important;
}

html.dark [data-storybook-surface="light"] .agent-markdown blockquote,
[data-storybook-surface="light"] .agent-markdown blockquote {
  background-color: color-mix(in srgb, var(--app-accent-tint) 55%, transparent) !important;
}

html.dark [data-storybook-surface="light"] [data-agent-table-scroll],
[data-storybook-surface="light"] [data-agent-table-scroll] {
  background: rgba(255, 255, 255, 0.96) !important;
  box-shadow: 0 2px 10px -6px rgba(15, 23, 42, 0.08) !important;
}

html.dark [data-storybook-surface="light"] .agent-md-table,
[data-storybook-surface="light"] .agent-md-table {
  color: #1d1d1f !important;
}

html.dark [data-storybook-surface="light"] .agent-md-table thead th,
html.dark [data-storybook-surface="light"] .agent-md-table thead tr > :first-child,
[data-storybook-surface="light"] .agent-md-table thead th,
[data-storybook-surface="light"] .agent-md-table thead tr > :first-child {
  background: color-mix(in srgb, var(--app-accent) 7%, #f4f4f7) !important;
  color: rgba(29, 29, 31, 0.68) !important;
}

html.dark [data-storybook-surface="light"] .agent-md-table tbody td,
html.dark [data-storybook-surface="light"] .agent-md-table tbody tr > :first-child,
[data-storybook-surface="light"] .agent-md-table tbody td,
[data-storybook-surface="light"] .agent-md-table tbody tr > :first-child {
  background: #ffffff !important;
  color: #1d1d1f !important;
}

html.dark [data-storybook-surface="light"] .agent-md-table tbody tr:hover td,
html.dark [data-storybook-surface="light"] .agent-md-table tbody tr:hover > :first-child,
[data-storybook-surface="light"] .agent-md-table tbody tr:hover td,
[data-storybook-surface="light"] .agent-md-table tbody tr:hover > :first-child {
  background: color-mix(in srgb, var(--app-accent) 5%, #ffffff) !important;
}

html.dark [data-storybook-surface="light"] [data-agent-code-block],
[data-storybook-surface="light"] [data-agent-code-block] {
  background: #f4f4f7 !important;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.04) !important;
}

html.dark [data-storybook-surface="light"] [data-agent-code-block] > div:first-child,
[data-storybook-surface="light"] [data-agent-code-block] > div:first-child {
  background: color-mix(in srgb, var(--app-accent) 4%, #f4f4f7) !important;
}

html.dark [data-storybook-surface="light"] [data-agent-details],
[data-storybook-surface="light"] [data-agent-details] {
  background: rgba(244, 244, 247, 0.6) !important;
}

html.dark [data-storybook-surface="light"] [data-testid="agent-chat-model-connection"],
[data-storybook-surface="light"] [data-testid="agent-chat-model-connection"] {
  background: rgba(255, 255, 255, 0.88) !important;
  border-color: rgba(60, 60, 67, 0.18) !important;
  color: rgba(29, 29, 31, 0.9) !important;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.06) !important;
}

html.dark [data-storybook-surface="light"] .bottom-chrome-surface,
[data-storybook-surface="light"] .bottom-chrome-surface {
  --agent-composer-material: rgba(255, 255, 255, 0.96);
  --agent-composer-rim: rgba(15, 23, 42, 0.09);
  --agent-composer-sheen: rgba(255, 255, 255, 0.44);
  --agent-composer-highlight: rgba(255, 255, 255, 0.98);
  --agent-composer-shadow: rgba(15, 23, 42, 0.15);
  color: #1d1d1f !important;
  border: 1px solid var(--agent-composer-rim) !important;
  background: var(--agent-composer-material) !important;
  box-shadow:
    inset 0 1px 0 var(--agent-composer-highlight),
    0 12px 30px -12px var(--agent-composer-shadow),
    0 1px 3px rgba(15, 23, 42, 0.05) !important;
}

html.dark [data-storybook-surface="light"] .kai-bottom-nav-pill,
[data-storybook-surface="light"] .kai-bottom-nav-pill {
  color: #1d1d1f !important;
  border: 1px solid rgba(15, 23, 42, 0.08) !important;
  background: rgba(255, 255, 255, 0.94) !important;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.94),
    0 10px 28px -12px rgba(15, 23, 42, 0.14),
    0 1px 2px rgba(15, 23, 42, 0.05) !important;
}

html.dark [data-storybook-surface="light"] .kai-bottom-nav-pill [data-segment-indicator],
[data-storybook-surface="light"] .kai-bottom-nav-pill [data-segment-indicator] {
  background: color-mix(in srgb, var(--app-accent) 12%, rgba(255, 255, 255, 0.96)) !important;
  border-color: color-mix(in srgb, var(--app-accent) 26%, rgba(15, 23, 42, 0.06)) !important;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.98),
    0 2px 8px -2px color-mix(in srgb, var(--app-accent) 24%, rgba(15, 23, 42, 0.08)) !important;
}

html.dark [data-storybook-surface="light"] .kai-bottom-nav-pill [role="radio"],
[data-storybook-surface="light"] .kai-bottom-nav-pill [role="radio"] {
  color: #6e6e73 !important;
}

html.dark [data-storybook-surface="light"] .kai-bottom-nav-pill [role="radio"]:active,
html.dark [data-storybook-surface="light"] .kai-bottom-nav-pill [role="radio"][aria-checked="true"],
[data-storybook-surface="light"] .kai-bottom-nav-pill [role="radio"]:active,
[data-storybook-surface="light"] .kai-bottom-nav-pill [role="radio"][aria-checked="true"] {
  color: var(--app-accent-deep) !important;
}
`;

const DARK_SURFACE_VARS = {
  colorScheme: "dark",
  "--background": "#0e0e10",
  "--one-launcher-background": "#0e0e10",
  "--foreground": "#f5f5f7",
  "--card": "#161619",
  "--card-foreground": "#f5f5f7",
  "--popover": "#161619",
  "--popover-foreground": "#f5f5f7",
  "--primary": "#f5f5f7",
  "--primary-foreground": "#000000",
  "--secondary": "#222226",
  "--secondary-foreground": "#f5f5f7",
  "--muted": "#222226",
  "--muted-foreground": "rgba(235, 235, 245, 0.68)",
  "--accent": "var(--app-accent)",
  "--accent-foreground": "var(--app-accent-fg)",
  "--destructive": "#ff453a",
  "--destructive-foreground": "#ffffff",
  "--critical-solid": "#ff453a",
  "--critical-foreground": "#ffffff",
  "--critical-soft-bg": "oklch(0.31 0.06 24)",
  "--critical-soft-border": "oklch(0.6 0.15 24)",
  "--critical-soft-text": "oklch(0.79 0.13 24)",
  "--border": "rgba(255, 255, 255, 0.09)",
  "--input": "#141418",
  "--ring": "var(--app-accent-ring)",
  "--switch-on": "#30d158",
  "--switch-off": "#39393d",
  "--switch-thumb": "#ffffff",
  "--app-screen-background": "#0e0e10",
  "--app-grouped-background": "#0e0e10",
  "--app-layout-surface": "#0e0e10",
  "--app-primary-surface": "#161619",
  "--app-secondary-surface": "#1c1c20",
  "--app-elevated-surface": "#232328",
  "--app-label": "#f5f5f7",
  "--app-secondary-label": "rgba(235, 235, 245, 0.68)",
  "--app-section-label": "rgba(235, 235, 245, 0.68)",
  "--app-tertiary-label": "rgba(235, 235, 245, 0.42)",
  "--app-quaternary-label": "rgba(235, 235, 245, 0.22)",
  "--app-separator": "rgba(255, 255, 255, 0.085)",
  "--app-opaque-separator": "#2c2c30",
  "--app-neutral-fill": "rgba(255, 255, 255, 0.08)",
  "--app-neutral-fill-strong": "rgba(255, 255, 255, 0.13)",
  "--app-card-surface-data": "#161619",
  "--app-card-surface-compact": "#161619",
  "--app-card-surface-default": "#161619",
  "--app-card-surface-default-solid": "#161619",
  "--app-card-surface-surface": "#161619",
  "--app-card-surface-hero": "rgba(255, 255, 255, 0.13)",
  "--app-card-surface-sticky-header": "#2f2f31",
  "--app-card-surface-sticky-header-solid": "#2f2f31",
  "--app-card-border-standard": "rgba(255, 255, 255, 0.08)",
  "--app-card-border-strong": "rgba(255, 255, 255, 0.14)",
  "--app-card-specular": "rgba(255, 255, 255, 0.06)",
  "--app-border": "rgba(255, 255, 255, 0.08)",
  "--app-text-secondary": "rgba(235, 235, 245, 0.68)",
  "--app-card-shadow-standard": "none",
  "--app-card-shadow-feature": "none",
  "--app-list-row-surface": "color-mix(in srgb, #161619 90%, transparent)",
  "--app-segmented-track-surface": "rgba(255, 255, 255, 0.08)",
  "--app-segmented-active-surface": "rgba(255, 255, 255, 0.13)",
  "--app-segmented-active-foreground": "var(--app-accent)",
  "--app-segmented-active-border": "transparent",
  "--app-segmented-active-shadow":
    "0 1px 3px rgba(0, 0, 0, 0.36), inset 0 0.5px 0 rgba(255, 255, 255, 0.12)",
  "--app-destructive": "#ff453a",
  "--app-destructive-tint": "rgba(255, 69, 58, 0.15)",
  "--app-destructive-surface": "rgba(255, 69, 58, 0.24)",
  "--app-destructive-border": "rgba(255, 69, 58, 0.35)",
  "--app-destructive-bright": "#ff6961",
  "--app-destructive-fg": "#ffffff",
  "--app-success": "#30d158",
  "--app-success-tint": "rgba(48, 209, 88, 0.15)",
  "--app-success-surface": "rgba(48, 209, 88, 0.24)",
  "--app-success-border": "rgba(48, 209, 88, 0.35)",
  "--app-success-bright": "#30d158",
  "--app-success-fg": "#1d1d1f",
  "--app-warning": "#ff9f0a",
  "--app-warning-tint": "rgba(255, 159, 10, 0.15)",
  "--app-warning-surface": "rgba(255, 159, 10, 0.24)",
  "--app-warning-border": "rgba(255, 159, 10, 0.35)",
  "--app-warning-bright": "#ff9f0a",
  "--app-warning-fg": "#1d1d1f",
  "--app-people": "#5e5ce6",
  "--app-people-tint": "rgba(94, 92, 230, 0.15)",
  "--app-people-surface": "rgba(94, 92, 230, 0.24)",
  "--app-people-border": "rgba(94, 92, 230, 0.35)",
  "--app-people-bright": "#a5a3ff",
  "--app-people-fg": "#ffffff",
  "--app-glass-surface": "rgba(24, 24, 28, 0.9)",
  "--app-glass-border": "rgba(84, 84, 88, 0.65)",
  "--app-shell-surface-bg": "rgba(24, 24, 28, 0.9)",
  "--app-shell-surface-bg-hover": "rgba(48, 48, 52, 0.96)",
  "--app-shell-surface-border": "rgba(255, 255, 255, 0.08)",
  "--app-shell-surface-foreground": "#ffffff",
  "--app-shell-surface-fill": "rgba(24, 24, 28, 0.9)",
  "--app-top-frost-tint": "color-mix(in srgb, #0e0e10 82%, transparent)",
  "--app-top-frost-cushion-start": "color-mix(in srgb, #0e0e10 95%, transparent)",
  "--app-top-frost-cushion-mid": "color-mix(in srgb, #0e0e10 64%, transparent)",
  "--text-primary": "#f5f5f7",
  "--text-secondary": "rgba(235, 235, 245, 0.68)",
  "--text-tertiary": "rgba(235, 235, 245, 0.42)",
  "--foundation-ink": "#f5f5f7",
  "--foundation-dim": "#86868b",
  "--foundation-off": "#0a0a0c",
  "--foundation-surface": "#15151c",
  "--foundation-hairline": "#2a2a36",
  "--ios-account-screen-background": "#0e0e10",
  "--ios-account-card-background": "#161619",
  "--ios-account-label": "#f5f5f7",
  "--ios-account-secondary-label": "rgba(235, 235, 245, 0.68)",
  "--ios-account-tertiary-label": "#636366",
  "--ios-account-separator": "rgba(255, 255, 255, 0.08)",
  "--ios-account-icon-tile-background": "rgba(120, 120, 128, 0.24)",
  "--ios-account-service-icon-tile-background": "#1c1c20",
  "--ios-account-nav-material-background": "rgba(24, 24, 28, 0.9)",
  "--ios-account-nav-material-border": "rgba(84, 84, 88, 0.65)",
  "--ambient-chrome-top-bg": "#0e0e10",
  "--ambient-chrome-top-fg": "#f5f5f7",
  "--ambient-chrome-bottom-bg": "#0e0e10",
  "--ambient-chrome-bottom-fg": "#f5f5f7",
} as CSSProperties;

function getScopedSurfaceStyle(
  surfaceTheme: PreviewSurfaceTheme,
  accentMode: PreviewAccentMode | null,
): CSSProperties | undefined {
  if (surfaceTheme === "system") return undefined;
  const resolvedAccent = accentMode ?? "blue";
  if (surfaceTheme === "light") {
    const accentVars =
      resolvedAccent === "gold"
        ? {
            "--app-accent": "#d4a574",
            "--app-accent-deep": "#b8894d",
            "--app-accent-bright": "#e6b366",
            "--app-accent-tint": "rgba(212, 165, 116, 0.1)",
            "--app-accent-surface": "#f7f1e8",
            "--app-accent-surface-strong": "#efe4d2",
            "--app-accent-border": "#e8d8bf",
            "--app-accent-fg": "#ffffff",
            "--app-accent-hover": "#c79a5e",
            "--app-accent-ring": "rgba(184, 137, 77, 0.3)",
            "--app-focus-ring": "rgba(184, 137, 77, 0.3)",
          }
        : {
            "--app-accent": "#007aff",
            "--app-accent-deep": "#0062cc",
            "--app-accent-bright": "#4a9eff",
            "--app-accent-tint": "rgba(0, 122, 255, 0.1)",
            "--app-accent-surface": "#e6f0ff",
            "--app-accent-surface-strong": "#d4e5ff",
            "--app-accent-border": "rgba(0, 122, 255, 0.32)",
            "--app-accent-fg": "#ffffff",
            "--app-accent-hover": "#0070ea",
            "--app-accent-ring": "rgba(0, 122, 255, 0.25)",
            "--app-focus-ring": "rgba(0, 122, 255, 0.25)",
          };
    return { ...LIGHT_SURFACE_VARS, ...accentVars } as CSSProperties;
  }
  const accentVars =
    resolvedAccent === "gold"
      ? {
          "--app-accent": "#d4a574",
          "--app-accent-deep": "#e6b366",
          "--app-accent-bright": "#f0c890",
          "--app-accent-tint": "rgba(212, 165, 116, 0.15)",
          "--app-accent-surface": "rgba(212, 165, 116, 0.12)",
          "--app-accent-surface-strong": "rgba(212, 165, 116, 0.2)",
          "--app-accent-border": "rgba(212, 165, 116, 0.28)",
          "--app-accent-fg": "#1d1d1f",
          "--app-accent-hover": "#e0b382",
          "--app-accent-ring": "rgba(212, 165, 116, 0.35)",
          "--app-focus-ring": "rgba(212, 165, 116, 0.35)",
        }
      : {
          "--app-accent": "#007aff",
          "--app-accent-deep": "#007aff",
          "--app-accent-bright": "#007aff",
          "--app-accent-tint": "rgba(0, 122, 255, 0.15)",
          "--app-accent-surface": "rgba(0, 122, 255, 0.15)",
          "--app-accent-surface-strong": "rgba(0, 122, 255, 0.24)",
          "--app-accent-border": "rgba(0, 122, 255, 0.35)",
          "--app-accent-fg": "#ffffff",
          "--app-accent-hover": "#0070ea",
          "--app-accent-ring": "rgba(0, 122, 255, 0.3)",
          "--app-focus-ring": "rgba(10, 132, 255, 0.3)",
        };
  return { ...DARK_SURFACE_VARS, ...accentVars } as CSSProperties;
}

export function ReferenceStorybook() {
  const [hydrated, setHydrated] = useState(false);
  const [frameWidth, setFrameWidth] = useState<PreviewFrameWidth>("full");
  const [surfaceTheme, setSurfaceTheme] = useState<PreviewSurfaceTheme>("system");
  const [accentMode, setAccentMode] = useState<PreviewAccentMode | null>(null);
  const [lastAction, setLastAction] = useState<string | null>(null);

  useEffect(() => {
    setHydrated(true);
    const current = document.documentElement.getAttribute("data-accent") === "gold" ? "gold" : "blue";
    setAccentMode((prev) => prev ?? current);
  }, []);

  useEffect(() => {
    if (!accentMode) return;
    const root = document.documentElement;
    const previous = root.getAttribute("data-accent");
    if (accentMode === "gold") {
      root.setAttribute("data-accent", "gold");
    } else {
      root.removeAttribute("data-accent");
    }
    return () => {
      if (previous) root.setAttribute("data-accent", previous);
      else root.removeAttribute("data-accent");
    };
  }, [accentMode]);

  const frameClass =
    frameWidth === "mobile"
      ? "mx-auto w-full max-w-[360px]"
      : frameWidth === "drawer"
        ? "mx-auto w-full max-w-[430px]"
        : "w-full";

  const surfaceThemeClass =
    surfaceTheme === "dark"
      ? "dark rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--background)] p-4 text-[color:var(--foreground)] sm:p-5"
      : surfaceTheme === "light"
        ? "light rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--background)] p-4 text-[color:var(--foreground)] sm:p-5"
        : "rounded-2xl border border-[color:var(--app-card-border-standard)] bg-muted/20 p-4 sm:p-5";

  const surfaceThemeStyle = getScopedSurfaceStyle(surfaceTheme, accentMode);
  const successInkClass =
    surfaceTheme === "light"
      ? "text-[color:var(--app-success-deep)]"
      : surfaceTheme === "dark"
        ? "text-[color:var(--app-success-bright)]"
        : "text-[color:var(--app-success-deep)] dark:text-[color:var(--app-success-bright)]";

  if (!hydrated) {
    return (
      <AppPageShell
        as="main"
        width="standard"
        fitContent
        data-testid="reference-design-storybook-page"
      >
        <AppPageHeaderRegion>
          <PageHeader
            title="Reference Design System"
            description="Apple Private Cloud + Linear/Geist craft specimens. Inspect button density, top-bar progressive blur fade, Sandbox telemetry, Chat cards, and financial tables at every breakpoint."
          />
        </AppPageHeaderRegion>
      </AppPageShell>
    );
  }

  return (
    <AppPageShell
      as="main"
      width="standard"
      fitContent
      data-testid="reference-design-storybook-page"
    >
      <AppPageHeaderRegion>
        <PageHeader
          title="Reference Design System"
          description="Apple Private Cloud + Linear/Geist craft specimens. Inspect button density, top-bar progressive blur fade, Sandbox telemetry, Chat cards, and financial tables at every breakpoint."
        />
      </AppPageHeaderRegion>

      <AppPageContentRegion>
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-x-0 top-0 z-[110] h-[calc(var(--top-shell-reserved-height,56px)+14px)] bg-gradient-to-b from-[color:var(--background)] via-[color:color-mix(in_srgb,var(--background)_88%,transparent)] to-transparent"
        />
        <div className="space-y-8 pb-20">
          {/* Interactive founder sign-off toolbar */}
          <div
            data-testid="storybook-controls-bar"
            className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-3.5 py-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.04)] dark:shadow-none"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-one-action text-muted-foreground">
                Viewport
              </span>
              {(
                [
                  { id: "full", label: "Full width" },
                  { id: "drawer", label: "430px pane" },
                  { id: "mobile", label: "360px phone" },
                ] as const
              ).map((opt) => (
                <Button
                  key={opt.id}
                  size="xs"
                  variant={frameWidth === opt.id ? "default" : "outline"}
                  onClick={() => setFrameWidth(opt.id)}
                >
                  {opt.label}
                </Button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-one-action text-muted-foreground">
                Surface
              </span>
              {(
                [
                  { id: "light", label: "Light" },
                  { id: "system", label: "System" },
                  { id: "dark", label: "Dark" },
                ] as const
              ).map((opt) => (
                <Button
                  key={opt.id}
                  size="xs"
                  variant={surfaceTheme === opt.id ? "default" : "outline"}
                  onClick={() => setSurfaceTheme(opt.id)}
                >
                  {opt.label}
                </Button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-one-action text-muted-foreground">
                Accent
              </span>
              {(
                [
                  { id: "blue", label: "iOS Blue" },
                  { id: "gold", label: "Molten Gold" },
                ] as const
              ).map((opt) => (
                <Button
                  key={opt.id}
                  size="xs"
                  data-testid={`storybook-accent-${opt.id}`}
                  variant={accentMode === opt.id ? "default" : "outline"}
                  onClick={() => setAccentMode(opt.id)}
                >
                  {opt.label}
                </Button>
              ))}
            </div>
          </div>

          {lastAction ? (
            <div
              role="status"
              data-testid="storybook-last-action"
              className="rounded-xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-3.5 py-2 text-one-caption text-muted-foreground"
            >
              Interactive check: <span className="font-medium text-foreground">{lastAction}</span>
            </div>
          ) : null}

          <style>{LIGHT_SURFACE_OVERRIDE_CSS}</style>
          <div
            data-storybook-surface={surfaceTheme}
            style={surfaceThemeStyle}
            className={cn("space-y-10", frameClass, surfaceThemeClass)}
          >
            <SpecimenSection
              eyebrow="A2UI · Morphy-One Standard"
              title="46-Primitive Catalog, Semantic Bridge & 3 Golden Journeys"
              description="Domain-agnostic Google A2UI v1.0 catalog (hussh.ai:morphy-one/v1) wired directly onto official shadcn/ui + Morphy primitives with closed semantic tokens, client-sealed secretRef custody, and batched snapshot/act bridge."
            >
              <A2uiCatalogMatrixSpecimen onActionLog={setLastAction} />
            </SpecimenSection>

            <SpecimenSection
              eyebrow="A2UI"
              title="Holdings"
              description="A read-only portfolio card with rows updated through the A2UI data model."
            >
              <HoldingsSurfaceSpecimen />
            </SpecimenSection>

            {/* Specimen 1: Global Button Density & Hairline Geometry */}
            <SpecimenSection
              eyebrow="01 · Controls & Density"
              title="Sleek Global Button Scale & Toolbar Alignment"
              description="Default controls sit at 36px, toolbars and inline card actions at 32px, and primary flow commits at 40px with crisp hairline borders. Pills stay reserved for tiny row chips."
            >
              <div className="space-y-4 rounded-[14px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Button size="xs" variant="outline" onClick={() => setLastAction("xs (28px)")}>
                    XS · 28px
                  </Button>
                  <Button size="compact" variant="outline" onClick={() => setLastAction("compact (32px)")}>
                    Compact · 32px
                  </Button>
                  <Button size="standard" variant="secondary" onClick={() => setLastAction("standard (36px)")}>
                    Standard · 36px
                  </Button>
                  <Button size="default" onClick={() => setLastAction("default primary (36px)")}>
                    Primary · 36px
                  </Button>
                  <Button size="prominent" onClick={() => setLastAction("prominent commit (40px)")}>
                    Prominent · 40px
                  </Button>
                  <Button size="row" variant="secondary" onClick={() => setLastAction("row pill (28px)")}>
                    Row pill · 28px
                  </Button>
                  <Button size="compact" variant="destructive" onClick={() => setLastAction("destructive (32px)")}>
                    Disconnect
                  </Button>
                </div>

                {/* Real Files Toolbar Specimen */}
                <div className="space-y-2 border-t border-[color:var(--app-separator)] pt-3.5">
                  <p className="text-one-action uppercase text-[color:var(--app-secondary-label)]">
                    Files & Personal Wiki Toolbar Specimen
                  </p>
                  <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[color:var(--app-card-border-standard)] bg-muted/25 px-3 py-2">
                    <Input
                      readOnly
                      value=""
                      placeholder="Search words in all files"
                      className="h-8 min-w-[160px] flex-1 rounded-[9px] text-one-body"
                    />
                    <Button size="compact" variant="outline" onClick={() => setLastAction("Edit memory")}>
                      <Pencil className="size-3.5" aria-hidden="true" />
                      Edit memory
                    </Button>
                    <Button size="compact" variant="outline" onClick={() => setLastAction("Import .md")}>
                      <Upload className="size-3.5" aria-hidden="true" />
                      Import .md
                    </Button>
                    <Button size="compact" onClick={() => setLastAction("Upload file")}>
                      <Upload className="size-3.5" aria-hidden="true" />
                      Upload
                    </Button>
                  </div>
                </div>

                {/* Real Agent Updates Footer Specimen */}
                <div className="space-y-2 border-t border-[color:var(--app-separator)] pt-3.5">
                  <p className="text-one-action uppercase text-[color:var(--app-secondary-label)]">
                    Agent Updates Action Specimen
                  </p>
                  <SettingsGroup separatorInset>
                    <SettingsRow title="Status" description="Managed automatically" />
                    <SettingsRow
                      title="Current version"
                      description="Private Sandbox · Latest"
                      chevron
                    />
                  </SettingsGroup>
                  <div className="pt-1">
                    <Button size="compact" variant="secondary" onClick={() => setLastAction("Check for updates")}>
                      Check for updates
                    </Button>
                  </div>
                </div>
              </div>
            </SpecimenSection>

            {/* Specimen 2: Unified Top App Bar Progressive Blur Mask Fade */}
            <SpecimenSection
              eyebrow="02 · Top App Bar Chrome"
              title="Universal Raised-Cosine Progressive Mask Fade"
              description="Matches Agent Chat's signature progressive blur and raised-cosine dissolve across every screen (Files, Connect, One, Feed, Profile). Scroll inside this preview or scroll this page to inspect the fade."
            >
              <div className="relative h-48 overflow-y-auto rounded-[14px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-layout-surface,var(--background))]">
                <div className="sticky top-0 z-10 relative flex h-14 items-center justify-between px-4">
                  <div
                    aria-hidden
                    className="ambient-chrome-mask ambient-chrome-mask--top pointer-events-none absolute inset-x-0 top-0 -z-10 h-20"
                    style={
                      {
                        "--top-shell-mask-solid-height": "56px",
                        "--top-fade-active": "20px",
                      } as CSSProperties
                    }
                  />
                  <span className="text-one-heading text-foreground">
                    Files · Personal wiki
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full border border-[color:var(--app-card-border-standard)] bg-[color:var(--background)]/70 px-2 py-0.5 text-one-action text-[color:var(--app-secondary-label)]">
                    Progressive fade
                  </span>
                </div>
                <div className="space-y-2 px-4 pb-5 pt-1">
                  {[
                    "ai-tooling-local-hardware-and-partnerships.md · Updated Nov 24",
                    "portfolio-rebalance-notes.md · Encrypted vault note",
                    "schwab-brokerage-statement-2026-11.pdf · Sealed delivery",
                    "plaid-investments-projection.json · Live scope snapshot",
                    "consent-receipt-kushal-portfolio-500-coins.json · Settled",
                  ].map((item) => (
                    <div
                      key={item}
                      className="rounded-xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-3.5 py-2.5 text-one-body text-foreground"
                    >
                      {item}
                    </div>
                  ))}
                </div>
              </div>
            </SpecimenSection>

            {/* Specimen 3: Living Private Sandbox Hero Card */}
            <SpecimenSection
              eyebrow="03 · Compute & Custody"
              title="Living Private Sandbox Hero Card"
              description="Zero-truncation hosting tier identity, living presence beacon, cloud provenance pill, integrated footer action, and zero duplicate option beneath Switch hosting."
            >
              <div className="space-y-3">
                <div className="overflow-hidden rounded-2xl border border-[color:var(--app-card-border-standard)] bg-gradient-to-b from-[color:var(--app-neutral-fill)] to-transparent">
                  <div className="flex items-start gap-3.5 p-4">
                    <span
                      className={cn(
                        "relative grid size-10 shrink-0 place-items-center rounded-xl border border-[color:var(--app-success-border)] bg-[color:var(--app-success-tint)]",
                        successInkClass,
                      )}
                    >
                      <ShieldCheck className="size-5" aria-hidden="true" />
                    </span>
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-one-action uppercase text-[color:var(--app-secondary-label)]">
                          Current hosting
                        </span>
                        <span
                          className={cn(
                            "inline-flex items-center gap-1.5 rounded-full border border-[color:var(--app-success-border)] bg-[color:var(--app-success-tint)] px-2.5 py-0.5 text-one-action",
                            successInkClass,
                          )}
                        >
                          <span className="relative flex size-2">
                            <span className="absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75 motion-safe:animate-ping" />
                            <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
                          </span>
                          Connected
                        </span>
                      </div>
                      <p className="text-one-title text-foreground">
                        Hussh Private Sandbox
                      </p>
                      <p className="text-one-caption text-[color:var(--app-secondary-label)]">
                        Isolated memory · Auto-sleep · Built-in AI
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[color:var(--app-separator)] bg-[color:var(--app-card-surface-compact)] px-4 py-2.5">
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-[color:var(--app-card-border-standard)] bg-[color:var(--background)]/70 px-2.5 py-0.5 text-one-action text-[color:var(--app-secondary-label)]">
                      <Cloud className="size-3.5" aria-hidden="true" />
                      Google Cloud
                    </span>
                    <button
                      type="button"
                      onClick={() => setLastAction("Check hosting")}
                      className="inline-flex items-center gap-1 text-one-action text-[color:var(--app-accent)] hover:underline"
                    >
                      Check hosting
                      <ArrowUpRight className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            </SpecimenSection>

            {/* Specimen 4: Redesigned Chat Stream Event Cards */}
            <SpecimenSection
              eyebrow="04 · Chat Activity & Sharing"
              title="Compact Tactile Shared-Access & Settlement Cards"
              description="Replaces blank-void placeholder cards with real sender identity, semantic encrypted badges, scope details, and inline 32px actions."
            >
              <div className="space-y-2.5">
                {STREAM_SPECIMENS.map((specimen) => (
                  <OneStreamEventCard
                    key={specimen.id}
                    item={specimen}
                    onOpen={(item) => setLastAction(`Opened ${item.headline}`)}
                    onAccept={(item) => setLastAction(`Accepted ${item.actorLabel}`)}
                    onDecline={(item) => setLastAction(`Declined ${item.actorLabel}`)}
                  />
                ))}
                <SharedWithYouCardView
                  person={{ displayName: "Kushal Trivedi" }}
                  status="ready"
                  variant="chat"
                  items={[
                    {
                      key: "spec-portfolio",
                      label: "Portfolio",
                      sharedAt: "2026-11-24T11:46:00Z",
                      accessEndsAt: "2026-12-01T11:46:00Z",
                      purpose: "To review their investment portfolio",
                      sensitive: true,
                      fieldOutline: ["Institution name", "Ending value", "Cash balance"],
                      state: "ready",
                      data: {
                        institution_name: "First Platypus Bank",
                        ending_value: "$76,339.20",
                        cash_balance: "$37,383.75",
                        equities_value: "$38,955.45",
                        account_name: "Plaid IRA, Plaid 401k",
                      },
                    },
                  ]}
                />
              </div>
            </SpecimenSection>

            {/* Specimen 5: Plaid Metric Strip & Financial Markdown Table */}
            <SpecimenSection
              eyebrow="05 · Financial & Paid Scopes"
              title="Tabular Metric Strip & Brokerage Holdings Table"
              description="Three-column tabular-numeral summary paired with right-aligned financial markdown tables so numeric columns scan effortlessly."
            >
              <div className="space-y-4">
                <div className="rounded-[14px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-3.5">
                  <div className="mb-2.5 flex items-center justify-between">
                    <span className="text-one-action uppercase text-[color:var(--app-secondary-label)]">
                      Account summary
                    </span>
                    <span className="inline-flex items-center gap-1 text-one-caption text-[color:var(--app-secondary-label)]">
                      <RefreshCw className="size-3 text-[color:var(--app-accent)]" aria-hidden="true" />
                      Updates on sync
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {[
                      { label: "Net worth", value: "-$231,492" },
                      { label: "Liquid cash", value: "$184,767" },
                      { label: "Investable", value: "$71,858" },
                    ].map((metric) => (
                      <div
                        key={metric.label}
                        className="rounded-xl border border-[color:var(--app-card-border-standard)] bg-muted/50 px-3 py-2.5"
                      >
                        <p className="text-one-caption text-[color:var(--app-secondary-label)]">{metric.label}</p>
                        <p className="mt-0.5 text-one-title tabular-nums text-foreground">
                          {metric.value}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="rounded-[14px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4">
                  <AgentMarkdown text={SAMPLE_HOLDINGS_MARKDOWN} />
                </div>
              </div>
            </SpecimenSection>

            {/* Core Component & Performance Lab Specimens (06 - 11) */}
            <CoreLabSpecimens onAction={(label) => setLastAction(label)} />
          </div>
        </div>
      </AppPageContentRegion>
    </AppPageShell>
  );
}
