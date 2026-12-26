"use client";

import { useCallback, useMemo, useRef, useState } from "react";

import {
  A2uiSurfaceView,
  type A2uiAgentBridgeInstance,
} from "@/components/a2ui/a2ui-surface-view";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  ONE_A2UI_CATALOG,
  ONE_A2UI_CATALOG_COMPONENTS,
  applyA2uiMessage,
  type A2uiSurface,
} from "@/lib/a2ui/surface-store";
import {
  toMorphyAxA2uiSummary,
  type A2uiBridgeActResult,
  type A2uiBridgeSnapshot,
} from "@/lib/a2ui/agent-bridge";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";

type MatrixTab = "journeys" | "inputs" | "display" | "overlays" | "charts";
type JourneyTab = "ria_statement" | "computer_use" | "daily_owner";
type RiaStage = "chris_ask" | "manish_arrival" | "manish_fulfill" | "vault_release";

function buildSurface(
  surfaceId: string,
  components: unknown[],
  dataModel: Record<string, unknown> = {},
): A2uiSurface {
  const map = applyA2uiMessage(new Map(), {
    version: "1.0",
    createSurface: {
      surfaceId,
      catalogId: ONE_A2UI_CATALOG,
      components,
      dataModel,
    },
  });
  const surface = map.get(surfaceId);
  if (!surface) {
    throw new Error(`Invalid Morphy-One A2UI specimen surface: ${surfaceId}`);
  }
  return surface;
}

function buildRiaJourneySurface(stage: RiaStage): A2uiSurface {
  if (stage === "chris_ask") {
    return buildSurface("journey_ria_chris_ask", [
      {
        id: "root",
        component: "SurfaceCard",
        title: "Ask Manish for latest brokerage statements",
        subtitle:
          "No saved scope matches Charles Schwab yet. Send an open-ended request with optional upfront offer.",
        capabilityAccent: "ria",
        surfaceTone: "default",
        institutionBadge: { name: "Charles Schwab", monogram: "CS" },
        children: [
          "person",
          "format",
          "period",
          "offer",
          "monthly",
          "note",
          "actions",
        ],
      },
      {
        id: "person",
        component: "PersonBadge",
        name: "Manish Kumar",
        subtitle: "Connected client · Encrypted vault sharing",
        initials: "MK",
        roleLabel: "Owner",
        semanticRole: "people",
      },
      {
        id: "format",
        component: "SegmentedFilter",
        fieldName: "format_preference",
        label: "Preferred format",
        defaultValue: "pdf",
        options: [
          { value: "pdf", label: "Official PDF" },
          { value: "plaid", label: "Live holdings" },
          { value: "either", label: "Either" },
        ],
      },
      {
        id: "period",
        component: "DateRangeField",
        fieldName: "statement_period",
        label: "Statement window",
        defaultStart: "2026-10-01",
        defaultEnd: "2026-11-28",
      },
      {
        id: "offer",
        component: "CurrencyField",
        fieldName: "offered_amount_usd",
        label: "Optional upfront offer",
        description: "Leave at $0 for free sharing, or attach an instant offer.",
        currency: "USD",
        defaultAmount: 25,
        min: 0,
        max: 500,
      },
      {
        id: "monthly",
        component: "SwitchRow",
        fieldName: "remind_monthly",
        label: "Remind monthly",
        description: "Creates an optional monthly Goals & Tasks reminder after release.",
        defaultChecked: true,
      },
      {
        id: "note",
        component: "TextField",
        fieldName: "purpose_note",
        label: "Note for Manish",
        defaultValue: "For Q4 portfolio tax-loss and allocation review.",
      },
      {
        id: "actions",
        component: "ActionRow",
        align: "end",
        actions: [
          {
            label: "Cancel",
            intent: "cancel_open_ended_request",
            variant: "outline",
          },
          {
            label: "Send request to Manish",
            intent: "confirm_open_ended_request",
            variant: "primary",
            requiresConfirmation: true,
          },
        ],
      },
    ]);
  }

  if (stage === "manish_arrival") {
    return buildSurface("journey_ria_manish_arrival", [
      {
        id: "root",
        component: "SurfaceCard",
        title: "Chris requested your latest Schwab statements",
        subtitle: "Zero tokens spent on arrival. One waits for your tap before inspecting connectors.",
        capabilityAccent: "consent",
        surfaceTone: "default",
        institutionBadge: { name: "Charles Schwab", monogram: "CS" },
        children: ["sender", "status_banner", "details", "actions"],
      },
      {
        id: "sender",
        component: "PersonBadge",
        name: "Chris Mercer, CFA",
        subtitle: "Verified Advisor · Connected",
        initials: "CM",
        roleLabel: "$25 offer",
        semanticRole: "success",
      },
      {
        id: "status_banner",
        component: "AlertBanner",
        title: "0 LLM tokens used so far",
        description: "Local vault index checked on-device: no Schwab PDF saved yet.",
        semanticRole: "action",
      },
      {
        id: "details",
        component: "KeyValueList",
        rows: [
          { label: "Format requested", value: "Official PDF statement" },
          { label: "Window", value: "Oct 1 to Nov 28, 2026" },
          { label: "Upfront offer", value: "$25.00 (accept, counter, or share free)" },
        ],
      },
      {
        id: "actions",
        component: "ActionRow",
        align: "end",
        actions: [
          { label: "Decline", intent: "decline_open_ended_request", variant: "outline" },
          {
            label: "Check with One",
            intent: "engage_open_ended_request",
            variant: "primary",
          },
        ],
      },
    ]);
  }

  if (stage === "manish_fulfill") {
    return buildSurface("journey_ria_manish_fulfill", [
      {
        id: "root",
        component: "SurfaceCard",
        title: "Choose how One should fetch your Schwab statement",
        subtitle: "Your document lands encrypted in your own Vault first before any advisor sees it.",
        capabilityAccent: "browser",
        surfaceTone: "default",
        children: ["steps", "method", "browser_note", "actions"],
      },
      {
        id: "steps",
        component: "StepTracker",
        steps: [
          { label: "Request received", status: "completed" },
          { label: "Fetch to Vault", status: "active" },
          { label: "Seal & share", status: "pending" },
        ],
      },
      {
        id: "method",
        component: "RadioChoice",
        fieldName: "fulfillment_method",
        label: "Fulfillment path",
        defaultValue: "confidential_browser",
        options: [
          {
            value: "confidential_browser",
            label: "Fetch official PDF in Browser",
            description: "Sign in to Schwab privately, download PDF directly into your encrypted Vault.",
          },
          {
            value: "plaid",
            label: "Connect via Plaid (live balances & holdings)",
            description: "Read-only structured holdings projection without portal sign-in.",
          },
          {
            value: "upload",
            label: "Upload a PDF from this device",
            description: "Encrypt locally and save to your Brokerage Statements scope.",
          },
        ],
      },
      {
        id: "browser_note",
        component: "AlertBanner",
        title: "Owner-only sign-in custody",
        description: "Passwords and 2FA codes stay strictly in client-sealed secretRef handles.",
        semanticRole: "action",
      },
      {
        id: "actions",
        component: "ActionRow",
        align: "end",
        actions: [
          { label: "Back", intent: "back_to_arrival", variant: "outline" },
          {
            label: "Continue to Confidential Browser",
            intent: "start_fulfillment_path",
            variant: "primary",
          },
        ],
      },
    ]);
  }

  return buildSurface("journey_ria_vault_release", [
    {
      id: "root",
      component: "SurfaceCard",
      title: "Ready in your encrypted Vault",
      subtitle: "Preview verified locally. Choose pricing and release a scoped copy to Chris.",
      capabilityAccent: "pkm",
      surfaceTone: "default",
      institutionBadge: { name: "Charles Schwab", monogram: "CS" },
      children: ["doc", "pricing", "counter", "monthly_hook", "actions"],
    },
    {
      id: "doc",
      component: "DocumentPreviewTile",
      fileName: "schwab-brokerage-statement-2026-11.pdf",
      subtitle: "Saved in Brokerage Statements - Charles Schwab · 418 KB · SHA-256 verified",
      badge: "Vault Blob",
      institutionBadge: { name: "Charles Schwab", monogram: "CS" },
      previewIntent: "preview_vault_blob_pdf",
    },
    {
      id: "pricing",
      component: "SegmentedFilter",
      fieldName: "release_pricing_mode",
      label: "Release terms",
      defaultValue: "accept_offer",
      options: [
        { value: "accept_offer", label: "Accept $25 offer" },
        { value: "counter_price", label: "Counter-price" },
        { value: "share_free", label: "Share free ($0)" },
      ],
    },
    {
      id: "counter",
      component: "CurrencyField",
      fieldName: "counter_amount_usd",
      label: "Counter-offer amount (if countering)",
      currency: "USD",
      defaultAmount: 40,
      min: 0,
      max: 500,
    },
    {
      id: "monthly_hook",
      component: "SwitchRow",
      fieldName: "remind_monthly_task",
      label: "Remind me monthly to refresh Schwab statement",
      description: "Saves a recurring reminder to One Goals & Tasks.",
      defaultChecked: true,
    },
    {
      id: "actions",
      component: "ActionRow",
      align: "end",
      actions: [
        { label: "Keep private only", intent: "keep_in_vault_only", variant: "outline" },
        {
          label: "Release sealed statement",
          intent: "release_vault_blob_to_advisor",
          variant: "primary",
          requiresConfirmation: true,
        },
      ],
    },
  ]);
}

function buildComputerUseJourneySurface(): A2uiSurface {
  return buildSurface("journey_computer_use_browser", [
    {
      id: "root",
      component: "SurfaceCard",
      title: "Browser · Schwab Portal",
      subtitle: "Isolated memory · Live viewport handoff · Owner-only credential seal",
      capabilityAccent: "browser",
      surfaceTone: "default",
      institutionBadge: { name: "Charles Schwab", monogram: "CS" },
      children: ["steps", "preview", "vault_pwd", "vault_otp", "doc_ready", "actions"],
    },
    {
      id: "steps",
      component: "StepTracker",
      steps: [
        { label: "Warm sandbox ready", status: "completed" },
        { label: "Owner sign-in handoff", status: "active" },
        { label: "Stream PDF to Vault", status: "pending" },
      ],
    },
    {
      id: "preview",
      component: "LivePreviewFrame",
      taskId: "browser_spec_demo_001",
      title: "client.schwab.com · Statements & Tax Forms",
      origin: "https://client.schwab.com",
      phase: "needs_owner",
      statusText: "Paused for your 2FA confirmation. Credentials never enter model context.",
      openIntent: "open_live_browser",
      haltIntent: "halt_live_browser",
      resumeIntent: "resume_live_browser",
    },
    {
      id: "vault_pwd",
      component: "PasswordField",
      fieldName: "portal_passcode",
      label: "Vault-sealed portal password",
      secretRef: "sec.schwab.portal_passcode",
      placeholder: "Owner-only sealed input",
    },
    {
      id: "vault_otp",
      component: "OtpField",
      fieldName: "portal_otp",
      label: "6-digit authenticator code",
      secretRef: "sec.schwab.totp_code",
      length: 6,
      masked: true,
    },
    {
      id: "doc_ready",
      component: "DocumentPreviewTile",
      fileName: "schwab-statement-nov-2026.pdf",
      subtitle: "Captured in memory · Streams straight to owner device",
      badge: "PDF",
      previewIntent: "preview_captured_pdf",
    },
    {
      id: "actions",
      component: "ActionRow",
      align: "end",
      actions: [
        { label: "Stop session", intent: "halt_live_browser", variant: "destructive" },
        {
          label: "Resume after sign-in",
          intent: "resume_live_browser",
          variant: "primary",
        },
      ],
    },
  ]);
}

function buildDailyOwnerJourneySurface(): A2uiSurface {
  return buildSurface(
    "journey_daily_owner_brief",
    [
      {
        id: "root",
        component: "SurfaceCard",
        title: "Morning Portfolio & Vault Brief",
        subtitle: "Rendered via Morphy-One A2UI v1.0 · O(1) instant hydration",
        capabilityAccent: "finance",
        surfaceTone: "default",
        children: [
          "metrics",
          "alloc",
          "series",
          "bars",
          "citations",
          "followups",
        ],
      },
      {
        id: "metrics",
        component: "MetricStrip",
        items: [
          { label: "Portfolio value", value: "$148,920", delta: "+1.84%", semanticRole: "success" },
          { label: "Cash reserve", value: "$24,180", delta: "16.2%", semanticRole: "neutral" },
          { label: "Pending asks", value: "1", delta: "0 tokens", semanticRole: "action" },
        ],
      },
      {
        id: "alloc",
        component: "AllocationBar",
        label: "Asset mix",
        items: { "@path": "/allocation" },
      },
      {
        id: "series",
        component: "TimeSeriesChart",
        label: "30-day portfolio trend",
        unit: "k",
        delayed: true,
        points: { "@path": "/trend" },
      },
      {
        id: "bars",
        component: "BarChart",
        label: "Monthly dividends",
        unit: "$",
        bars: { "@path": "/dividends" },
      },
      {
        id: "citations",
        component: "CitationList",
        items: [
          { label: "Brokerage Statements - Charles Schwab", detail: "Nov 2026 PDF", domain: "Vault Blob" },
          { label: "Plaid Investments Projection", detail: "Synced 14m ago", domain: "Connector" },
        ],
      },
      {
        id: "followups",
        component: "FollowUpChips",
        chips: [
          { label: "Compare vs S&P 500", prompt: "Compare my portfolio allocation vs S&P 500" },
          { label: "Check Chris's request", prompt: "Show pending statement requests" },
        ],
      },
    ],
    {
      allocation: [
        { name: "US Equities", value: 92400, displayValue: "62%" },
        { name: "Treasuries", value: 32340, displayValue: "22%" },
        { name: "Cash", value: 24180, displayValue: "16%" },
      ],
      trend: [
        { label: "Nov 1", value: 141 },
        { label: "Nov 8", value: 144 },
        { label: "Nov 15", value: 143 },
        { label: "Nov 22", value: 147 },
        { label: "Nov 28", value: 149 },
      ],
      dividends: [
        { label: "Aug", value: 410 },
        { label: "Sep", value: 685 },
        { label: "Oct", value: 390 },
        { label: "Nov", value: 520 },
      ],
    },
  );
}

function buildInputsMatrixSurface(): A2uiSurface {
  return buildSurface("matrix_inputs_controls", [
    {
      id: "root",
      component: "SurfaceCard",
      title: "Interactive Controls & Secret-Ref Custody",
      subtitle: "Every shadcn/ui input primitive mapped 1:1 into Morphy-One A2UI.",
      capabilityAccent: "pkm",
      children: [
        "seg",
        "grid_selects",
        "date_range",
        "currency",
        "slider",
        "checks",
        "radios",
        "switch_row",
        "secret_grid",
        "btn_group",
      ],
    },
    {
      id: "seg",
      component: "SegmentedFilter",
      fieldName: "delivery_mode",
      label: "SegmentedFilter",
      defaultValue: "vault",
      options: [
        { value: "vault", label: "Vault Blob" },
        { value: "plaid", label: "Plaid" },
        { value: "manual", label: "Manual" },
      ],
    },
    {
      id: "grid_selects",
      component: "ComparisonGrid",
      columns: 2,
      children: ["select_inst", "combo_scope"],
    },
    {
      id: "select_inst",
      component: "SelectField",
      fieldName: "institution",
      label: "SelectField",
      defaultValue: "schwab",
      options: [
        { value: "schwab", label: "Charles Schwab" },
        { value: "fidelity", label: "Fidelity" },
        { value: "vanguard", label: "Vanguard" },
      ],
    },
    {
      id: "combo_scope",
      component: "ComboboxField",
      fieldName: "scope_label",
      label: "ComboboxField",
      defaultValue: "brokerage_statements",
      options: [
        { value: "brokerage_statements", label: "Brokerage Statements" },
        { value: "tax_1099", label: "Tax 1099 Forms" },
        { value: "portfolio_holdings", label: "Portfolio Holdings" },
      ],
    },
    {
      id: "date_range",
      component: "DateRangeField",
      fieldName: "window",
      label: "DateRangeField (Calendar)",
      defaultStart: "2026-10-01",
      defaultEnd: "2026-11-28",
    },
    {
      id: "currency",
      component: "CurrencyField",
      fieldName: "bounty_usd",
      label: "CurrencyField",
      defaultAmount: 25,
      min: 0,
      max: 1000,
    },
    {
      id: "slider",
      component: "SliderField",
      fieldName: "expiry_days",
      label: "SliderField (Access duration)",
      min: 1,
      max: 30,
      step: 1,
      defaultValue: 7,
      unit: " days",
    },
    {
      id: "checks",
      component: "CheckboxGroup",
      fieldName: "included_docs",
      label: "CheckboxGroup",
      defaultValues: ["monthly_pdf"],
      options: [
        { value: "monthly_pdf", label: "Monthly PDF statement", description: "Original signed brokerage PDF" },
        { value: "cost_basis", label: "Tax lot cost basis", description: "Optional supplemental schedule" },
      ],
    },
    {
      id: "radios",
      component: "RadioChoice",
      fieldName: "privacy_level",
      label: "RadioChoice",
      defaultValue: "view_once",
      options: [
        { value: "view_once", label: "Time-bound 7-day access" },
        { value: "ongoing", label: "Ongoing advisor scope" },
      ],
    },
    {
      id: "switch_row",
      component: "SwitchRow",
      fieldName: "notify_on_open",
      label: "SwitchRow",
      description: "Notify me when advisor opens the sealed PDF.",
      defaultChecked: true,
    },
    {
      id: "secret_grid",
      component: "ComparisonGrid",
      columns: 2,
      children: ["pwd", "otp"],
    },
    {
      id: "pwd",
      component: "PasswordField",
      fieldName: "vault_pass",
      label: "PasswordField (secretRef)",
      secretRef: "sec.demo.password",
      placeholder: "Never serialized to model",
    },
    {
      id: "otp",
      component: "OtpField",
      fieldName: "vault_otp",
      label: "OtpField (InputOTP)",
      secretRef: "sec.demo.otp",
      length: 6,
      masked: true,
    },
    {
      id: "btn_group",
      component: "ButtonGroupRow",
      actions: [
        { label: "Preview", intent: "preview_matrix", variant: "outline" },
        { label: "Validate", intent: "validate_matrix", variant: "secondary" },
        { label: "Commit", intent: "commit_matrix", variant: "primary" },
      ],
    },
  ]);
}

function buildDisplayMatrixSurface(): A2uiSurface {
  return buildSurface("matrix_display_metadata", [
    {
      id: "root",
      component: "SurfaceCard",
      title: "Typography, Identity, Status & Feedback",
      subtitle: "Closed semantic roles across Light and Obsidian Dark themes.",
      capabilityAccent: "pkm",
      children: [
        "crumbs",
        "badges_row",
        "banner",
        "progress",
        "disclosure",
        "sep",
        "loading_row",
        "empty_sample",
      ],
    },
    {
      id: "crumbs",
      component: "BreadcrumbTrail",
      items: ["Vault", "Brokerage Statements", "Charles Schwab"],
    },
    {
      id: "badges_row",
      component: "SectionStack",
      direction: "horizontal",
      gap: "tight",
      children: ["b1", "b2", "b3", "tip", "kbd"],
    },
    { id: "b1", component: "StatusBadge", label: "Encrypted", semanticRole: "success" },
    { id: "b2", component: "StatusBadge", label: "Needs Owner", semanticRole: "warning" },
    { id: "b3", component: "StatusBadge", label: "Delayed", semanticRole: "action" },
    {
      id: "tip",
      component: "TooltipHint",
      label: "Zero-knowledge seal",
      content: "Encrypted client-side with your device Vault key before upload.",
    },
    { id: "kbd", component: "KbdHint", keys: ["Cmd", "K"], label: "Quick ask" },
    {
      id: "banner",
      component: "AlertBanner",
      title: "Zero raw Tailwind or hex codes from models",
      description: "Every surface compiles strictly through semanticRole, capabilityAccent, and surfaceTone tokens.",
      semanticRole: "action",
    },
    {
      id: "progress",
      component: "ProgressBar",
      label: "Statement encryption & upload",
      value: 84,
      detail: "AES-256-GCM verified",
    },
    {
      id: "disclosure",
      component: "DisclosureSection",
      title: "Cryptographic provenance",
      summary: "Accordion disclosure backed by Radix Accordion",
      children: ["kv_prov"],
    },
    {
      id: "kv_prov",
      component: "KeyValueList",
      rows: [
        { label: "Catalog ID", value: ONE_A2UI_CATALOG },
        { label: "Synced primitives", value: `${ONE_A2UI_CATALOG_COMPONENTS.length} registered` },
      ],
    },
    { id: "sep", component: "SeparatorLine", orientation: "horizontal" },
    {
      id: "loading_row",
      component: "ComparisonGrid",
      columns: 2,
      children: ["skel", "spin"],
    },
    { id: "skel", component: "SkeletonPlaceholder", lines: 2 },
    { id: "spin", component: "SpinnerIndicator", label: "Verifying Vault key" },
    {
      id: "empty_sample",
      component: "EmptyState",
      title: "No other pending advisor requests",
      description: "New incoming asks arrive at 0 LLM tokens until you tap Check with One.",
      capabilityAccent: "consent",
      action: { label: "Browse connections", intent: "open_connections", variant: "outline" },
    },
  ]);
}

function buildOverlaysMatrixSurface(): A2uiSurface {
  return buildSurface("matrix_overlays_containers", [
    {
      id: "root",
      component: "SurfaceCard",
      title: "Portaled Overlays, Tabs, ScrollArea & Command",
      subtitle: "Radix/Vaul portals stay intact for --z-* layering across Web and iOS.",
      capabilityAccent: "neutral",
      children: ["overlay_row", "tabs", "scroll_box", "command_box", "carousel"],
    },
    {
      id: "overlay_row",
      component: "SectionStack",
      direction: "horizontal",
      gap: "tight",
      children: [
        "dlg",
        "sheet",
        "drawer",
        "alert_dlg",
        "pop",
        "hover",
        "menu",
      ],
    },
    {
      id: "dlg",
      component: "DialogSurface",
      triggerLabel: "Dialog",
      title: "Scoped access terms",
      description: "Verified Radix Dialog portal.",
      children: ["dlg_body"],
    },
    { id: "dlg_body", component: "TextBlock", text: "Access expires automatically after 7 days.", emphasis: "muted" },
    {
      id: "sheet",
      component: "SheetSurface",
      triggerLabel: "Sheet",
      title: "Statement inspector",
      description: "Side sheet backed by Radix Dialog.",
      side: "right",
      children: ["sheet_body"],
    },
    { id: "sheet_body", component: "TextBlock", text: "Inspect encrypted metadata before release.", emphasis: "muted" },
    {
      id: "drawer",
      component: "DrawerSurface",
      triggerLabel: "Drawer",
      title: "Quick mobile action",
      description: "Touch-native Vaul bottom drawer.",
      children: ["drawer_body"],
    },
    { id: "drawer_body", component: "TextBlock", text: "Swipe down to dismiss cleanly.", emphasis: "muted" },
    {
      id: "alert_dlg",
      component: "AlertDialogSurface",
      triggerLabel: "AlertDialog",
      title: "Revoke advisor access?",
      description: "Immediately ends Chris's read access to this Vault Blob.",
      confirmLabel: "Revoke now",
      cancelLabel: "Keep access",
      confirmIntent: "confirm_revoke_access",
      destructive: true,
    },
    {
      id: "pop",
      component: "PopoverSurface",
      triggerLabel: "Popover",
      children: ["pop_body"],
    },
    { id: "pop_body", component: "TextBlock", text: "Popover rendered on --z-transient.", emphasis: "muted" },
    {
      id: "hover",
      component: "HoverCardSurface",
      triggerLabel: "HoverCard",
      title: "Charles Schwab",
      description: "Verified brokerage custodian",
      meta: "PDF + Plaid supported",
    },
    {
      id: "menu",
      component: "DropdownMenuControl",
      triggerLabel: "Actions menu",
      items: [
        { label: "Download encrypted copy", intent: "download_copy" },
        { label: "Share with advisor", intent: "share_copy" },
      ],
    },
    {
      id: "tabs",
      component: "TabsView",
      fieldName: "overlay_demo_tab",
      defaultValue: "overview",
      tabs: [
        { value: "overview", label: "Overview", childId: "tab_a" },
        { value: "audit", label: "Audit log", childId: "tab_b" },
      ],
    },
    { id: "tab_a", component: "TextBlock", text: "TabsView switches panels through Morphy SegmentedTabs.", emphasis: "muted" },
    { id: "tab_b", component: "TextBlock", text: "All tab switches stay typed inside the A2UI bridge.", emphasis: "muted" },
    {
      id: "scroll_box",
      component: "ScrollAreaBox",
      maxHeightPx: 96,
      children: ["scroll_a", "scroll_b", "scroll_c"],
    },
    { id: "scroll_a", component: "TextBlock", text: "2026-11-28 · Statement encrypted in Vault Blob Store", emphasis: "muted" },
    { id: "scroll_b", component: "TextBlock", text: "2026-11-28 · Zero-token arrival delivered to Manish", emphasis: "muted" },
    { id: "scroll_c", component: "TextBlock", text: "2026-11-28 · Chris sent open-ended request", emphasis: "muted" },
    {
      id: "command_box",
      component: "CommandSurface",
      placeholder: "Filter A2UI actions...",
      items: [
        { label: "Fetch Schwab PDF in Confidential Browser", intent: "cmd_fetch_schwab" },
        { label: "Connect Plaid Investments", intent: "cmd_connect_plaid" },
      ],
    },
    {
      id: "carousel",
      component: "CarouselDeck",
      label: "Statement slides",
      children: ["slide_1", "slide_2"],
    },
    {
      id: "slide_1",
      component: "DocumentPreviewTile",
      fileName: "schwab-oct-2026.pdf",
      subtitle: "October statement",
      badge: "PDF",
    },
    {
      id: "slide_2",
      component: "DocumentPreviewTile",
      fileName: "schwab-nov-2026.pdf",
      subtitle: "November statement",
      badge: "PDF",
    },
  ]);
}

function buildChartsMatrixSurface(): A2uiSurface {
  return buildSurface(
    "matrix_charts_tables",
    [
      {
        id: "root",
        component: "SurfaceCard",
        title: "Tables, Pagination & Recharts Visualizations",
        subtitle: "Built directly on SurfaceDataTableShell and ChartContainer tokens.",
        capabilityAccent: "finance",
        children: ["tbl", "pager", "ts", "bar"],
      },
      {
        id: "tbl",
        component: "DataTable",
        label: "Sample statements",
        columns: ["Account", "Period", "Status"],
        rows: { "@path": "/rows" },
        previewRows: 3,
      },
      {
        id: "pager",
        component: "PaginationBar",
        page: 1,
        totalPages: 3,
        intentPrefix: "statements_page",
      },
      {
        id: "ts",
        component: "TimeSeriesChart",
        label: "Quarterly net liquid value",
        unit: "k",
        delayed: true,
        points: { "@path": "/series" },
      },
      {
        id: "bar",
        component: "BarChart",
        label: "Statements archived per quarter",
        bars: { "@path": "/bars" },
      },
    ],
    {
      rows: [
        ["Schwab Individual (...4821)", "Nov 2026", "Vault Blob"],
        ["Schwab Roth IRA (...9910)", "Nov 2026", "Vault Blob"],
        ["Fidelity 401k (...1104)", "Oct 2026", "Plaid Synced"],
      ],
      series: [
        { label: "Q1", value: 118 },
        { label: "Q2", value: 129 },
        { label: "Q3", value: 138 },
        { label: "Q4", value: 149 },
      ],
      bars: [
        { label: "Q1", value: 3 },
        { label: "Q2", value: 4 },
        { label: "Q3", value: 4 },
        { label: "Q4", value: 6 },
      ],
    },
  );
}

export function A2uiCatalogMatrixSpecimen({
  onActionLog,
}: {
  onActionLog?: (message: string) => void;
}) {
  const [activeTab, setActiveTab] = useState<MatrixTab>("journeys");
  const [journeyTab, setJourneyTab] = useState<JourneyTab>("ria_statement");
  const [riaStage, setRiaStage] = useState<RiaStage>("chris_ask");
  const bridgeRef = useRef<A2uiAgentBridgeInstance | null>(null);
  const [bridgeSnapshot, setBridgeSnapshot] = useState<A2uiBridgeSnapshot | null>(null);
  const [bridgeResult, setBridgeResult] = useState<A2uiBridgeActResult | null>(null);

  const surfaces = useMemo(
    () => ({
      ria: {
        chris_ask: buildRiaJourneySurface("chris_ask"),
        manish_arrival: buildRiaJourneySurface("manish_arrival"),
        manish_fulfill: buildRiaJourneySurface("manish_fulfill"),
        vault_release: buildRiaJourneySurface("vault_release"),
      },
      computer_use: buildComputerUseJourneySurface(),
      daily_owner: buildDailyOwnerJourneySurface(),
      inputs: buildInputsMatrixSurface(),
      display: buildDisplayMatrixSurface(),
      overlays: buildOverlaysMatrixSurface(),
      charts: buildChartsMatrixSurface(),
    }),
    [],
  );

  const activeSurfaceEntry = useMemo(() => {
    if (activeTab === "journeys") {
      if (journeyTab === "ria_statement") {
        return {
          id: `journey_ria_${riaStage}`,
          surface: surfaces.ria[riaStage],
        };
      }
      if (journeyTab === "computer_use") {
        return {
          id: "journey_computer_use_browser",
          surface: surfaces.computer_use,
        };
      }
      return {
        id: "journey_daily_owner_brief",
        surface: surfaces.daily_owner,
      };
    }
    return {
      id: `matrix_${activeTab}`,
      surface: surfaces[activeTab],
    };
  }, [activeTab, journeyTab, riaStage, surfaces]);

  const handleBridgeReady = useCallback((bridge: A2uiAgentBridgeInstance) => {
    bridgeRef.current = bridge;
    setBridgeSnapshot(bridge.snapshot());
    setBridgeResult(null);
  }, []);

  const handleSurfaceAction = useCallback(
    (
      surfaceId: string,
      intent: string,
      payload: { fieldValues: Record<string, unknown>; secretRefsPresent: string[] },
    ) => {
      onActionLog?.(
        `A2UI action "${intent}" on ${surfaceId} (${Object.keys(payload.fieldValues).length} fields, ${payload.secretRefsPresent.length} secretRefs sealed)`,
      );
      if (intent === "confirm_open_ended_request") setRiaStage("manish_arrival");
      else if (intent === "engage_open_ended_request") setRiaStage("manish_fulfill");
      else if (intent === "start_fulfillment_path") setRiaStage("vault_release");
      else if (intent === "back_to_arrival") setRiaStage("manish_arrival");
    },
    [onActionLog],
  );

  const handleCaptureSnapshot = useCallback(() => {
    if (!bridgeRef.current) return;
    setBridgeSnapshot(bridgeRef.current.snapshot());
  }, []);

  const handleRunBatchedAct = useCallback(async () => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const snap = bridge.snapshot();
    const firstSurface = snap.surfaces[0];
    if (!firstSurface) return;

    const steps = firstSurface.fields.slice(0, 4).map((field) => {
      if (field.secret) {
        return {
          ref: field.ref,
          action: "setValue" as const,
          args: ["model-attempted-plaintext"],
        };
      }
      if (field.component === "SwitchRow") {
        return { ref: field.ref, action: "toggle" as const };
      }
      if (field.component === "CurrencyField") {
        return { ref: field.ref, action: "setValue" as const, args: [50] };
      }
      if (field.component === "SegmentedFilter") {
        return { ref: field.ref, action: "select" as const, args: ["either"] };
      }
      if (field.component === "SliderField") {
        return { ref: field.ref, action: "setValue" as const, args: [14] };
      }
      return { ref: field.ref, action: "setValue" as const, args: ["Updated via batched bridge"] };
    });

    const outcome = await bridge.act({
      steps,
      allow: (_step, target) => !("requiresConfirmation" in target && target.requiresConfirmation),
    });
    setBridgeResult(outcome);
    setBridgeSnapshot(outcome.snapshot);
    onActionLog?.(
      `Semantic Bridge batched act: ${outcome.appliedCount}/${outcome.results.length} steps applied`,
    );
  }, [onActionLog]);

  const axSummary = useMemo(
    () => (bridgeSnapshot ? toMorphyAxA2uiSummary(bridgeSnapshot) : null),
    [bridgeSnapshot],
  );

  return (
    <div className="space-y-4" data-testid="morphy-one-a2ui-matrix">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">{ONE_A2UI_CATALOG}</Badge>
          <Badge variant="secondary">
            {ONE_A2UI_CATALOG_COMPONENTS.length} synced components
          </Badge>
          <Badge variant="secondary">46/46 shadcn primitives</Badge>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="a2ui-bridge-snapshot-btn"
            onClick={handleCaptureSnapshot}
          >
            Snapshot
          </Button>
          <Button
            type="button"
            size="xs"
            variant="secondary"
            data-testid="a2ui-bridge-act-btn"
            onClick={() => void handleRunBatchedAct()}
          >
            Run Batched Act
          </Button>
        </div>
      </div>

      <SegmentedTabs
        variant="filter"
        value={activeTab}
        ariaLabel="Morphy-One A2UI catalog views"
        className="overscroll-x-contain pb-1 [&_button]:h-11 [&_button]:min-h-11 [&_button]:shrink-0 [&_button]:whitespace-nowrap [&_button]:px-3.5 sm:[&_button]:h-9 sm:[&_button]:min-h-9 [&_button>span]:text-one-action"
        options={[
          { value: "journeys", label: "3 Golden Journeys" },
          { value: "inputs", label: "Inputs & Secrets" },
          { value: "display", label: "Identity & Status" },
          { value: "overlays", label: "Overlays & Portals" },
          { value: "charts", label: "Tables & Charts" },
        ]}
        onValueChange={(next) => setActiveTab(next as MatrixTab)}
      />

      {activeTab === "journeys" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: "ria_statement", label: "1. Scope & Statement Sharing" },
                { id: "computer_use", label: "2. Computer Use Browser" },
                { id: "daily_owner", label: "3. Core Owner Daily" },
              ] as const
            ).map((item) => (
              <Button
                key={item.id}
                type="button"
                size="xs"
                data-testid={`a2ui-journey-${item.id}`}
                variant={journeyTab === item.id ? "default" : "outline"}
                onClick={() => setJourneyTab(item.id)}
              >
                {item.label}
              </Button>
            ))}
          </div>

          {journeyTab === "ria_statement" ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: "chris_ask", label: "Chris Ask" },
                  { id: "manish_arrival", label: "Manish Arrival (0 tokens)" },
                  { id: "manish_fulfill", label: "Fulfillment Choice" },
                  { id: "vault_release", label: "Vault Blob Release" },
                ] as const
              ).map((step) => (
                <Button
                  key={step.id}
                  type="button"
                  size="xs"
                  data-testid={`a2ui-ria-stage-${step.id}`}
                  variant={riaStage === step.id ? "secondary" : "ghost"}
                  onClick={() => setRiaStage(step.id)}
                >
                  {step.label}
                </Button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <A2uiSurfaceView
        key={activeSurfaceEntry.id}
        surfaceId={activeSurfaceEntry.id}
        surface={activeSurfaceEntry.surface}
        onSurfaceAction={handleSurfaceAction}
        onFollowUpPrompt={(prompt) => onActionLog?.(`Follow-up prompt: "${prompt}"`)}
        onBridgeReady={handleBridgeReady}
      />

      {bridgeSnapshot ? (
        <div
          data-testid="a2ui-bridge-inspector"
          className="space-y-2 rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] p-3 text-one-caption"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-foreground">
              Semantic Agent Bridge · Redacted Snapshot
            </span>
            {axSummary ? (
              <span className="text-muted-foreground tabular-nums">
                {axSummary.visible_control_ids.length} controls ·{" "}
                {axSummary.available_action_ids.length} actions ·{" "}
                {axSummary.redacted_secret_field_count} secretRef redacted
              </span>
            ) : null}
          </div>
          {bridgeResult ? (
            <div
              data-testid="a2ui-bridge-result"
              className="rounded-lg border border-[color:var(--app-card-border-standard)] bg-background/60 px-2.5 py-2 font-mono text-foreground"
              style={{
                fontSize: "var(--one-type-caption-size)",
                lineHeight: "var(--one-type-caption-line)",
              }}
            >
              {bridgeResult.results
                .map((r) => `${r.ref} -> ${r.status}${r.reason ? ` (${r.reason})` : ""}`)
                .join(" | ")}
            </div>
          ) : null}
          <pre
            className="max-h-40 overflow-auto rounded-lg border border-[color:var(--app-card-border-standard)] bg-background/60 p-2 font-mono text-muted-foreground"
            style={{
              fontSize: "var(--one-type-caption-size)",
              lineHeight: "var(--one-type-caption-line)",
            }}
          >
            {JSON.stringify(bridgeSnapshot, null, 2)}
          </pre>
        </div>
      ) : null}
    </div>
  );
}
