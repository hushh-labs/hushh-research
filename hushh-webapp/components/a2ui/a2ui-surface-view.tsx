"use client";

import {
  Component,
  type ErrorInfo,
  type ReactNode,
  useCallback,
  useMemo,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import dynamic from "next/dynamic";

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Carousel,
  CarouselContent,
  CarouselItem,
  CarouselNext,
  CarouselPrevious,
} from "@/components/ui/carousel";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
} from "@/components/ui/drawer";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/app-ui/surfaces";
import { RowDescription, RowLabel } from "@/components/app-ui/typography";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";
import {
  readA2uiBinding,
  readA2uiString,
  type A2uiSurface,
} from "@/lib/a2ui/surface-store";
import {
  createA2uiAgentBridge,
  defaultFieldValuesForSurface,
  type A2uiFieldValue,
  type A2uiSurfaceFieldValues,
} from "@/lib/a2ui/agent-bridge";
import {
  notifyActiveA2uiBridgeChanged,
  registerActiveA2uiBridge,
} from "@/lib/a2ui/active-bridge-registry";
import {
  resolveCapabilityStripeClass,
  resolveMorphySurfaceAccent,
  resolveMorphySurfaceTone,
  resolveSurfaceToneClass,
} from "@/lib/a2ui/theme";
import { A2uiInstitutionChip, renderA2uiDisplayPrimitive } from "./a2ui-display-primitives";
import {
  A2uiFollowUpsRetiredContext,
  renderA2uiInputPrimitive,
  type A2uiHostControls,
  type A2uiInputContext,
} from "./a2ui-input-primitives";
import {
  isHydratedFinanceSurface,
  useA2uiVaultFinanceHydration,
} from "@/lib/a2ui/vault-finance-hydration";
import { cn } from "@/lib/utils";

const A2uiPortfolioRead = dynamic(() => import("./a2ui-portfolio-read"));
const FinanceShareProposal = dynamic(() =>
  import("@/components/agent/finance-share-proposal").then((module) => module.FinanceShareProposal),
);
const FinancePortfolioCard = dynamic(() =>
  import("@/components/agent/finance-portfolio-card").then((module) => module.FinancePortfolioCard),
);
const FinancePortfolioUploadCard = dynamic(() =>
  import("@/components/agent/finance-portfolio-upload-card").then((module) => module.FinancePortfolioUploadCard),
);
const FinanceStockPreviewCard = dynamic(() =>
  import("@/components/agent/finance-stock-preview-card").then((module) => module.FinanceStockPreviewCard),
);
const FinanceMarketMoversCard = dynamic(() =>
  import("@/components/agent/finance-top-gainers-card").then((module) => module.FinanceMarketMoversCard),
);
const FinancePortfolioSwitchCard = dynamic(() =>
  import("@/components/agent/finance-portfolio-switch-card").then((module) => module.FinancePortfolioSwitchCard),
);
const PlaidConnectorChatCard = dynamic(() =>
  import("@/components/agent/connector-read-receipt").then((module) => module.PlaidConnectorChatCard),
);
const FinancePortfolioOptimizerCard = dynamic(() =>
  import("@/components/agent/finance-optimizer-and-decision-cards").then(
    (module) => module.FinancePortfolioOptimizerCard,
  ),
);
const FinanceStockDecisionCard = dynamic(() =>
  import("@/components/agent/finance-optimizer-and-decision-cards").then(
    (module) => module.FinanceStockDecisionCard,
  ),
);
import {
  A2uiConnectorSurfaceCard,
  isConnectorStatusSurface,
} from "@/components/a2ui/a2ui-connector-surface-card";
import {
  A2UI_SURFACE_SETTLED_EVENT,
  CALENDAR_UNCERTAIN_MESSAGE,
  createSettledCalendarProposalSurface,
  getCalendarProposalRefusalMessage,
  isCalendarConfirmationUncertain,
  isPendingCalendarProposalSurface,
} from "@/lib/a2ui/intent-registry";
import { humanizeA2uiCopy } from "@/lib/a2ui/humanize-a2ui";

export type A2uiSurfaceActionHandler = (
  surfaceId: string,
  intent: string,
  payload: {
    fieldValues: A2uiSurfaceFieldValues;
    secretRefsPresent: string[];
    onCalendarError?: (message: string) => void;
    isCurrent?: () => boolean;
  },
) => void | Promise<void>;

export type A2uiAgentBridgeInstance = ReturnType<typeof createA2uiAgentBridge>;

interface SurfaceNodeProps {
  surfaceId: string;
  surface: A2uiSurface;
  id: string;
  inputCtx: A2uiInputContext;
  onCancelPendingAction?: () => void;
  allowFinanceShare: boolean;
  portfolioConversationId?: string;
  financeActionOfferId?: string;
  onConfirmFinanceAnalysis?: (confirmation: string) => Promise<void>;
  visited?: ReadonlySet<string>;
}

function SurfaceNode({
  surfaceId,
  surface,
  id,
  inputCtx,
  onCancelPendingAction,
  allowFinanceShare,
  portfolioConversationId,
  financeActionOfferId,
  onConfirmFinanceAnalysis,
  visited = new Set<string>(),
}: SurfaceNodeProps) {
  if (visited.has(id)) return null;
  const node = surface.components.get(id);
  if (!node) return null;
  const nextVisited = new Set(visited);
  nextVisited.add(id);

  const renderChild = (childId: string) => (
    <SurfaceNode
      key={childId}
      surfaceId={surfaceId}
      surface={surface}
      id={childId}
      inputCtx={inputCtx}
      onCancelPendingAction={onCancelPendingAction}
      allowFinanceShare={allowFinanceShare}
      portfolioConversationId={portfolioConversationId}
      financeActionOfferId={financeActionOfferId}
      onConfirmFinanceAnalysis={onConfirmFinanceAnalysis}
      visited={nextVisited}
    />
  );

  const displayRendered = renderA2uiDisplayPrimitive(node, surface, inputCtx.triggerAction);
  if (displayRendered !== undefined) return <>{displayRendered}</>;

  const inputRendered = renderA2uiInputPrimitive(node, inputCtx);
  if (inputRendered !== undefined) {
    const isLatestInteractiveActionRow =
      !inputCtx.followUpsRetired &&
      (node.component === "ActionRow" || node.component === "ButtonGroupRow") &&
      node.actions.some((action) => !action.disabled) &&
      surface.dataModel?.settledStatus !== "confirmed" &&
      surface.dataModel?.settledStatus !== "dismissed";
    if (isLatestInteractiveActionRow) {
      return (
        <div data-chat-latest-controls="true" data-a2ui-latest-controls="true">
          {inputRendered}
        </div>
      );
    }
    return <>{inputRendered}</>;
  }

  switch (node.component) {
    case "SurfaceCard": {
      if (id === "root" && isConnectorStatusSurface(surface)) {
        return (
          <A2uiConnectorSurfaceCard
            cardId={inputCtx.surfaceId}
            node={node}
            surface={surface}
            pendingIntent={inputCtx.pendingIntent}
            onTriggerAction={inputCtx.triggerAction}
            onCancelPendingAction={onCancelPendingAction}
          />
        );
      }
      const title = humanizeA2uiCopy(readA2uiString(surface, node.title));
      const subtitle = humanizeA2uiCopy(readA2uiString(surface, node.subtitle));
      return (
        <SurfaceCard
          tone={resolveMorphySurfaceTone(node.surfaceTone, node.semanticRole)}
          accent={resolveMorphySurfaceAccent(node.capabilityAccent)}
          data-a2ui-capability={node.capabilityAccent ?? "neutral"}
          className={cn(
            "relative min-w-0 max-w-[32rem] !rounded-[6px_18px_18px_18px] !border-0 !bg-[color:color-mix(in_oklab,var(--foreground)_6%,var(--background))] [--muted-foreground:color-mix(in_oklab,var(--foreground)_66%,var(--background))] [--app-section-label:var(--muted-foreground)] [--app-secondary-label:var(--muted-foreground)] !shadow-none",
            resolveSurfaceToneClass(node.surfaceTone),
            resolveCapabilityStripeClass(node.capabilityAccent),
          )}
        >
          {title || subtitle || node.institutionBadge ? (
            <SurfaceCardHeader className="space-y-1 px-4 pt-3.5 pb-2">
              {node.institutionBadge ? (
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <A2uiInstitutionChip badge={node.institutionBadge} />
                </div>
              ) : null}
              {title ? (
                <SurfaceCardTitle className="text-one-title font-semibold leading-[1.3] tracking-[-0.02em] text-foreground">
                  {title}
                </SurfaceCardTitle>
              ) : null}
              {subtitle ? (
                <SurfaceCardDescription className="text-one-caption leading-[1.45] text-muted-foreground">
                  {subtitle}
                </SurfaceCardDescription>
              ) : null}
            </SurfaceCardHeader>
          ) : null}
          <SurfaceCardContent
            className={cn(
              "min-w-0 space-y-3 px-4 pb-3.5",
              title || subtitle || node.institutionBadge ? "pt-1.5" : "pt-3.5",
            )}
          >
            {node.children.map(renderChild)}
          </SurfaceCardContent>
        </SurfaceCard>
      );
    }
    case "SectionStack":
      return (
        <div
          data-slot="a2ui-section-stack"
          className={cn(
            "flex min-w-0",
            node.direction === "horizontal"
              ? // A nested column takes the free space, so a short action beside it stays on the trailing edge.
                "flex-row flex-wrap items-center [&>[data-slot=a2ui-section-stack]]:flex-1 [&>[data-slot=a2ui-section-stack]]:basis-40"
              : "flex-col",
            node.gap === "tight" ? "gap-1.5" : node.gap === "relaxed" ? "gap-4" : "gap-2.5",
          )}
        >
          {node.children.map(renderChild)}
        </div>
      );
    case "ComparisonGrid":
      return (
        <div
          data-slot="a2ui-comparison-grid"
          className={cn(
            "grid min-w-0 grid-cols-1 gap-3",
            node.columns === 3 ? "sm:grid-cols-3" : node.columns === 1 ? "grid-cols-1" : "sm:grid-cols-2",
          )}
        >
          {node.children.map(renderChild)}
        </div>
      );
    case "DisclosureSection": {
      const title = readA2uiString(surface, node.title) ?? "Details";
      const summary = readA2uiString(surface, node.summary);
      return (
        <Accordion
          type="single"
          collapsible
          defaultValue={node.defaultOpen ? node.id : undefined}
          className="rounded-[var(--app-card-radius-compact)] border border-foreground/[0.08] bg-foreground/[0.04] px-3 dark:border-white/[0.1] dark:bg-white/[0.05]"
        >
          <AccordionItem value={node.id} className="border-b-0">
            <AccordionTrigger className="py-2.5 text-sm font-medium hover:no-underline">
              <div className="min-w-0 text-left">
                <div>{title}</div>
                {summary ? <RowDescription>{summary}</RowDescription> : null}
              </div>
            </AccordionTrigger>
            <AccordionContent className="space-y-2 pb-3">
              {node.children.map(renderChild)}
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      );
    }
    case "CarouselDeck":
      return (
        <Carousel
          aria-label={node.label}
          opts={{ align: "start" }}
          className="w-full"
          data-slot="a2ui-carousel-deck"
        >
          <CarouselContent>
            {node.children.map((childId) => (
              <CarouselItem key={childId} className="basis-full sm:basis-1/2">
                {renderChild(childId)}
              </CarouselItem>
            ))}
          </CarouselContent>
          <div className="mt-2 flex items-center justify-end gap-1.5">
            <CarouselPrevious className="static translate-y-0" />
            <CarouselNext className="static translate-y-0" />
          </div>
        </Carousel>
      );
    case "TabsView": {
      const stateKey = node.fieldName ?? `__tabs_${node.id}`;
      const activeTab =
        typeof inputCtx.fieldValues[stateKey] === "string"
          ? (inputCtx.fieldValues[stateKey] as string)
          : (node.defaultValue ?? node.tabs[0]?.value ?? "");
      const currentTab = node.tabs.find((tab) => tab.value === activeTab) ?? node.tabs[0];
      return (
        <div data-slot="a2ui-tabs-view" className="space-y-3">
          <SegmentedTabs
            value={currentTab?.value ?? ""}
            ariaLabel={node.fieldName ?? "View tabs"}
            mobileColumns={node.tabs.length >= 4 ? 2 : undefined}
            options={node.tabs.map((tab) => ({ value: tab.value, label: tab.label }))}
            onValueChange={(next) => inputCtx.setFieldValue(stateKey, next)}
          />
          {currentTab ? renderChild(currentTab.childId) : null}
        </div>
      );
    }
    case "ScrollAreaBox":
      return (
        <ScrollArea
          data-slot="a2ui-scroll-area-box"
          style={{ maxHeight: `${node.maxHeightPx ?? 240}px` }}
          className="rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)] p-2.5"
        >
          <div className="space-y-2">{node.children.map(renderChild)}</div>
        </ScrollArea>
      );
    case "DialogSurface": {
      const title = readA2uiString(surface, node.title) ?? "";
      const description = readA2uiString(surface, node.description);
      return (
        <Dialog modal>
          <DialogTrigger asChild>
            <Button type="button" size="compact" variant="outline">
              {node.triggerLabel}
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
              {description ? <DialogDescription>{description}</DialogDescription> : null}
            </DialogHeader>
            <div className="space-y-3">{node.children.map(renderChild)}</div>
          </DialogContent>
        </Dialog>
      );
    }
    case "SheetSurface": {
      const title = readA2uiString(surface, node.title) ?? "";
      const description = readA2uiString(surface, node.description);
      return (
        <Sheet modal>
          <SheetTrigger asChild>
            <Button type="button" size="compact" variant="outline">
              {node.triggerLabel}
            </Button>
          </SheetTrigger>
          <SheetContent side={node.side ?? "right"}>
            <SheetHeader>
              <SheetTitle>{title}</SheetTitle>
              {description ? <SheetDescription>{description}</SheetDescription> : null}
            </SheetHeader>
            <div className="mt-4 space-y-3">{node.children.map(renderChild)}</div>
          </SheetContent>
        </Sheet>
      );
    }
    case "DrawerSurface": {
      const title = readA2uiString(surface, node.title) ?? "";
      const description = readA2uiString(surface, node.description);
      return (
        <Drawer>
          <DrawerTrigger asChild>
            <Button type="button" size="compact" variant="outline">
              {node.triggerLabel}
            </Button>
          </DrawerTrigger>
          <DrawerContent>
            <DrawerHeader>
              <DrawerTitle>{title}</DrawerTitle>
              {description ? <DrawerDescription>{description}</DrawerDescription> : null}
            </DrawerHeader>
            <div className="space-y-3 px-4 pb-6">{node.children.map(renderChild)}</div>
          </DrawerContent>
        </Drawer>
      );
    }
    case "AlertDialogSurface": {
      const title = readA2uiString(surface, node.title) ?? "";
      const description = readA2uiString(surface, node.description) ?? "";
      return (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button
              type="button"
              size="compact"
              variant={node.destructive ? "destructive" : "outline"}
            >
              {node.triggerLabel}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{title}</AlertDialogTitle>
              <AlertDialogDescription>{description}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{node.cancelLabel ?? "Cancel"}</AlertDialogCancel>
              <AlertDialogAction onClick={() => inputCtx.triggerAction(node.confirmIntent)}>
                {node.confirmLabel}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      );
    }
    case "PopoverSurface":
      return (
        <Popover>
          <PopoverTrigger asChild>
            <Button type="button" size="compact" variant="outline">
              {node.triggerLabel}
            </Button>
          </PopoverTrigger>
          <PopoverContent className="space-y-2">
            {node.children.map(renderChild)}
          </PopoverContent>
        </Popover>
      );
    case "HoverCardSurface": {
      const title = readA2uiString(surface, node.title) ?? "";
      const description = readA2uiString(surface, node.description);
      const meta = readA2uiString(surface, node.meta);
      return (
        <HoverCard>
          <HoverCardTrigger asChild>
            <Button type="button" size="compact" variant="ghost">
              {node.triggerLabel}
            </Button>
          </HoverCardTrigger>
          <HoverCardContent className="space-y-1">
            <RowLabel>{title}</RowLabel>
            {description ? <RowDescription>{description}</RowDescription> : null}
            {meta ? <p className="text-xs text-muted-foreground">{meta}</p> : null}
          </HoverCardContent>
        </HoverCard>
      );
    }
    case "DropdownMenuControl":
      return (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="compact" variant="outline">
              {node.triggerLabel}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {node.items.map((item) => (
              <DropdownMenuItem
                key={item.intent}
                disabled={item.disabled}
                onSelect={() => inputCtx.triggerAction(item.intent)}
              >
                {item.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      );
    case "CommandSurface":
      return (
        <Command className="rounded-[var(--app-card-radius-compact)] border border-[color:var(--app-card-border-standard)]">
          <CommandInput placeholder={node.placeholder ?? "Search actions"} />
          <CommandList>
            <CommandEmpty>{node.emptyLabel ?? "No matching actions."}</CommandEmpty>
            <CommandGroup>
              {node.items.map((item) => (
                <CommandItem
                  key={item.intent}
                  value={item.label}
                  disabled={item.disabled}
                  onSelect={() => inputCtx.triggerAction(item.intent)}
                >
                  {item.label}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      );
    // Backward-compatible Finance catalog wrappers
    case "PortfolioAllocation":
    case "PortfolioPerformance":
    case "PortfolioSources":
      return <A2uiPortfolioRead component={node.component} value={readA2uiBinding(surface, node.snapshot)} />;
    case "FinanceShareProposal":
      return allowFinanceShare ? (
        <FinanceShareProposal audience={node.audience} />
      ) : (
        <RowDescription>
          {node.audience === "received" ? "Received Finance was offered." : "Portfolio sharing was proposed."}
        </RowDescription>
      );
    case "FinancePortfolioUpload":
      return financeActionOfferId ? (
        <FinancePortfolioUploadCard
          offerId={financeActionOfferId}
          allowUpload
          onFollowUpPrompt={inputCtx.triggerFollowUp}
        />
      ) : (
        <RowDescription>Portfolio upload offered.</RowDescription>
      );
    case "FinanceStockPreview":
      return (
        <FinanceStockPreviewCard
          ticker={node.ticker}
          allowStart={Boolean(onConfirmFinanceAnalysis)}
          defaultOpen={Boolean(onConfirmFinanceAnalysis)}
          onConfirm={onConfirmFinanceAnalysis}
          onFollowUpPrompt={inputCtx.triggerFollowUp}
        />
      );
    case "MarketSnapshot":
      return <FinanceMarketMoversCard view={node.view} historical={!portfolioConversationId} />;
    case "FinanceTopGainers":
      return <FinanceMarketMoversCard view="gainers" historical={!portfolioConversationId} />;
    case "FinancePortfolioPicker":
      return <FinancePortfolioSwitchCard mode={node.mode} allowSwitch={Boolean(financeActionOfferId)} />;
    case "FinancePlaidConnection":
      return financeActionOfferId ? (
        <PlaidConnectorChatCard allowAction />
      ) : (
        <RowDescription>Plaid connection offered.</RowDescription>
      );
    case "SavedPortfolio":
      return portfolioConversationId ? (
        <FinancePortfolioCard
          section={node.section}
          conversationId={portfolioConversationId}
          defaultOpen={node.section !== "sources" && Boolean(financeActionOfferId)}
          onFollowUpPrompt={inputCtx.triggerFollowUp}
        />
      ) : (
        <RowDescription>Saved portfolio requested.</RowDescription>
      );
    case "PortfolioOptimizerSurface":
      return (
        <FinancePortfolioOptimizerCard
          riskProfile={node.riskProfile}
          dataModel={surface.dataModel}
          onFollowUpPrompt={inputCtx.triggerFollowUp}
        />
      );
    case "FinanceStockDecision":
      return (
        <FinanceStockDecisionCard
          ticker={node.ticker}
          decision={node.decision}
          dataModel={surface.dataModel}
          onFollowUpPrompt={inputCtx.triggerFollowUp}
        />
      );
    default:
      return null;
  }
}

class A2uiSurfaceErrorBoundary extends Component<
  { surfaceId: string; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Isolated per-surface crash containment; avoid escalating to GlobalError.
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          data-a2ui-surface-fallback={this.props.surfaceId}
          className="rounded-[var(--app-card-radius-standard)] bg-foreground/[0.035] px-4 py-3 text-[13px] text-muted-foreground dark:bg-white/[0.045]"
        >
          Unable to display this card.
        </div>
      );
    }
    return this.props.children;
  }
}

export function A2uiSurfaceView({
  surfaceId = "surface",
  surface,
  allowFinanceShare = false,
  portfolioConversationId,
  financeActionOfferId,
  onConfirmFinanceAnalysis,
  onSurfaceAction,
  onFollowUpPrompt,
  onBridgeReady,
  hostOnly = false,
  hostControls,
  onFieldValuesChange,
}: {
  surfaceId?: string;
  surface: A2uiSurface;
  allowFinanceShare?: boolean;
  portfolioConversationId?: string;
  financeActionOfferId?: string;
  onConfirmFinanceAnalysis?: (confirmation: string) => Promise<void>;
  onSurfaceAction?: A2uiSurfaceActionHandler;
  onFollowUpPrompt?: (prompt: string) => void;
  onBridgeReady?: (bridge: A2uiAgentBridgeInstance) => void;
  /** Keep host-owned review controls out of the agent's action bridge. */
  hostOnly?: boolean;
  /** Stable host ids for commitment buttons, keyed by intent. */
  hostControls?: A2uiHostControls;
  /** Tells the host about each edit, so leaving the surface keeps the choice. */
  onFieldValuesChange?: (values: A2uiSurfaceFieldValues) => void;
}) {
  const [fieldValues, setFieldValues] = useState<A2uiSurfaceFieldValues>(() =>
    defaultFieldValuesForSurface(surface),
  );
  const [pendingIntent, setPendingIntent] = useState<string | null>(null);
  const [calendarError, setCalendarError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<{
    proposalId: string;
    status: "confirmed" | "dismissed";
    confirmationMessage: string;
  } | null>(null);
  const [, setSettleRevision] = useState(0);
  const followUpsRetired = useContext(A2uiFollowUpsRetiredContext);
  const pendingIntentRef = useRef<symbol | null>(null);
  const fieldValuesRef = useRef<A2uiSurfaceFieldValues>(fieldValues);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    setPendingIntent(null);
    return () => {
      mountedRef.current = false;
      pendingIntentRef.current = null;
    };
  }, [surfaceId]);

  const visibleSurface = useMemo(() =>
    receipt && isPendingCalendarProposalSurface(surface, receipt.proposalId)
      ? createSettledCalendarProposalSurface(surface, receipt)
      : surface,
    [receipt, surface],
  );
  const surfaceRef = useRef(visibleSurface);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleSettled = (event: Event) => {
      const detail = (event as CustomEvent<{
        surfaceId: string;
        domain: string;
        proposalId: string;
        status: "confirmed" | "dismissed";
        message: string;
      }>).detail;
      if (detail?.surfaceId === surfaceId && mountedRef.current) {
        if (detail.domain === "calendar") {
          if (isPendingCalendarProposalSurface(surfaceRef.current, detail.proposalId)) {
            setCalendarError(null);
            setReceipt({
              proposalId: detail.proposalId,
              status: detail.status,
              confirmationMessage: detail.message,
            });
          }
          return;
        }
        setSettleRevision((rev) => rev + 1);
      }
    };
    window.addEventListener(A2UI_SURFACE_SETTLED_EVENT, handleSettled);
    return () => {
      window.removeEventListener(A2UI_SURFACE_SETTLED_EVENT, handleSettled);
    };
  }, [surfaceId]);

  // Client-only in-memory secretRef map: never serialized into A2uiSurface.dataModel or snapshot().
  const secretRefsRef = useRef<Map<string, string>>(new Map());
  const onSurfaceActionRef = useRef(onSurfaceAction);
  const onBridgeReadyRef = useRef(onBridgeReady);
  const onFieldValuesChangeRef = useRef(onFieldValuesChange);

  useLayoutEffect(() => {
    onFieldValuesChangeRef.current = onFieldValuesChange;
    onSurfaceActionRef.current = onSurfaceAction;
    onBridgeReadyRef.current = onBridgeReady;
  }, [onBridgeReady, onFieldValuesChange, onSurfaceAction]);

  useEffect(() => {
    surfaceRef.current = visibleSurface;
    const defaults = defaultFieldValuesForSurface(surface);
    const current = fieldValuesRef.current;
    let changed = false;
    const merged: A2uiSurfaceFieldValues = { ...current };
    for (const [key, val] of Object.entries(defaults)) {
      if (!(key in merged)) {
        merged[key] = val;
        changed = true;
      }
    }
    if (changed) {
      fieldValuesRef.current = merged;
      setFieldValues(merged);
    }
    notifyActiveA2uiBridgeChanged();
  }, [surface, visibleSurface]);

  const setFieldValue = useCallback((fieldName: string, value: A2uiFieldValue) => {
    const next = { ...fieldValuesRef.current, [fieldName]: value };
    fieldValuesRef.current = next;
    setFieldValues(next);
    onFieldValuesChangeRef.current?.(next);
    notifyActiveA2uiBridgeChanged();
  }, []);

  const setSecretRefValue = useCallback((secretRef: string, value: string) => {
    if (!value) {
      secretRefsRef.current.delete(secretRef);
    } else {
      secretRefsRef.current.set(secretRef, value);
    }
    notifyActiveA2uiBridgeChanged();
  }, []);

  const hasSecretRefValue = useCallback((secretRef: string) => {
    const val = secretRefsRef.current.get(secretRef);
    return Boolean(val && val.length > 0);
  }, []);

  const cancelPendingAction = useCallback(() => {
    pendingIntentRef.current = null;
    if (mountedRef.current) {
      setPendingIntent(null);
    }
  }, []);

  const triggerAction = useCallback(
    (intent: string) => {
      if (pendingIntentRef.current) return;
      const secretRefsPresent = Array.from(secretRefsRef.current.entries())
        .filter(([, value]) => value.length > 0)
        .map(([key]) => key);
      const handler = onSurfaceActionRef.current;
      if (!handler) return;
      const calendar = /^calendar\.(confirm|dismiss)_proposal(:|$)/.test(intent);
      // A second tap can retry the same intent while the old provider window returns.
      const attempt = Symbol(intent);
      pendingIntentRef.current = attempt;
      const isCurrent = () => mountedRef.current && pendingIntentRef.current === attempt;
      if (calendar) {
        setPendingIntent(intent);
        setCalendarError(null);
      }
      const finish = () => {
        if (!isCurrent()) return;
        pendingIntentRef.current = null;
        if (mountedRef.current) setPendingIntent(null);
      };
      let result: void | Promise<void>;
      try {
        result = handler(surfaceId, intent, {
          fieldValues: fieldValuesRef.current,
          secretRefsPresent,
          ...(intent.startsWith("connector.") || intent === "plaid.connect" ? { isCurrent } : {}),
          ...(calendar ? { onCalendarError: setCalendarError } : {}),
        });
      } catch {
        if (calendar && mountedRef.current) setCalendarError(CALENDAR_UNCERTAIN_MESSAGE);
        finish();
        return;
      }
      if (!result || typeof (result as Promise<unknown>).then !== "function") {
        finish();
        return;
      }
      if (!calendar) setPendingIntent(intent);
      void result.then(finish, () => {
        if (calendar && mountedRef.current) setCalendarError(CALENDAR_UNCERTAIN_MESSAGE);
        finish();
      });
    },
    [surfaceId],
  );

  useEffect(() => {
    if (hostOnly) return;
    const bridge = createA2uiAgentBridge({
      getSurfaces: () => new Map([[surfaceId, surfaceRef.current]]),
      getFieldValues: () => fieldValuesRef.current,
      setFieldValue: (_sid, fieldName, value) => setFieldValue(fieldName, value),
      hasSecretRefValue,
      onSurfaceAction: (sid, intent, payload) =>
        onSurfaceActionRef.current?.(sid, intent, payload),
    });
    const unregister = registerActiveA2uiBridge(surfaceId, bridge);
    onBridgeReadyRef.current?.(bridge);
    return unregister;
  }, [hasSecretRefValue, hostOnly, setFieldValue, surfaceId]);

  const renderSurfaceBody = (activeSurface: A2uiSurface) => {
    const proposalId = activeSurface.dataModel?.proposalId;
    const uncertain = typeof proposalId === "string" && isCalendarConfirmationUncertain(proposalId);
    const refusedMessage = typeof proposalId === "string"
      ? getCalendarProposalRefusalMessage(proposalId)
      : null;
    const error = uncertain
      ? CALENDAR_UNCERTAIN_MESSAGE
      : refusedMessage ?? calendarError;
    const inputCtx: A2uiInputContext = {
      surfaceId,
      surface: activeSurface,
      fieldValues,
      pendingIntent,
      calendarBlocked: uncertain || error === CALENDAR_UNCERTAIN_MESSAGE,
      calendarConfirmBlocked: Boolean(refusedMessage),
      setFieldValue,
      setSecretRefValue,
      hasSecretRefValue,
      triggerAction,
      triggerFollowUp: onFollowUpPrompt,
      followUpsRetired,
      hostControls,
    };
    const rootNode = activeSurface.components.get("root");
    if (!rootNode) return null;
    const rootCapability =
      rootNode.component === "SurfaceCard" && rootNode.capabilityAccent
        ? rootNode.capabilityAccent
        : "neutral";
    return (
      <div
        data-a2ui-surface={surfaceId}
        data-one-type-scale="16-14-12"
        data-capability-accent={rootCapability}
        className="min-w-0 space-y-2"
      >
        <A2uiSurfaceErrorBoundary surfaceId={surfaceId}>
          <SurfaceNode
            surfaceId={surfaceId}
            surface={activeSurface}
            id="root"
            inputCtx={inputCtx}
            onCancelPendingAction={cancelPendingAction}
            allowFinanceShare={allowFinanceShare}
            portfolioConversationId={portfolioConversationId}
            financeActionOfferId={financeActionOfferId}
            onConfirmFinanceAnalysis={onConfirmFinanceAnalysis}
          />
        </A2uiSurfaceErrorBoundary>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>
    );
  };

  if (isHydratedFinanceSurface(surface)) {
    return (
      <A2uiHydratedFinanceSurface
        surfaceId={surfaceId}
        surface={surface}
        portfolioConversationId={portfolioConversationId}
        render={renderSurfaceBody}
      />
    );
  }
  return renderSurfaceBody(visibleSurface);
}

function A2uiHydratedFinanceSurface({
  surfaceId,
  surface,
  portfolioConversationId,
  render,
}: {
  surfaceId?: string;
  surface: A2uiSurface;
  portfolioConversationId?: string;
  render: (hydrated: A2uiSurface) => ReactNode;
}) {
  const hydratedSurface = useA2uiVaultFinanceHydration(surface, portfolioConversationId, surfaceId);
  return <>{render(hydratedSurface)}</>;
}
