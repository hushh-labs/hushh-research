"use client";

import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import {
  createContext,
  useContext,
  useRef,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import type { LucideIcon } from "@/components/icons";
import { BriefcaseBusiness, ShieldAlert, ShieldCheck } from "@/components/icons";
import { usePathname, useRouter } from "next/navigation";

import { usePersonaState } from "@/lib/persona/persona-context";
import { ROUTES } from "@/lib/navigation/routes";
import { RIA_COPY } from "@/lib/ria/ria-screen-copy";
import { Button } from "@hushh/morphy/ui/button";

import {
  AppPageContentRegion,
  AppPageHeaderRegion,
  AppPageShell,
  type AppPageShellWidth,
} from "@/components/app-ui/app-page-shell";
import {
  NativeTestBeacon,
  type NativeTestAuthState,
  type NativeTestDataState,
} from "@/components/app-ui/native-test-beacon";
import {
  PageHeader,
  SectionHeader,
} from "@/components/app-ui/page-sections";
import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { useAuth } from "@/hooks/use-auth";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";
import { NativeWorkspaceRoute, type NativeWorkspaceSurfaceSection } from "@/lib/capacitor/native-workspace-surface";
import { RiaRouteSelector, useRiaRouteTabs } from "@/components/ria/layout/ria-route-selector";
import {
  SurfaceCard,
  SurfaceInset,
  SurfaceStack,
  type SurfaceAccent,
  type SurfaceTone,
} from "@/components/app-ui/surfaces";
import { cn } from "@/lib/utils";
import { isRiaVerified, riaVerificationStatusOf } from "@/lib/ria/ria-verification";

const RIA_AGENT_HEADER_CLASSNAME =
  "[&>div:first-child]:!gap-3.5 [&_[data-slot=page-header-actions]]:!self-center [&_[data-slot=page-header-row]]:!items-center";

const ADVISOR_SETUP_NOTICE =
  "Complete your advisor onboarding and credential verification to unlock client management and advisor tools.";

const RiaPrimaryWorkspaceContext = createContext(false);

function isRiaPrimaryWorkspacePath(pathname: string | null): boolean {
  const normalizedPathname = pathname?.replace(/\/+$/, "") || "/";
  return (
    normalizedPathname === ROUTES.RIA_PROFILE ||
    normalizedPathname === ROUTES.RIA_CLIENTS ||
    normalizedPathname === ROUTES.RIA_PICKS
  );
}

/**
 * Persistent shell for the three primary RIA workspace routes.
 *
 * `/ria/layout.tsx` survives pathname changes between Profile, Clients, and
 * Picks. Keeping the identity header and route selector here means those
 * elements stay mounted while each route page replaces only its content.
 */
export function RiaPrimaryWorkspaceShell({
  children,
}: {
  children: ReactNode;
}) {
  useInterfaceRevision();
  const pathname = usePathname();

  const frame = useRef<HTMLDivElement>(null);
  const selection = useRef<((value: string) => void) | null>(null);
  if (!isRiaPrimaryWorkspacePath(pathname)) return <>{children}</>;

  const body = (
    <RiaPrimaryWorkspaceContext.Provider value>
      <AppPageShell as="main" ref={frame} fitContent width="agent" headerContentSpacing="compact" data-one-type-scale="16-14-12">
        <AppPageHeaderRegion data-top-extension-tight="true" className="space-y-[var(--page-header-section-gap)]">
          <PageHeader
            title="Advisor"
            accent="ria"
            titleRole="agent"
            actionsInlineMobile
            className={RIA_AGENT_HEADER_CLASSNAME}
          />
          <TopBarRouteExtension width="agent" className="pb-0">
            <div data-top-chrome-collapse-consumer="">
              <RiaRouteSelector selectionRef={selection} />
            </div>
          </TopBarRouteExtension>
        </AppPageHeaderRegion>
        {children}
      </AppPageShell>
    </RiaPrimaryWorkspaceContext.Provider>
  );
  return customNativePresentationEnabled()
    ? <AdvisorGateProjection frame={frame} selection={selection}>{body}</AdvisorGateProjection>
    : body;
}

function AdvisorGateProjection({ frame, selection, children }: {
  frame: React.RefObject<HTMLDivElement | null>;
  selection: React.RefObject<((value: string) => void) | null>;
  children: ReactNode;
}) {
  const { userId } = useAuth();
  const router = useRouter();
  const pathname = usePathname()?.replace(/\/+$/, "");
  const tabs = useRiaRouteTabs();
  const { riaCapability, riaOnboardingStatus, loading, refreshing } = usePersonaState();
  const setup = riaCapability === "setup";
  const verification = (!refreshing || Boolean(riaOnboardingStatus)) &&
    !isRiaVerified(riaVerificationStatusOf(riaOnboardingStatus));
  // Picks owns the redirect to onboarding for setup-only advisors.
  const picks = pathname === ROUTES.RIA_PICKS;
  const active = !loading && (picks ? !setup && verification : pathname === ROUTES.RIA_CLIENTS && (setup || verification));
  const gate = setup ? RIA_COPY.clients.setupGate : RIA_COPY.clients.verifyGate;
  const sections: NativeWorkspaceSurfaceSection[] = [{
    key: "advisor-access", title: setup ? "Advisor Setup" : RIA_COPY.clients.verifyGate.eyebrow,
    rows: [
      { key: "reason", label: gate.title, detail: gate.description, symbol: setup ? "person.badge.shield.checkmark" : "lock.shield" },
      { key: "status", label: setup ? ADVISOR_SETUP_NOTICE : RIA_COPY.clients.verifyGate.body },
      ...(setup ? [] : [{ key: "verify", label: RIA_COPY.clients.verifyGate.cta, prominent: true,
        web: true, run: () => router.push(ROUTES.RIA_ONBOARDING) }]),
    ],
  }];
  return <NativeWorkspaceRoute owner={userId} workspace="ria" path={picks ? ROUTES.RIA_PICKS : ROUTES.RIA_CLIENTS} active={active}
    title="Advisor" sections={sections} frame={frame} tabs={tabs ? { label: "Advisor", options: tabs.tabs.map((tab) => ({
      key: tab.value, label: tab.label, selected: tab.value === tabs.activeValue, run: () => selection.current?.(tab.value),
    })) } : undefined}>{children}</NativeWorkspaceRoute>;
}

export function RiaPageShell({
  eyebrow,
  title,
  description,
  actions,
  icon = BriefcaseBusiness,
  statusPanel,
  showRouteSelector = false,
  children,
  // "standard" (90rem / 1440px) matched Connect and Marketplace, but those
  // are directory-browsing surfaces; RIA's own screens are read-and-act
  // workspaces, closer in shape to Location's primary surface, which uses
  // "agent" (880px). At phone width the two are visually identical --
  // both exceed the viewport, so `width: 100%` governs either way -- the
  // difference shows up on an iPad or any Capacitor window wider than a
  // phone, which is where "very wide, wrong container" was reported from.
  width = "agent",
  // "page" for a screen inside RIA (an account, a request, one client's
  // workspace); "agent" for a screen a person lands on, which wears the same
  // hero header as Location -- a filled accent tile and the larger title.
  titleRole = "page",
  className,
  headerClassName,
  contentClassName,
  stackClassName,
  nativeTest,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: ReactNode;
  icon?: LucideIcon | null;
  statusPanel?: ReactNode;
  showRouteSelector?: boolean;
  children: ReactNode;
  width?: AppPageShellWidth;
  titleRole?: "page" | "agent";
  className?: string;
  headerClassName?: string;
  contentClassName?: string;
  stackClassName?: string;
  nativeTest?: {
    routeId: string;
    marker: string;
    authState: "authenticated" | "public" | "anonymous" | "redirecting" | "pending";
    dataState:
      | "booting"
      | "loading"
      | "loaded"
      | "empty-valid"
      | "unavailable-valid"
      | "redirect-valid"
      | "error";
    errorCode?: string | null;
    errorMessage?: string | null;
  };
}) {
  const isInsidePrimaryWorkspace = useContext(RiaPrimaryWorkspaceContext);

  if (isInsidePrimaryWorkspace) {
    return (
      <>
        {nativeTest ? <NativeTestBeacon {...nativeTest} /> : null}
        <AppPageContentRegion className={cn("mt-[var(--page-header-section-gap)]", contentClassName)}>
          <SurfaceStack className={stackClassName}>
            {statusPanel ? <div>{statusPanel}</div> : null}
            {children}
          </SurfaceStack>
        </AppPageContentRegion>
      </>
    );
  }

  return (
    <AppPageShell
      as="main"
      fitContent
      width={width}
      headerContentSpacing={titleRole === "agent" ? "compact" : "standard"}
      className={className}
      nativeTest={nativeTest}
      data-one-type-scale="16-14-12"
    >
      <AppPageHeaderRegion
        data-top-extension-tight={showRouteSelector ? "true" : undefined}
        className={cn(titleRole === "agent" ? "space-y-[var(--page-header-section-gap)]" : "pt-2 sm:pt-3", headerClassName)}
      >
        <PageHeader
          eyebrow={eyebrow}
          title={title}
          description={description}
          actions={actions}
          actionsInlineMobile={titleRole === "agent"}
          icon={icon ?? undefined}
          accent="ria"
          titleRole={titleRole}
          className={
            titleRole === "agent"
              ? RIA_AGENT_HEADER_CLASSNAME
              : undefined
          }
        />
        {showRouteSelector ? (
          <TopBarRouteExtension width="agent" className="pb-0">
            <div data-top-chrome-collapse-consumer="">
              <RiaRouteSelector />
            </div>
          </TopBarRouteExtension>
        ) : null}
      </AppPageHeaderRegion>

      <AppPageContentRegion className={contentClassName}>
        <SurfaceStack className={stackClassName}>
          {statusPanel ? <div>{statusPanel}</div> : null}
          {children}
        </SurfaceStack>
      </AppPageContentRegion>
    </AppPageShell>
  );
}

export function RiaSurface({
  children,
  className,
  accent = "none",
  tone = "default",
  ...props
}: ComponentPropsWithoutRef<typeof SurfaceCard> & {
  accent?: SurfaceAccent;
  tone?: SurfaceTone;
}) {
  return (
    <SurfaceCard tone={tone} accent={accent} className={className} {...props}>
      {children}
    </SurfaceCard>
  );
}

export function RiaCompatibilityState({
  title,
  description,
  nativeTest,
  standalone = false,
}: {
  title: string;
  description: string;
  standalone?: boolean;
  nativeTest?: {
    routeId: string;
    marker: string;
    authState: NativeTestAuthState;
    dataState: NativeTestDataState;
  };
}) {
  const router = useRouter();
  const content = (
    <section className="space-y-4">
      {nativeTest ? <NativeTestBeacon {...nativeTest} /> : null}
      <SectionHeader
        eyebrow="Advisor Setup"
        title={title}
        description={description}
        icon={ShieldCheck}
      />
      <RiaSurface className="space-y-4 p-5 sm:p-6">
        <p className="text-sm leading-6 text-muted-foreground">
          {ADVISOR_SETUP_NOTICE}
        </p>
        <div>
          <Button
            className="h-11 rounded-full bg-[color:var(--ria-gold,var(--app-accent))] px-6 text-sm font-semibold text-[color:var(--app-accent-fg)] hover:bg-[color:var(--app-accent-hover)] cursor-pointer"
            onClick={() => router.push(ROUTES.RIA_ONBOARDING)}
            data-testid="ria-setup-onboarding-cta"
          >
            Start advisor onboarding
          </Button>
        </div>
      </RiaSurface>
    </section>
  );
  return standalone
    ? <AppPageShell width="agent" fitContent><AppPageContentRegion>{content}</AppPageContentRegion></AppPageShell>
    : content;
}

export function MetricTile({
  label,
  value,
  helper,
}: {
  label: string;
  value: string;
  helper?: string;
}) {
  return (
    <SurfaceInset className="p-4">
      <p data-one-type-role="caption" className="text-one-caption font-normal leading-[18px] tracking-normal text-muted-foreground">{label}</p>
      <p data-one-type-role="title" className="mt-2 text-one-title font-semibold tracking-tight text-foreground">{value}</p>
      {helper ? <p data-one-type-role="caption" className="mt-1 text-one-caption text-muted-foreground">{helper}</p> : null}
    </SurfaceInset>
  );
}

type RiaStatusTone = "neutral" | "warning" | "success" | "critical";

type RiaStatusItem = {
  label: string;
  value: string;
  helper?: string;
  tone?: RiaStatusTone;
};

const STATUS_TONE_STYLES: Record<RiaStatusTone, string> = {
  neutral: "border-border/60 bg-[color:var(--app-card-surface-compact)] text-foreground",
  warning: "border-[color:var(--ria-warning-border)] bg-[color:var(--app-card-surface-compact)] text-foreground",
  success: "border-[color:var(--ria-success-border)] bg-[color:var(--app-card-surface-compact)] text-foreground",
  critical: "border-[color:var(--ria-danger-border)] bg-[color:var(--app-card-surface-compact)] text-foreground",
};

export function RiaStatusPanel({
  title,
  description,
  items,
  actions,
  className,
  eyebrow = "Status",
  dataTestId,
}: {
  title: string;
  description?: string;
  items: RiaStatusItem[];
  actions?: ReactNode;
  className?: string;
  eyebrow?: string;
  dataTestId?: string;
}) {
  return (
    <RiaSurface
      accent="ria"
      className={cn("space-y-5 p-5 sm:p-6", className)}
      data-testid={dataTestId}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 space-y-1.5">
          <div className="flex items-center gap-3">
            <span className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[18px] border border-[color:var(--app-card-border-strong)] bg-[color:var(--app-card-surface-compact)] text-foreground shadow-[var(--shadow-xs)]">
              <ShieldCheck className="h-4 w-4" />
            </span>
            <p data-one-type-role="caption" className="text-one-caption font-normal leading-[18px] tracking-normal text-muted-foreground">
              {eyebrow}
            </p>
          </div>
          <div className="space-y-1">
            <h2 data-one-type-role="heading" className="text-one-heading font-semibold tracking-tight leading-[22px] text-foreground">
              {title}
            </h2>
            {description ? (
              <p data-one-type-role="caption" className="max-w-2xl text-one-caption text-muted-foreground">
                {description}
              </p>
            ) : null}
          </div>
        </div>
        {actions ? <div className="flex shrink-0 flex-wrap gap-2">{actions}</div> : null}
      </div>

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {items.map((item) => (
          <div
            key={`${item.label}-${item.value}`}
            className={cn(
              "rounded-[var(--app-card-radius-compact)] border px-4 py-3.5 shadow-[var(--shadow-xs)] sm:px-5",
              STATUS_TONE_STYLES[item.tone || "neutral"]
            )}
          >
            <p data-one-type-role="caption" className="text-one-caption font-normal leading-[18px] tracking-normal text-muted-foreground">
              {item.label}
            </p>
            <p data-one-type-role="label" className="mt-1.5 text-one-heading font-semibold tracking-tight text-foreground">{item.value}</p>
            {item.helper ? <p data-one-type-role="caption" className="mt-1 text-one-caption text-muted-foreground">{item.helper}</p> : null}
          </div>
        ))}
      </div>
    </RiaSurface>
  );
}

export { isRiaVerified };

export function RiaVerificationGate({ children }: { children: ReactNode }) {
  const router = useRouter();
  const { riaOnboardingStatus, loading, refreshing } = usePersonaState();
  const status = riaVerificationStatusOf(riaOnboardingStatus);

  // A cached persona ends `loading` before the advisor status arrives; while it
  // is still being fetched the status is unknown, not unverified.
  if (loading || (refreshing && !riaOnboardingStatus)) return null;

  if (!isRiaVerified(status)) {
    return (
      <div className="mx-auto my-12 flex w-full max-w-xl flex-col items-center px-4 text-center sm:px-6">
        {/* Header Icon */}
        <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] text-[color:var(--ria-gold,var(--app-accent))]">
          <ShieldAlert className="h-7 w-7" />
        </div>

        {/* Eyebrow */}
        <p data-one-type-role="caption" className="text-one-action font-semibold uppercase tracking-[0.18em] text-[color:var(--ria-gold,var(--app-accent))]">
          {RIA_COPY.clients.verifyGate.eyebrow}
        </p>

        {/* Title */}
        <h2 data-one-type-role="title" className="mt-2 text-one-title font-semibold tracking-tight text-foreground">
          {RIA_COPY.clients.verifyGate.title}
        </h2>

        {/* Description */}
        <p data-one-type-role="body" className="mt-3 max-w-md text-one-body leading-relaxed text-muted-foreground">
          {RIA_COPY.clients.verifyGate.description}
        </p>

        {/* Status Note */}
        <p data-one-type-role="caption" className="mt-3 text-one-action font-medium text-muted-foreground/70">
          {RIA_COPY.clients.verifyGate.body}
        </p>

        {/* Action CTA Button */}
        <Button
          data-one-type-role="action"
          className="mt-6 h-11 rounded-full bg-[color:var(--ria-gold,var(--app-accent))] px-8 text-one-action font-semibold text-[color:var(--app-accent-fg)] shadow-lg transition-[background-color,color,transform,box-shadow] duration-150 hover:bg-[color:var(--app-accent-hover)] cursor-pointer"
          onClick={() => router.push(ROUTES.RIA_ONBOARDING)}
          data-testid="ria-clients-verify-gate-cta"
        >
          {RIA_COPY.clients.verifyGate.cta}
          <ShieldCheck className="ml-2 h-4 w-4" />
        </Button>
      </div>
    );
  }

  return <>{children}</>;
}
