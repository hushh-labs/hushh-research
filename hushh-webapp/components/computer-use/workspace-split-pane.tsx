"use client";

import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  Code2,
  Lock,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  RefreshCw,
  X,
} from "@/components/icons";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  isComputerUseActivelyStreaming,
  isComputerUseTerminal,
  type ComputerUseSnapshot,
} from "@/lib/computer-use/contracts";
import type { ComputerUseTaskController } from "@/lib/computer-use/task-controller";
import { PAUSE_REASON_COPY } from "@/lib/computer-use/ws-frame-stream";
import { ComputerUsePreview } from "./computer-use-preview";
import {
  BROWSER_VIEWPORT_PRESETS,
  resizeBrowserViewport,
  type BrowserDevicePreset,
} from "./computer-use-viewport";
import { WorkspaceTerminalPanel } from "./workspace-terminal-panel";

export type WorkspacePaneTabId = "browser" | "activity" | "terminal";

export type WorkspaceExtraTab = Readonly<{
  id: string;
  label: string;
  render: () => ReactNode;
}>;

export type WorkspacePaneRegistration = Readonly<{
  id: string;
  render: () => ReactNode;
}>;

type BrowserSession = Readonly<{
  controller: ComputerUseTaskController;
  setOpen: (open: boolean) => void;
}>;
const BrowserSessions = createContext<readonly BrowserSession[]>([]);
export const useWorkspaceBrowsers = () => useContext(BrowserSessions);

type WorkspaceSplitPaneActionsContextValue = Readonly<{
  setPane: (registration: WorkspacePaneRegistration) => void;
  clearPane: (id: string) => void;
  registerBrowser: (session: BrowserSession) => () => void;
}>;

const WorkspaceSplitPaneActionsContext =
  createContext<WorkspaceSplitPaneActionsContextValue | null>(null);
const WorkspaceSplitPaneStateContext =
  createContext<WorkspacePaneRegistration | null>(null);

export function WorkspaceSplitPaneProvider({
  scopeKey,
  children,
}: {
  scopeKey?: string;
  children: ReactNode;
}) {
  const [pane, setPaneState] = useState<WorkspacePaneRegistration | null>(null);
  const [browsers, setBrowsers] = useState<readonly BrowserSession[]>([]);
  const registerBrowser = useCallback((session: BrowserSession) => {
    setBrowsers((current) => [...current, session]);
    return () => setBrowsers((current) => current.filter((item) => item !== session));
  }, []);
  const [prevScopeKey, setPrevScopeKey] = useState<string | undefined>(scopeKey);
  if (scopeKey !== prevScopeKey) {
    const promotedFromDraft =
      prevScopeKey === "draft" && Boolean(scopeKey && scopeKey !== "draft");
    setPrevScopeKey(scopeKey);
    if (!promotedFromDraft && browsers.length) setBrowsers([]);
    if (!promotedFromDraft && pane !== null) {
      setPaneState(null);
    }
  }
  const setPane = useCallback((registration: WorkspacePaneRegistration) => {
    setPaneState(registration);
  }, []);
  const clearPane = useCallback((id: string) => {
    setPaneState((current) => (current?.id === id ? null : current));
  }, []);
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (pane) {
      document.documentElement.dataset.workspaceSplitOpen = "true";
    } else {
      delete document.documentElement.dataset.workspaceSplitOpen;
    }
    return () => {
      delete document.documentElement.dataset.workspaceSplitOpen;
    };
  }, [pane]);
  const actions = useMemo(() => ({ setPane, clearPane, registerBrowser }), [setPane, clearPane, registerBrowser]);
  return (
    <WorkspaceSplitPaneActionsContext.Provider value={actions}>
      <WorkspaceSplitPaneStateContext.Provider value={pane}>
        <BrowserSessions.Provider value={browsers}>{children}</BrowserSessions.Provider>
      </WorkspaceSplitPaneStateContext.Provider>
    </WorkspaceSplitPaneActionsContext.Provider>
  );
}

export function useWorkspaceSplitPaneHost(): WorkspaceSplitPaneActionsContextValue | null {
  return useContext(WorkspaceSplitPaneActionsContext);
}

export function useWorkspaceSplitPaneOpen(): boolean {
  return useContext(WorkspaceSplitPaneStateContext) !== null;
}

export const WorkspaceSplitPaneDock = memo(function WorkspaceSplitPaneDock() {
  const pane = useContext(WorkspaceSplitPaneStateContext);
  if (!pane) return null;
  return (
    <aside
      data-testid="workspace-split-pane-dock"
      data-workspace-split-pane="true"
      className="hidden h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-l border-[color:var(--app-separator)] bg-background p-0 lg:flex"
      aria-label="Browser preview"
    >
      {pane.render()}
    </aside>
  );
});

export function extractVerifiedDomain(snapshot: ComputerUseSnapshot | null): string | null {
  const activeTab = snapshot?.tabs?.find((tab) => tab.active) ?? snapshot?.tabs?.[0];
  const candidates = [
    activeTab?.url,
    snapshot?.review?.destination,
    ...(snapshot?.review?.origins ?? []),
    ...(snapshot?.approvedOrigins ?? []),
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "https:" && parsed.hostname) {
        return parsed.hostname;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function activeBrowserTabUrl(snapshot: ComputerUseSnapshot | null): string | null {
  const activeTab = snapshot?.tabs?.find((tab) => tab.active) ?? snapshot?.tabs?.[0];
  if (!activeTab?.url) return null;
  try {
    const parsed = new URL(activeTab.url);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return activeTab.url;
    }
  } catch {
    return null;
  }
  return null;
}

function humanStateLabel(snapshot: ComputerUseSnapshot | null): string {
  if (!snapshot) return "Connecting";
  if (snapshot.controlOwner === "owner") return "In control";
  if (snapshot.controlOwner === "agent" && snapshot.code === "BROWSER_AGENT_STANDBY") {
    return "Ready for One";
  }
  switch (snapshot.phase) {
    case "running":
      return "One is browsing";
    case "needs_owner":
      return "Waiting for you";
    case "completed":
      return "Completed";
    case "cancelled":
      return "Closed";
    case "outcome_uncertain":
      return "Needs review";
    default:
      return "Session ended";
  }
}

function statusDotClass(snapshot: ComputerUseSnapshot | null): string {
  if (!snapshot) return "bg-muted-foreground/50";
  if (snapshot.phase === "running") {
    return "bg-[color:var(--app-accent)] motion-safe:animate-pulse";
  }
  if (snapshot.controlOwner === "owner") return "bg-emerald-500";
  if (snapshot.controlOwner === "agent" && snapshot.code === "BROWSER_AGENT_STANDBY") {
    return "bg-[color:var(--app-accent)]";
  }
  if (snapshot.phase === "needs_owner") return "bg-amber-500";
  return "bg-muted-foreground/50";
}

function ownershipBadgeClass(snapshot: ComputerUseSnapshot | null): string {
  if (!snapshot) return "bg-foreground/[0.05] text-muted-foreground";
  if (snapshot.controlOwner === "owner") {
    return "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400";
  }
  if (
    snapshot.phase === "running" ||
    (snapshot.controlOwner === "agent" && snapshot.code === "BROWSER_AGENT_STANDBY")
  ) {
    return "bg-[color:var(--app-accent)]/12 text-[color:var(--app-accent)]";
  }
  if (snapshot.phase === "needs_owner") {
    return "bg-amber-500/12 text-amber-700 dark:text-amber-400";
  }
  return "bg-foreground/[0.05] text-muted-foreground";
}

/** Antigravity-standard Browser Workspace pane: Browser tab strip + Back/Forward/Reload + Address bar + clear ownership. */
export const WorkspaceSplitPaneSurface = memo(function WorkspaceSplitPaneSurface({
  controller,
  snapshot,
  verified,
  canPreview,
  statusMessage,
  controls,
  onClose,
  onEndSession,
  endSessionDisabled = false,
  onTakeControl,
  takeControlDisabled = false,
  onOpenReview,
  onSaveDownload,
  downloadPending = false,
  loginCaptureBanner,
  sessionsSlot,
  extraTabs = [],
  showMobileHeaderClose = false,
  defaultTab = "browser",
}: {
  controller: ComputerUseTaskController;
  snapshot: ComputerUseSnapshot | null;
  verified: boolean;
  canPreview: boolean;
  statusMessage: string;
  controls: ReactNode;
  onClose: () => void;
  onEndSession?: () => void;
  endSessionDisabled?: boolean;
  onTakeControl?: () => void;
  takeControlDisabled?: boolean;
  onOpenReview?: () => void;
  onSaveDownload?: (downloadId: string) => void;
  downloadPending?: boolean;
  loginCaptureBanner?: ReactNode;
  sessionsSlot?: ReactNode;
  extraTabs?: readonly WorkspaceExtraTab[];
  showMobileHeaderClose?: boolean;
  defaultTab?: WorkspacePaneTabId;
}) {
  const [activeTab, setActiveTab] = useState<string>(defaultTab);
  const [fullscreen, setFullscreen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [devicePreset, setDevicePreset] = useState<BrowserDevicePreset>("auto");
  const domain = extractVerifiedDomain(snapshot);
  const activePage = snapshot?.tabs?.find((page) => page.active)?.tabId;
  const activeTabUrl = activeBrowserTabUrl(snapshot);
  const [urlDraft, setUrlDraft] = useState<string>("");
  const stateLabel = humanStateLabel(snapshot);
  const subtitle = domain ? `${stateLabel} · ${domain}` : stateLabel;
  const activeStreaming = verified && isComputerUseActivelyStreaming(snapshot);
  const ownerCanInteract =
    verified &&
    canPreview &&
    snapshot?.controlOwner === "owner" &&
    !snapshot?.review;
  const ownerCanResize = ownerCanInteract && Boolean(snapshot?.viewport);
  useEffect(() => {
    setUrlDraft("");
    if (activePage) setActiveTab("browser");
  }, [activePage]);

  useEffect(() => {
    if (!fullscreen || typeof document === "undefined") return;
    document.documentElement.dataset.workspaceFullscreen = "true";
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !menuOpen) {
        setFullscreen(false);
      }
    };
    const onExitEvent = () => {
      if (!menuOpen) setFullscreen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("hussh:exit-workspace-fullscreen", onExitEvent);
    return () => {
      delete document.documentElement.dataset.workspaceFullscreen;
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("hussh:exit-workspace-fullscreen", onExitEvent);
    };
  }, [fullscreen, menuOpen]);

  const handlePresetChange = useCallback(
    (value: string) => {
      const next = (
        value === "desktop" || value === "tablet" || value === "phone" ? value : "auto"
      ) as BrowserDevicePreset;
      setDevicePreset(next);
      if (next !== "auto" && ownerCanResize) {
        const preset = BROWSER_VIEWPORT_PRESETS[next];
        resizeBrowserViewport(
          controller,
          { width: preset.width, height: preset.height },
          false,
          true,
        );
      }
    },
    [controller, ownerCanResize],
  );

  const navigateAction = useCallback(
    (op: "back" | "forward" | "reload") => {
      if (!ownerCanInteract) return;
      if (op === "reload") {
        const typed = urlDraft.trim();
        if (typed && typed !== activeTabUrl) {
          const normalized = /^https?:\/\//i.test(typed) ? typed : `https://${typed}`;
          setUrlDraft("");
          void controller.input({ operation: "navigate", url: normalized }).catch(() => undefined);
          return;
        }
        void controller.input({ operation: "reload" }).catch(() => {
          const target = activeTabUrl || (domain ? `https://${domain}` : "");
          if (!target) return;
          const normalized = /^https?:\/\//i.test(target) ? target : `https://${target}`;
          void controller.input({ operation: "navigate", url: normalized }).catch(() => undefined);
        });
        return;
      }
      void controller.input({ operation: op }).catch(() => undefined);
    },
    [activeTabUrl, controller, domain, ownerCanInteract, urlDraft],
  );

  const matchingExtraTab = extraTabs.find((tab) => tab.id === activeTab);

  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col bg-background"
      data-testid={fullscreen ? "workspace-fullscreen-overlay" : "workspace-split-pane-surface"}
      data-workspace-fullscreen={fullscreen ? "true" : undefined}
    >
      <div className="flex h-9 min-w-0 shrink-0 items-center justify-between gap-2 border-b border-[color:var(--app-separator)]/75 bg-foreground/[0.025] px-2">
        <div className="flex min-w-0 items-center gap-1">
          {activeTab === "activity" ? (
            <div className="inline-flex h-7 items-center gap-1 rounded-t-md border-x border-t border-[color:var(--app-separator)]/80 bg-background px-2 text-xs font-medium text-foreground">
              <Activity className="size-3 shrink-0 text-muted-foreground" aria-hidden />
              <span>Session</span>
              <button
                type="button"
                aria-label="Close Session tab"
                onClick={() => setActiveTab("browser")}
                className="ml-0.5 rounded p-0.5 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
              >
                <X className="size-3" aria-hidden />
              </button>
            </div>
          ) : null}

          {activeTab === "terminal" ? (
            <div className="inline-flex h-7 items-center gap-1 rounded-t-md border-x border-t border-[color:var(--app-separator)]/80 bg-background px-2 text-xs font-medium text-foreground">
              <Code2 className="size-3 shrink-0 text-muted-foreground" aria-hidden />
              <span>Terminal</span>
              <button
                type="button"
                aria-label="Close Terminal tab"
                onClick={() => setActiveTab("browser")}
                className="ml-0.5 rounded p-0.5 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
              >
                <X className="size-3" aria-hidden />
              </button>
            </div>
          ) : null}

          {extraTabs.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex h-7 items-center gap-1 rounded-t-md px-2.5 text-xs font-medium transition-colors duration-[120ms] ${
                  selected
                    ? "border-x border-t border-[color:var(--app-separator)]/80 bg-background text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {showMobileHeaderClose ? (
            <button
              type="button"
              data-testid="browser-back-to-chat-pill"
              onClick={() => {
                setFullscreen(false);
                onClose();
              }}
              className="inline-flex h-6 items-center gap-1 rounded-full border border-[color:var(--app-separator)] bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors duration-[120ms] hover:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ArrowLeft className="size-3" aria-hidden />
              Chat
            </button>
          ) : null}
          <span className="sr-only" role="status">
            {statusMessage.replace(/\.$/, "").trim().toLowerCase() ===
            subtitle.replace(/\.$/, "").trim().toLowerCase()
              ? statusMessage
              : `${statusMessage} · ${subtitle}`}
          </span>
          <span
            data-testid="browser-control-ownership-badge"
            title={
              snapshot?.controlOwner === "owner"
                ? "You can click, scroll, type, and navigate directly"
                : statusMessage
            }
            className={`inline-flex h-6 items-center gap-1.5 rounded-full px-2 text-[11px] font-medium ${ownershipBadgeClass(snapshot)}`}
          >
            <span
              aria-hidden="true"
              className={`size-1.5 rounded-full ${statusDotClass(snapshot)}`}
            />
            {stateLabel}
          </span>
          {ownerCanInteract && snapshot && !isComputerUseTerminal(snapshot.phase) ? (
            <button
              type="button"
              data-testid="browser-release-control-button"
              disabled={Boolean(snapshot.downloads?.length) || Boolean(snapshot.review)}
              title={
                snapshot.downloads?.length
                  ? "Save pending downloads before giving control back to One"
                  : snapshot.goalCompleted
                    ? "Hand the browser back to One in standby and continue in chat"
                    : "Hand control back to One to continue"
              }
              onClick={() => {
                const release =
                  typeof controller.releaseControl === "function"
                    ? controller.releaseControl()
                    : controller.control("resume");
                void release
                  .then(() => {
                    if (snapshot.goalCompleted && typeof window !== "undefined") {
                      window.dispatchEvent(new CustomEvent("hussh:focus-chat-composer"));
                    }
                  })
                  .catch(() => undefined);
              }}
              className="inline-flex h-6 items-center rounded-full border border-[color:var(--app-separator)] bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors duration-[120ms] hover:bg-foreground/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-45"
            >
              Give control to One
            </button>
          ) : null}
          {controls}
        </div>
      </div>

      {/* Row 2: Crisp 36px Browser Navigation Bar (Back / Forward / Reload / Address Bar / Fullscreen / Menu / Close) */}
      <div className="flex h-9 min-w-0 shrink-0 items-center gap-1 border-b border-[color:var(--app-separator)] px-2">
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            data-testid="browser-nav-back"
            aria-label="Back"
            title="Back"
            disabled={!ownerCanInteract}
            onClick={() => navigateAction("back")}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-[120ms] hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-35"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
          </button>
          <button
            type="button"
            data-testid="browser-nav-forward"
            aria-label="Forward"
            title="Forward"
            disabled={!ownerCanInteract}
            onClick={() => navigateAction("forward")}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-[120ms] hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-35"
          >
            <ArrowRight className="size-3.5" aria-hidden />
          </button>
          <button
            type="button"
            data-testid="browser-nav-reload"
            aria-label="Reload"
            title="Reload"
            disabled={!ownerCanInteract || (!domain && !urlDraft.trim())}
            onClick={() => navigateAction("reload")}
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-[120ms] hover:bg-foreground/[0.06] hover:text-foreground disabled:opacity-35"
          >
            <RefreshCw className="size-3.5" aria-hidden />
          </button>
        </div>

        {/* Clean flat Address Bar */}
        {ownerCanInteract ? (
          <form
            className="flex h-7 min-w-[110px] flex-1 items-center gap-1.5 rounded-md border border-[color:var(--app-separator)]/80 bg-foreground/[0.025] px-2 text-xs transition-colors focus-within:border-foreground/25 focus-within:bg-background"
            aria-label="Browser address bar"
            onSubmit={(event) => {
              event.preventDefault();
              const trimmed = urlDraft.trim();
              const candidate = trimmed
                ? /^https?:\/\//i.test(trimmed)
                  ? trimmed
                  : `https://${trimmed}`
                : domain
                  ? `https://${domain}`
                  : "";
              if (!candidate) return;
              setUrlDraft("");
              event.currentTarget.querySelector<HTMLInputElement>("input")?.blur();
              void controller.input({ operation: "navigate", url: candidate }).catch(() => undefined);
            }}
          >
            <Lock className="size-3 shrink-0 text-muted-foreground" aria-hidden />
            <input
              type="text"
              inputMode="url"
              data-testid="browser-address-input"
              aria-label="Website address (HTTPS)"
              placeholder={activeTabUrl ?? (domain ? `https://${domain}` : "Enter website URL")}
              value={urlDraft}
              onFocus={(event) => {
                const liveUrl = activeTabUrl ?? (domain ? `https://${domain}` : "");
                if (!urlDraft && liveUrl) {
                  setUrlDraft(liveUrl);
                  window.requestAnimationFrame(() => event.target.select());
                }
              }}
              onBlur={() => {
                const liveUrl = activeTabUrl ?? (domain ? `https://${domain}` : "");
                if (urlDraft.trim() === liveUrl) setUrlDraft("");
              }}
              onChange={(event) => setUrlDraft(event.target.value)}
              className="min-w-0 flex-1 bg-transparent font-mono text-[12px] text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
          </form>
        ) : activeTabUrl || domain ? (
          <div
            className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-[color:var(--app-separator)]/70 bg-foreground/[0.02] px-2 text-[12px] text-muted-foreground"
            aria-label="Verified website"
          >
            <Lock className="size-3 shrink-0" aria-hidden />
            <span className="truncate font-mono">{activeTabUrl ?? `https://${domain}`}</span>
          </div>
        ) : (
          <div className="min-w-0 flex-1 truncate px-1.5 text-xs text-muted-foreground">
            {!canPreview
              ? snapshot && isComputerUseTerminal(snapshot.phase)
                ? "No active page"
                : "Waiting for page…"
              : statusMessage}
          </div>
        )}

        {/* Right razor-sharp browser controls */}
        <div className="flex shrink-0 items-center gap-0.5">
          {!showMobileHeaderClose ? (
            <button
              type="button"
              data-testid="browser-fullscreen-toggle"
              aria-label={fullscreen ? "Exit fullscreen" : "Enter fullscreen"}
              title={fullscreen ? "Exit fullscreen (Esc)" : "Fullscreen"}
              onClick={() => setFullscreen((current) => !current)}
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-[120ms] hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {fullscreen ? (
                <Minimize2 className="size-3.5" aria-hidden />
              ) : (
                <Maximize2 className="size-3.5" aria-hidden />
              )}
            </button>
          ) : null}

          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="browser-overflow-trigger"
                aria-label="Browser options"
                title="Browser options"
                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-[120ms] hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <MoreHorizontal className="size-3.5" aria-hidden />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              sideOffset={6}
              className="w-60 rounded-xl border-[color:var(--app-separator)] p-1.5 shadow-lg"
            >
              <DropdownMenuLabel className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                Viewport
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup value={devicePreset} onValueChange={handlePresetChange}>
                <DropdownMenuRadioItem value="auto" disabled={!ownerCanResize}>
                  <span className="flex w-full items-center justify-between gap-2">
                    <span>Auto-fit</span>
                    <span className="text-[11px] text-muted-foreground">Matches pane</span>
                  </span>
                </DropdownMenuRadioItem>
                {(
                  Object.entries(BROWSER_VIEWPORT_PRESETS) as Array<
                    [keyof typeof BROWSER_VIEWPORT_PRESETS, (typeof BROWSER_VIEWPORT_PRESETS)["desktop"]]
                  >
                ).map(([key, preset]) => (
                  <DropdownMenuRadioItem key={key} value={key} disabled={!ownerCanResize}>
                    <span className="flex w-full items-center justify-between gap-2">
                      <span>{preset.label}</span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {preset.meta}
                      </span>
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild>
                <Link
                  href="/one/pkm"
                  onClick={() => {
                    setFullscreen(false);
                    onClose();
                  }}
                  data-testid="browser-saved-logins-shortcut"
                >
                  Saved logins
                </Link>
              </DropdownMenuItem>
              {domain && snapshot?.rememberedSessionsAvailable && typeof controller.exportSiteSession === "function" ? (
                <DropdownMenuItem
                  data-testid="browser-remember-site-session-item"
                  onSelect={() => {
                    const origin = activeTabUrl
                      ? (() => {
                          try {
                            return new URL(activeTabUrl).origin;
                          } catch {
                            return `https://${domain}`;
                          }
                        })()
                      : `https://${domain}`;
                    void controller
                      .exportSiteSession(domain, { remember: true, origin })
                      .catch(() => undefined);
                  }}
                >
                  Remember session for {domain}
                </DropdownMenuItem>
              ) : null}
              {sessionsSlot ? (
                <>
                  <DropdownMenuSeparator />
                  <div className="px-1 py-1">{sessionsSlot}</div>
                </>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
                Tools
              </DropdownMenuLabel>
              <DropdownMenuItem
                data-testid="browser-menu-activity"
                onSelect={() => setActiveTab("activity")}
              >
                <Activity className="size-3.5" aria-hidden />
                Session details
              </DropdownMenuItem>
              <DropdownMenuItem
                data-testid="browser-menu-terminal"
                onSelect={() => setActiveTab("terminal")}
              >
                <Code2 className="size-3.5" aria-hidden />
                Workspace terminal
              </DropdownMenuItem>
              {typeof window !== "undefined" &&
              (window.location.hostname === "localhost" ||
                window.location.hostname === "127.0.0.1") ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel
                    data-testid="browser-dev-pod-target"
                    className="flex items-center justify-between px-2 py-1 text-[11px] font-normal text-muted-foreground"
                  >
                    <span>Pod target</span>
                    <span className="font-mono text-[10.5px] text-foreground">
                      {process.env.NEXT_PUBLIC_LOCAL_SANDBOX_EDGE_URL?.trim()
                        ? "Local pod"
                        : "Dev cloud pod"}
                    </span>
                  </DropdownMenuLabel>
                </>
              ) : null}
              {onEndSession ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    data-testid="browser-end-session-item"
                    disabled={endSessionDisabled}
                    onSelect={() => {
                      setFullscreen(false);
                      onEndSession();
                    }}
                  >
                    End browser session
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>

          {!showMobileHeaderClose ? (
            <button
              type="button"
              aria-label="Close browser preview"
              title={fullscreen ? "Exit fullscreen and hide pane" : "Hide browser pane"}
              onClick={() => {
                setFullscreen(false);
                onClose();
              }}
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors duration-[120ms] hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          ) : null}
        </div>
      </div>

      {/* Calm typed human-takeover banner for mandatory gates (login, MFA, CAPTCHA, payment) */}
      {snapshot?.pauseReason &&
      snapshot.phase === "needs_owner" &&
      snapshot.pauseReason !== "owner_requested" &&
      snapshot.pauseReason !== "review_required" ? (
        <div
          role="status"
          data-testid={`browser-pause-banner-${snapshot.pauseReason}`}
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[color:var(--app-separator)] bg-amber-500/[0.08] px-3 py-1.5 text-xs"
        >
          <div className="min-w-0">
            <span className="font-medium text-foreground">
              {PAUSE_REASON_COPY[snapshot.pauseReason].title}:{" "}
            </span>
            <span className="text-muted-foreground">
              {PAUSE_REASON_COPY[snapshot.pauseReason].detail}
            </span>
          </div>
          {snapshot.linkedRequestId ? (
            <span className="shrink-0 rounded-full border border-[color:var(--app-separator)] bg-background px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
              Linked to request
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Main edge-to-edge Browser Viewport (kept mounted across view switches for 0ms return) */}
      <div
        role="tabpanel"
        aria-label="Browser view"
        hidden={activeTab !== "browser"}
        className={
          activeTab === "browser"
            ? "flex min-h-0 flex-1 flex-col"
            : "hidden"
        }
      >
        {loginCaptureBanner}
        {canPreview ? (
          <>
            {snapshot?.phase === "needs_owner" &&
            (snapshot.code === "BROWSER_NATIVE_ACTION_UNSUPPORTED" ||
              snapshot.code === "BROWSER_COORDINATES_INVALID" ||
              snapshot.code === "BROWSER_ACTION_INVALID" ||
              snapshot.code === "BROWSER_WAIT_LIMIT" ||
              snapshot.code === "BROWSER_MODEL_RESULT_MISSING" ||
              snapshot.code === "BROWSER_CONTINUATION_LIMIT") ? (
              <div
                role="status"
                data-testid="browser-recoverable-pause-banner"
                className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[color:var(--app-separator)] bg-amber-500/[0.08] px-3 py-1.5 text-xs text-muted-foreground"
              >
                <span>{statusMessage}</span>
              </div>
            ) : null}
            {!activeStreaming &&
            snapshot?.phase === "needs_owner" &&
            !(
              snapshot.pauseReason &&
              snapshot.pauseReason !== "owner_requested" &&
              snapshot.pauseReason !== "review_required"
            ) ? (
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[color:var(--app-separator)] bg-foreground/[0.025] px-3 py-2 text-xs text-muted-foreground">
                <p role="status">
                  {snapshot.review && onOpenReview
                    ? "Action paused for your confirmation. Review the request or take control."
                    : "Waiting for you. Click Take control to sign in privately."}
                </p>
                {snapshot.review && onOpenReview ? (
                  <ShellActionSurface variant="pill" className="h-7 min-h-7 rounded-md px-2.5 text-xs shrink-0" onClick={onOpenReview}>
                    Review request
                  </ShellActionSurface>
                ) : null}
              </div>
            ) : null}
            <ComputerUsePreview
              controller={controller}
              devicePreset={devicePreset}
              onTakeControl={onTakeControl}
              takeControlDisabled={takeControlDisabled}
            />
          </>
        ) : (
          <div className="m-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[color:var(--app-separator)] px-3.5 py-3 text-sm text-muted-foreground">
            <span>{snapshot?.summary || statusMessage}</span>
            {snapshot?.review && onOpenReview ? (
              <ShellActionSurface variant="pill" className="h-7 min-h-7 rounded-md px-2.5 text-xs shrink-0" onClick={onOpenReview}>
                Review request
              </ShellActionSurface>
            ) : null}
          </div>
        )}
      </div>

      {activeTab === "activity" ? (
        <div
          role="tabpanel"
          aria-label="Activity summary"
          className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3.5 text-sm"
          data-testid="workspace-activity-panel"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">{statusMessage}</span>
            <span className="text-xs text-muted-foreground">{subtitle}</span>
          </div>
          {snapshot?.approvedOrigins?.length ? (
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">Visited websites</p>
              <ul className="space-y-1 text-xs font-mono text-foreground">
                {snapshot.approvedOrigins.map((origin) => (
                  <li key={origin} className="truncate">
                    {origin}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {snapshot?.summary ? (
            <p className="whitespace-pre-wrap break-words text-sm text-foreground">
              {snapshot.summary}
            </p>
          ) : null}
          {snapshot?.review && onOpenReview ? (
            <ShellActionSurface variant="pill" className="h-8 min-h-8 rounded-md px-3 text-xs" onClick={onOpenReview}>
              Review request
            </ShellActionSurface>
          ) : null}
          {snapshot?.downloads?.length && onSaveDownload ? (
            <div className="space-y-2">
              {snapshot.downloads.map((download) => (
                <div key={download.id} className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                    {download.name}
                  </span>
                  <ShellActionSurface
                    variant="pill"
                    className="h-7 min-h-7 rounded-md px-2.5 text-xs"
                    disabled={downloadPending}
                    onClick={() => onSaveDownload(download.id)}
                  >
                    Save to Files
                  </ShellActionSurface>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {activeTab === "terminal" ? (
        <div role="tabpanel" aria-label="Terminal view" className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain p-3">
          <WorkspaceTerminalPanel
            key={JSON.stringify([controller.binding.ownerId, controller.binding.podId])}
            podId={controller.binding.podId}
            active={activeTab === "terminal"}
          />
        </div>
      ) : null}

      {matchingExtraTab ? (
        <div role="tabpanel" aria-label={matchingExtraTab.label} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
          {matchingExtraTab.render()}
        </div>
      ) : null}
    </div>
  );
});
