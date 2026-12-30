"use client";

import { useState } from "react";

import { A2uiSurfaceView } from "@/components/a2ui/a2ui-surface-view";
import { AgentMarkdown } from "@/components/agent/agent-markdown";
import { OneModelConnection } from "@/components/agent/one-model-connection";
import { OneThinkingIndicator } from "@/components/agent/one-thinking-indicator";
import { EmailIdentityMark } from "@/components/app-ui/email-identity-mark";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { type A2uiSurface } from "@/lib/a2ui/surface-store";
import { AGENT_WAKE_MESSAGES } from "@/lib/boot/boot-sequence";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import {
  AudioLines,
  Bell,
  BOTTOM_NAVIGATION_ICONS,
  CameraIcon as Camera,
  FileUp,
  FolderLock,
  Image as ImageIcon,
  Keyboard,
  Loader2,
  Plus,
  Search,
  Send,
  X,
} from "@/components/icons";
import { PROFILE_ICONS } from "@/components/icons/profile-icons";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { SegmentedPill, SegmentedTabs } from "@hushh/morphy/ui";
import { cn } from "@/lib/utils";

const LAB_ACCENT_MARKDOWN = `## Executive Pulse

> **Quiet luxury signal:** Every heading, bullet, table header, citation, and chart inherits your active **hussh accent** without heavy visual noise.

### Key Highlights
- **Zero-knowledge privacy:** Encrypted personal memory stays sealed on your device until unlocked.
- **Live ADK orchestration:** Tool traces, reasoning capsules, and A2UI cards stream at 60-120fps.

| Surface | Accent Cue | Motion Budget | Latency |
| --- | --- | --- | ---: |
| Chat Markdown | Accent bars, bullets, callouts | GPU only | 0ms |
| A2UI Cards | Top rim sheen, gradient charts | Compositor | 16ms |
| Top Mask Bar | 26px frosted glass dissolve | Unified CSS | 0ms |`;

const LAB_A2UI_SURFACE: A2uiSurface = {
  dataModel: {
    trend: [
      { label: "Mon", value: 142 },
      { label: "Tue", value: 158 },
      { label: "Wed", value: 151 },
      { label: "Thu", value: 174 },
      { label: "Fri", value: 189 },
      { label: "Sat", value: 204 },
    ],
    allocation: [
      { name: "Private Cloud", value: 52, displayValue: "52%" },
      { name: "On-Device", value: 28, displayValue: "28%" },
      { name: "Connectors", value: 20, displayValue: "20%" },
    ],
  },
  components: new Map([
    [
      "root",
      {
        id: "root",
        component: "SurfaceCard",
        capabilityAccent: "finance",
        title: "Personal Agent Snapshot",
        subtitle: "Live ADK-compatible A2UI template infused with hussh accents",
        institutionBadge: { name: "hussh One", subtitle: "Verified", monogram: "H1" },
        children: ["metrics", "trendChart", "allocation", "actions", "followups"],
      },
    ],
    [
      "metrics",
      {
        id: "metrics",
        component: "MetricStrip",
        items: [
          { label: "Response P50", value: "380ms", delta: "-18%", semanticRole: "success" },
          { label: "Memory Facts", value: "128", delta: "+12 today", semanticRole: "action" },
          { label: "Active Grants", value: "4", delta: "All scoped", semanticRole: "neutral" },
          { label: "Frame Pacing", value: "120Hz", delta: "0 drops", semanticRole: "success" },
        ],
      },
    ],
    [
      "trendChart",
      {
        id: "trendChart",
        component: "TimeSeriesChart",
        label: "Weekly Agent Velocity",
        unit: "ops",
        points: { "@path": "/trend" },
      },
    ],
    [
      "allocation",
      {
        id: "allocation",
        component: "AllocationBar",
        label: "Execution Split",
        items: { "@path": "/allocation" },
      },
    ],
    [
      "actions",
      {
        id: "actions",
        component: "ActionRow",
        align: "end",
        actions: [
          { id: "deny-demo", label: "Deny", intent: "demo:deny", semanticRole: "danger", density: "compact" },
          { id: "allow-demo", label: "Allow", intent: "demo:allow", semanticRole: "success", density: "compact" },
          { id: "primary-demo", label: "Open Details", intent: "demo:open", variant: "primary", density: "compact" },
        ],
      },
    ],
    [
      "followups",
      {
        id: "followups",
        component: "FollowUpChips",
        chips: [
          { label: "Compare Gmail vs Calendar speed", prompt: "Compare Gmail vs Calendar speed" },
          { label: "Inspect memory usage", prompt: "Inspect memory usage" },
          { label: "Review active grants", prompt: "Review active grants" },
        ],
      },
    ],
  ]),
};

function LabSection({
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
    <section
      className="space-y-3"
      data-testid={`storybook-section-${eyebrow.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`}
    >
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

const CONNECT_LAB_PEOPLE = [
  { name: "Ankit Kumar Singh", handle: "@ankit", detail: "Direct sharing active · Ask first" },
  { name: "Neelesh Meena", handle: "@neelesh", detail: "Connected · 2 shared scopes" },
  { name: "Manish Sainani", handle: "@manish", detail: "Connected · Ask first by default" },
  { name: "Justin Sun", handle: "@justin", detail: "Connected · Portfolio summary shared" },
  { name: "Kushal Labs", handle: "@kushal-labs", detail: "Connected · Developer circle" },
] as const;

export function CoreLabSpecimens({
  onAction,
}: {
  onAction?: (label: string) => void;
}) {
  const [showRailGuides, setShowRailGuides] = useState(true);
  const [connectTab, setConnectTab] = useState<"connections" | "discover" | "circles">("connections");
  const [connectQuery, setConnectQuery] = useState("");
  const [dockTab, setDockTab] = useState("chat");
  const [dockMode, setDockMode] = useState<"composer" | "voice">("composer");
  const [ribbonRetrying, setRibbonRetrying] = useState(false);
  const [wakeMessageIndex, setWakeMessageIndex] = useState(1);
  const [bootMorphed, setBootMorphed] = useState(false);
  const [demoAttachSheetOpen, setDemoAttachSheetOpen] = useState(false);
  const [demoSidePaneOpen, setDemoSidePaneOpen] = useState(false);
  const [demoDialogOpen, setDemoDialogOpen] = useState(false);
  const [demoPopoverOpen, setDemoPopoverOpen] = useState(false);

  const filteredConnectPeople = CONNECT_LAB_PEOPLE.filter((person) =>
    !connectQuery.trim()
      ? true
      : `${person.name} ${person.handle}`.toLowerCase().includes(connectQuery.trim().toLowerCase()),
  );

  return (
    <div className="space-y-8" data-testid="storybook-core-lab-specimens">
      {/* Specimen 06: Google Sans Flex Typography & Optical Sizing */}
      <LabSection
        eyebrow="06 · Typography"
        title="Self-Hosted Google Sans Flex (SIL OFL 1.1)"
        description="Local variable font preloaded on byte 0 with metric-matched fallback. Zero third-party font CDN latency and continuous weights from 400 to 700."
      >
        <div className="rounded-[16px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            {[
              { weight: "font-normal", tag: "400 Regular", sample: "Your account, preferences, and privacy controls." },
              { weight: "font-medium", tag: "500 Medium", sample: "Gemini 4 Hydrogen · Connections · Appearance" },
              { weight: "font-semibold", tag: "600 Semibold", sample: "Kushal Trivedi · Net Worth Score · Attach to One" },
              { weight: "font-bold", tag: "700 Bold", sample: "Profile · $184,767.42 · One Personal Agent" },
            ].map((row) => (
              <div
                key={row.tag}
                className="rounded-xl border border-[color:var(--app-card-border-standard)] bg-muted/40 px-3.5 py-2.5"
              >
                <p className="text-one-action uppercase text-[color:var(--app-secondary-label)]">
                  {row.tag}
                </p>
                <p
                  className={cn("mt-1 tabular-nums text-foreground", row.weight)}
                  style={{
                    fontSize: "var(--one-type-body-size)",
                    lineHeight: "var(--one-type-body-line)",
                  }}
                >
                  {row.sample}
                </p>
              </div>
            ))}
          </div>
        </div>
      </LabSection>

      {/* Specimen 07: Unified 20px Side-Pane Rail Inspector */}
      <LabSection
        eyebrow="07 · Side-Pane Symmetry"
        title="Unified 20px Rail Inspector (430px Flush Drawer)"
        description="Header title, avatar, Net Worth card, section headings, and row icons lock onto x=20px; row titles and hairline dividers lock onto x=52px. Toggle guides to verify."
      >
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-one-caption text-[color:var(--app-secondary-label)]">
              Guides: <strong className="text-rose-500">20px primary rail</strong> ·{" "}
              <strong className="text-sky-500">52px label &amp; divider rail</strong>
            </span>
            <Button
              type="button"
              size="xs"
              variant={showRailGuides ? "default" : "outline"}
              data-testid="storybook-toggle-rail-guides"
              onClick={() => setShowRailGuides((prev) => !prev)}
            >
              {showRailGuides ? "Hide rail guides" : "Show rail guides"}
            </Button>
          </div>

          <div
            data-testid="storybook-profile-rail-specimen"
            className="relative mx-auto w-full max-w-[430px] overflow-hidden rounded-l-[12px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--background)] shadow-[-12px_0_32px_rgba(15,23,42,0.10)]"
          >
            {showRailGuides ? (
              <>
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-[20px] z-20 w-px bg-rose-500/55"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 left-[52px] z-20 w-px bg-sky-500/50"
                />
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-y-0 right-[20px] z-20 w-px bg-rose-500/55"
                />
              </>
            ) : null}

            {/* Simulated flush drawer header */}
            <div className="flex items-start justify-between border-b border-[color:var(--app-separator)] px-[20px] py-4">
              <div>
                <p className="text-one-title text-foreground">
                  Profile
                </p>
                <p className="mt-1 text-one-caption text-[color:var(--app-secondary-label)]">
                  Your account, preferences, and privacy controls.
                </p>
              </div>
              <span className="inline-flex size-9 items-center justify-center rounded-full bg-[color:var(--app-neutral-fill)] text-foreground">
                <X className="size-4" aria-hidden="true" />
              </span>
            </div>

            {/* Simulated unified 20px body */}
            <div className="space-y-4 px-[20px] py-4">
              <div className="flex items-center gap-3">
                <div className="flex size-11 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent)]/15 text-one-label text-[color:var(--app-accent)]">
                  KT
                </div>
                <div className="min-w-0 flex-1">
                  <p className="break-words text-one-title text-foreground">
                    Kushal Trivedi
                  </p>
                  <div className="mt-0.5 flex items-center gap-1.5 text-one-caption text-[color:var(--app-secondary-label)]">
                    <EmailIdentityMark email="kushaltrivedi1711@gmail.com" providerId="google.com" size={14} />
                    <span className="break-words">kushaltrivedi1711@gmail.com</span>
                  </div>
                </div>
              </div>

              <div className="rounded-[14px] border border-emerald-700 bg-[#102c23] p-4 text-[#f2efe3]">
                <p className="text-one-heading">Net Worth Score</p>
                <p className="mt-1 text-one-title tabular-nums text-[#f0c95c]">$184,767</p>
              </div>

              <div>
                <p className="mb-1.5 text-one-action text-[color:var(--app-secondary-label)]">
                  Your settings
                </p>
                <SettingsGroup separatorInset rowSizing="uniform">
                  <SettingsRow
                    icon={PROFILE_ICONS.account}
                    iconTone="capability"
                    title="Your account"
                    chevron
                    onClick={() => onAction?.("Specimen: Your account")}
                  />
                  <SettingsRow
                    icon={PROFILE_ICONS.connectors}
                    iconTone="capability"
                    title="Connectors"
                    chevron
                    onClick={() => onAction?.("Specimen: Connectors")}
                  />
                  <SettingsRow
                    icon={PROFILE_ICONS.hosting}
                    iconTone="capability"
                    title="Hosting"
                    chevron
                    onClick={() => onAction?.("Specimen: Hosting (Cloud icon)")}
                  />
                  <SettingsRow
                    icon={PROFILE_ICONS.security}
                    iconTone="capability"
                    title="Security & privacy"
                    chevron
                    onClick={() => onAction?.("Specimen: Security & privacy")}
                  />
                </SettingsGroup>
              </div>
            </div>
          </div>
        </div>
      </LabSection>

      {/* Specimen 08: Two-Tier Overlay & Scrim Matrix */}
      <LabSection
        eyebrow="08 · Overlays & Scrims"
        title="Two-Tier Scrim Matrix & Frosted Popovers"
        description="Launch real production primitives side by side: clean dim-only scrim for flush side panes versus subtle 4px frosted scrim for Attach to One, popovers, and dialogs."
      >
        <div className="flex flex-wrap items-center gap-2.5 rounded-[16px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4">
          {/* Flush Side Pane (dim only) */}
          <Sheet open={demoSidePaneOpen} onOpenChange={setDemoSidePaneOpen} modal>
            <SheetTrigger asChild>
              <Button size="sm" variant="outline" data-testid="storybook-open-side-pane">
                Launch Side Pane (Clean Dim)
              </Button>
            </SheetTrigger>
            <SheetContent
              side="right"
              overlayClassName="profile-pane-scrim"
              className="profile-pane-sheet p-5"
            >
              <SheetHeader className="text-left">
                <SheetTitle>Flush Edge Drawer</SheetTitle>
                <SheetDescription>
                  Clean dim scrim without heavy 12px full-screen blur wash, 12px inner corner radius, zero scroll-lock shift.
                </SheetDescription>
              </SheetHeader>
            </SheetContent>
          </Sheet>

          {/* Attach to One Modal Sheet (dim + subtle 4px blur) */}
          <Sheet open={demoAttachSheetOpen} onOpenChange={setDemoAttachSheetOpen} modal>
            <SheetTrigger asChild>
              <Button size="sm" variant="outline" data-testid="storybook-open-attach-sheet">
                Launch Attach Sheet (4px Scrim)
              </Button>
            </SheetTrigger>
            <SheetContent
              side="bottom"
              className="mx-auto rounded-t-[24px] border-t border-[color:var(--app-separator)] bg-[color:var(--app-surface-elevated,var(--background))]/95 px-4 pb-6 pt-3 backdrop-blur-xl sm:max-w-lg"
            >
              <SheetHeader className="pb-2 text-left">
                <SheetTitle className="text-one-title">Attach to One</SheetTitle>
                <SheetDescription className="text-one-caption text-[color:var(--app-secondary-label)]">
                  Modal sheet with canonical 4px frosted scrim and tactile press ripples.
                </SheetDescription>
              </SheetHeader>
              <div className="divide-y divide-[color:var(--app-separator)] overflow-hidden rounded-[16px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)]">
                {[
                  { icon: Camera, label: "Camera", sub: "Capture a document, whiteboard, or photo" },
                  { icon: ImageIcon, label: "Photos", sub: "Choose images from your library" },
                  { icon: FileUp, label: "Files", sub: "PDF, audio, CSV, Excel, Markdown, code, or ZIP" },
                  { icon: FolderLock, label: "One Files", sub: "Attach from your encrypted Files library" },
                ].map((item) => {
                  const IconComp = item.icon;
                  return (
                    <button
                      key={item.label}
                      type="button"
                      onClick={() => {
                        setDemoAttachSheetOpen(false);
                        onAction?.(`Attach: ${item.label}`);
                      }}
                      className="relative flex w-full items-center gap-3 overflow-hidden px-3 py-2.5 text-left transition-colors hover:bg-foreground/[0.045] active:duration-0 active:bg-foreground/[0.075]"
                    >
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-[11px] bg-[color:var(--app-neutral-fill)] text-foreground">
                        <IconComp className="size-[18px]" aria-hidden="true" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block break-words text-one-label text-foreground">
                          {item.label}
                        </span>
                        <span className="block break-words text-one-caption text-[color:var(--app-secondary-label)]">
                          {item.sub}
                        </span>
                      </span>
                      <MaterialRipple variant="none" effect="fade" disableHover />
                    </button>
                  );
                })}
              </div>
            </SheetContent>
          </Sheet>

          {/* Translucent Popover with Backdrop */}
          <Popover open={demoPopoverOpen} onOpenChange={setDemoPopoverOpen}>
            <PopoverTrigger asChild>
              <Button size="sm" variant="outline" data-testid="storybook-open-popover">
                Launch Frosted Popover
              </Button>
            </PopoverTrigger>
            <PopoverContent
              withBackdrop
              side="top"
              align="start"
              sideOffset={10}
              className="w-72 rounded-[20px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)]/92 p-3 shadow-[var(--app-card-shadow-feature)] backdrop-blur-xl"
            >
              <p className="text-one-heading text-foreground">Attach to One Popover</p>
              <p className="mt-1 text-one-caption text-[color:var(--app-secondary-label)]">
                Translucent frosted popover card paired with canonical 4px scrim.
              </p>
            </PopoverContent>
          </Popover>

          {/* Modal Dialog */}
          <Dialog open={demoDialogOpen} onOpenChange={setDemoDialogOpen} modal>
            <DialogTrigger asChild>
              <Button size="sm" variant="outline" data-testid="storybook-open-dialog">
                Launch Modal Dialog
              </Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-md">
              <DialogHeader>
                <DialogTitle>Modal Dialog Scrim</DialogTitle>
                <DialogDescription>
                  Verified modal dialog with subtle 4px dim scrim and zero horizontal scrollbar jump.
                </DialogDescription>
              </DialogHeader>
            </DialogContent>
          </Dialog>
        </div>
      </LabSection>

      {/* Specimen 09: Header Chrome & Gemini 4 Hydrogen Badge */}
      <LabSection
        eyebrow="09 · Model Identity"
        title="Gemini 4 Hydrogen Badge & Responsive Denotation"
        description="Owner-scoped SWR cache keeps the badge painted on Frame 0 across route switches. Standard widths show full 'Gemini 4 Hydrogen'; tight mobile headers cleanly show 'Gemini 4 · H'."
      >
        <div className="space-y-3 rounded-[16px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <OneModelConnection
              connection={{
                user_id: "specimen",
                selected_model: null,
                effective_model: "gemini-4-hydrogen",
                source: "owner_pod",
                choices: [],
                effective_provider: "gemini",
                verification: "previously_verified",
              }}
            />
            <OneModelConnection
              connection={{
                user_id: "specimen",
                selected_model: null,
                effective_model: "gemini-2.5-flash",
                source: "owner_pod",
                choices: [],
                effective_provider: "gemini",
                verification: "previously_verified",
              }}
            />
            <OneModelConnection
              connection={{
                user_id: "specimen",
                selected_model: null,
                effective_model: "one-chat",
                source: "owner_pod",
                choices: [],
                effective_provider: "azure_openai",
                verification: "previously_verified",
              }}
            />
          </div>
          <p className="text-one-caption text-[color:var(--app-secondary-label)]">
            Accessible label always announces full identity: <code>One&apos;s AI: Gemini 4 Hydrogen</code>.
          </p>
        </div>
      </LabSection>

      {/* Specimen 10: Core Tactile Ripples & Hover Matrix */}
      <LabSection
        eyebrow="10 · Tactile Feedback"
        title="GPU-Composited Ripples & Accent Hover Matrix"
        description="Every core trigger pairs fine-pointer hover contrast with Frame-1 0ms active feedback and clipped GPU ripples without double halos."
      >
        <div className="flex flex-wrap items-center gap-3 rounded-[16px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4">
          <ShellActionSurface
            variant="accent"
            aria-label="Send message demo"
            className="size-11"
            onClick={() => onAction?.("Accent Send CTA (ripple)")}
          >
            <Send className="size-4" aria-hidden="true" />
          </ShellActionSurface>
          <ShellActionSurface
            aria-label="Attach demo"
            className="size-11"
            onClick={() => onAction?.("Neutral ShellActionSurface (ripple)")}
          >
            <Plus className="size-5" aria-hidden="true" />
          </ShellActionSurface>
          <Button
            type="button"
            onClick={() => onAction?.("Primary Button")}
          >
            Primary Action
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => onAction?.("Outline Button")}
          >
            Secondary Action
          </Button>
        </div>
      </LabSection>

      {/* Specimen 11: Canonical Connect Segmented Tab Architecture */}
      <LabSection
        eyebrow="11 · Canonical Tab Grammar"
        title="Unified Connect Segmented Strip Across Hubs & Drawers"
        description="Single 36px rounded segmented track shared across Connect, Finance, Calendar, Location, Wallet, Consent, Circles, and the One Profile drawer (Activity, Tasks, Profile) with zero per-tab layout mutation."
      >
        <div className="overflow-hidden rounded-[18px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--background)]">
          <div className="space-y-3 border-b border-[color:var(--app-separator)] bg-[color:var(--background)] px-4 py-3.5">
            <SegmentedTabs
              value={connectTab}
              onValueChange={(next) => setConnectTab(next as "connections" | "discover" | "circles")}
              ariaLabel="Connect views specimen"
              className="[&_[data-testid=segmented-tabs-indicator]>span]:!bg-[color:var(--app-segmented-active-surface)] [&_[data-testid=segmented-tabs-indicator]>span]:!shadow-[var(--app-segmented-active-shadow)]"
              options={[
                { value: "connections", label: "Connections 9" },
                { value: "discover", label: "Discover" },
                { value: "circles", label: "Circles" },
              ]}
            />
            <div className="relative flex items-center">
              <Search
                className="pointer-events-none absolute left-3.5 size-4 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                value={connectQuery}
                onChange={(event) => setConnectQuery(event.target.value)}
                placeholder="Search people by name or handle"
                className="h-10 rounded-full border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] pl-9 text-one-body shadow-none focus-visible:border-[color:var(--app-accent)]/60"
              />
            </div>
          </div>
          <div className="max-h-56 divide-y divide-[color:var(--app-separator)] overflow-y-auto px-4 pb-6 pt-1">
            {filteredConnectPeople.map((person) => (
              <button
                key={person.handle}
                type="button"
                onClick={() => onAction?.(`Connect row: ${person.name}`)}
                className="relative flex w-full items-center justify-between gap-3 overflow-hidden py-3 text-left transition-colors hover:bg-foreground/[0.03] active:duration-0"
              >
                <div className="min-w-0">
                  <p className="break-words text-one-label text-foreground">{person.name}</p>
                  <p className="break-words text-one-caption text-[color:var(--app-secondary-label)]">
                    {person.handle} · {person.detail}
                  </p>
                </div>
                <span className="shrink-0 rounded-full border border-[color:var(--app-card-border-standard)] px-2.5 py-1 text-one-action text-foreground/80">
                  Open
                </span>
                <MaterialRipple variant="none" effect="fade" disableHover />
              </button>
            ))}
          </div>
        </div>
      </LabSection>

      {/* Specimen 12: Modern Bottom Dock, Agent Bar, Composer & Zero-Bounce Ribbon */}
      <LabSection
        eyebrow="12 · Bottom Dock & Recovery Chrome"
        title="Symmetric 60px / 56px Floating Glass Duo & Zero-Bounce Ribbon"
        description="Constant 60px hero Agent Bar (42px concentric left/right bookend orbs, 30px capsule ends) separated by an 8px air cushion above a constant 56px Liquid Glass navigation dock across both mobile stacked and desktop inline styles."
      >
        <div className="space-y-4 rounded-[18px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--background)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant={dockMode === "composer" ? "default" : "outline"}
                onClick={() => setDockMode("composer")}
              >
                Chat Composer
              </Button>
              <Button
                type="button"
                size="xs"
                variant={dockMode === "voice" ? "default" : "outline"}
                onClick={() => setDockMode("voice")}
              >
                Talk to One
              </Button>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => setRibbonRetrying((value) => !value)}
            >
              {ribbonRetrying ? "Settle Ribbon" : "Simulate Retry"}
            </Button>
          </div>

          {/* Zero-bounce notification ribbon specimen */}
          <div
            role="status"
            className="flex items-center gap-3 rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] px-3.5 py-2 shadow-[0_1px_2px_rgba(0,0,0,0.03)]"
          >
            <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] text-[color:var(--app-accent)]">
              {ribbonRetrying ? (
                <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />
              ) : (
                <Bell className="size-3.5" />
              )}
            </span>
            <p className="min-w-0 flex-1 text-one-body text-[color:var(--app-label)]">
              {ribbonRetrying ? "Reconnecting notifications" : "Notifications need to reconnect."}
            </p>
            <button
              type="button"
              disabled={ribbonRetrying}
              onClick={() => setRibbonRetrying(true)}
              className="h-7 min-w-[64px] shrink-0 rounded-full bg-[color:color-mix(in_srgb,var(--app-accent)_12%,transparent)] px-3 text-one-action text-[color:var(--app-accent)] disabled:opacity-60"
            >
              {ribbonRetrying ? "Retrying" : "Retry"}
            </button>
          </div>

          {/* Modern two-tier floating bottom stack */}
          <div className="mx-auto flex w-full max-w-[var(--app-bottom-shell-max-width)] flex-col items-center gap-2 pt-1">
            {dockMode === "composer" ? (
              <div className="bottom-chrome-surface flex min-h-[60px] w-full items-center gap-2 rounded-[1.625rem] p-2">
                <ShellActionSurface
                  variant="icon"
                  aria-label="Attach specimen"
                  className="size-11"
                  onClick={() => onAction?.("Bottom dock: Attach")}
                >
                  <Plus className="size-5" aria-hidden="true" />
                </ShellActionSurface>
                <span className="min-w-0 flex-1 break-words text-one-body text-muted-foreground/75">
                  Message One
                </span>
                <ShellActionSurface
                  variant="accent"
                  aria-label="Voice specimen"
                  className="size-11"
                  onClick={() => onAction?.("Bottom dock: Voice")}
                >
                  <AudioLines className="size-4" aria-hidden="true" />
                </ShellActionSurface>
              </div>
            ) : (
              <div className="bottom-chrome-surface flex min-h-[60px] w-full items-center justify-between gap-2 rounded-[1.875rem] px-[7px]">
                <span className="flex size-[42px] shrink-0 items-center justify-center rounded-full border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-neutral-fill)] text-[color:var(--app-secondary-label)]">
                  <Keyboard className="size-4" aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1 break-words px-1 text-one-body text-[color:var(--app-secondary-label)]">
                  Talk to One
                </span>
                <span className="flex size-[42px] shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_3px_10px_-3px_color-mix(in_srgb,var(--app-accent)_44%,transparent)]">
                  <AudioLines className="size-4" aria-hidden="true" />
                </span>
              </div>
            )}

            <SegmentedPill
              hapticFeedback={false}
              liquidGlide
              size="compact"
              layout="stacked"
              hitArea="segment"
              ripple={false}
              value={dockTab}
              onValueChange={(next) => {
                setDockTab(next);
                onAction?.(`Bottom dock tab: ${next}`);
              }}
              ariaLabel="Modern bottom dock specimen"
              className="kai-bottom-nav-pill relative z-10 w-full chrome-bottom-foreground"
              options={[
                { value: "chat", label: "One", ...BOTTOM_NAVIGATION_ICONS.chat },
                { value: "dashboard", label: "Dashboard", ...BOTTOM_NAVIGATION_ICONS.dashboard },
                { value: "connect", label: "Connect", ...BOTTOM_NAVIGATION_ICONS.connect },
                { value: "feed", label: "Feed", ...BOTTOM_NAVIGATION_ICONS.feed, badge: "dot" },
              ]}
            />
          </div>
        </div>
      </LabSection>

      {/* Specimen 13: Boot-to-Chat Glide & Unified Wake Status Capsule */}
      <LabSection
        eyebrow="13 · Boot-to-Chat Morph"
        title="Unified Wake Status Capsule & Center-to-Header Glide"
        description="Replaces the static boot text with the exact same frosted status capsule used in Chat, pairing playful hussh wake-up lines with breathing accent waves and a GPU glide straight into the Chat top-center header."
      >
        <div className="space-y-4 rounded-[18px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--background)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant={bootMorphed ? "outline" : "default"}
                onClick={() => setBootMorphed((value) => !value)}
                data-testid="storybook-boot-morph-toggle"
              >
                {bootMorphed ? "Reset to Boot Center" : "Replay Boot -> Chat Glide"}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() =>
                  setWakeMessageIndex((current) => (current + 1) % AGENT_WAKE_MESSAGES.length)
                }
              >
                Next wake message ({wakeMessageIndex + 1}/{AGENT_WAKE_MESSAGES.length})
              </Button>
            </div>
            <span className="text-one-action text-[color:var(--app-secondary-label)]">
              {bootMorphed ? "Settled in Chat header" : "Centered wake surface"}
            </span>
          </div>

          <div className="relative h-[260px] overflow-hidden rounded-[16px] border border-[color:var(--app-card-border-standard)] bg-[color:var(--one-chat-canvas,var(--background))]">
            {/* Subtle simulated Chat top-bar chrome that fades in as the boot mark glides up */}
            <div
              className={cn(
                "pointer-events-none absolute inset-x-4 top-3 flex items-center justify-between transition-opacity duration-300",
                bootMorphed ? "opacity-100" : "opacity-0",
              )}
            >
              <span className="flex size-9 items-center justify-center rounded-full border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] text-one-caption text-foreground">
                =
              </span>
              <span className="flex size-9 items-center justify-center rounded-full bg-[color:var(--app-accent)]/15 text-one-action text-[color:var(--app-accent)]">
                KT
              </span>
            </div>

            {/* Gliding hussh mark + breathing sonar waves + unified frosted status capsule */}
            <div
              className="absolute inset-x-0 top-1/2 flex -translate-y-1/2 flex-col items-center gap-3.5 transition-transform duration-[280ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none"
              style={{
                transform: bootMorphed
                  ? "translate3d(0, -78px, 0) scale(0.76)"
                  : "translate3d(0, 0, 0) scale(1)",
              }}
            >
              <div className="relative flex size-20 items-center justify-center">
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute inset-0 rounded-full border-2 border-[color:var(--app-accent)]/40 transition-opacity duration-200",
                    bootMorphed ? "opacity-0" : "motion-safe:animate-ping",
                  )}
                  style={{ animationDuration: "2.4s" }}
                />
                <span
                  aria-hidden="true"
                  className={cn(
                    "absolute inset-2 rounded-full border border-[color:var(--app-accent)]/30 transition-opacity duration-200",
                    bootMorphed ? "opacity-0" : "opacity-100",
                  )}
                />
                <HushhMark className="relative z-10 size-14" />
              </div>

              <div className="boot-status-pill">
                {bootMorphed ? (
                  <span
                    className="boot-status-dot !bg-emerald-500 !shadow-[0_0_0_3px_rgba(16,185,129,0.2)] !animate-none"
                    aria-hidden="true"
                  />
                ) : null}
                <span className="boot-title">
                  {bootMorphed ? "KT · Ready" : AGENT_WAKE_MESSAGES[wakeMessageIndex]}
                </span>
              </div>
            </div>
          </div>
        </div>
      </LabSection>

      {/* 14. Best-in-Class Accent Chat Formatting, Thinking Capsule, Decision Pills & Live A2UI Templates */}
      <LabSection
        eyebrow="Specimen 14 · ADK A2UI, Accent Markdown & Decision Pills"
        title="Accent-Infused Chat Formatting, Thinking Capsule & A2UI Showcase"
        description="Canonical 32px decision pills, luminous thinking shimmer capsule, accent-infused editorial Markdown, and a live ADK-compatible A2UI graphical surface (KPI strip, accent gradient area chart, allocation meter, and follow-up chips)."
      >
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-3.5">
            <OneThinkingIndicator phase="thinking" label="Thinking through your private context" />
            <div className="flex flex-wrap items-center gap-2">
              <Button size="compact" variant="danger">Deny</Button>
              <Button size="compact" variant="success">Allow</Button>
              <Button size="compact" variant="default">Primary</Button>
              <Button size="compact" variant="outline">Secondary</Button>
            </div>
          </div>

          <div className="rounded-2xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-default-solid)] p-4">
            <AgentMarkdown text={LAB_ACCENT_MARKDOWN} />
          </div>

          <A2uiSurfaceView surfaceId="design-lab-a2ui-showcase" surface={LAB_A2UI_SURFACE} />
        </div>
      </LabSection>
    </div>
  );
}
