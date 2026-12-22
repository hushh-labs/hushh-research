"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Check, ChevronRight, KeyRound, Smartphone } from "@/components/icons";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { Button } from "@hushh/morphy/ui/button";

import {
  A2uiSurfaceView,
  type A2uiSurfaceActionHandler,
} from "@/components/a2ui/a2ui-surface-view";
import {
  CHAT_WELCOME_COPY_CLASSNAME,
  OneChatBubble,
} from "@/components/agent/chat-message-styles";
import {
  ConnectorBrandMark,
  type ConnectorBrand,
} from "@/components/agent/connector-brand-mark";
import {
  SurfaceCard,
  SurfaceCardContent,
  SurfaceCardDescription,
  SurfaceCardHeader,
  SurfaceCardTitle,
} from "@/components/app-ui/surfaces";
import { SettingsGroup } from "@/components/app-ui/settings-ui";
import { MarketingPreferencePanel } from "@/components/account/marketing-preference-panel";
import type { useMarketingPreference } from "@/components/account/use-marketing-preference";
import { PwmResearchDisclosure } from "@/components/onboarding/setup/pwm-research-disclosure";
import {
  DEFAULT_ONE_NAME,
  ONE_NAME_MAX_LENGTH,
} from "@/lib/agent/one-name-preference";
import {
  buildOnboardingNameSurface,
  buildOnboardingStyleSurface,
} from "@/lib/onboarding/value-first-a2ui-surfaces";
import {
  VALUE_FIRST_STYLE_LABELS,
  resolveOnboardingAgentName,
  type ValueFirstConnectorId,
  type ValueFirstOnboardingDraft,
  type ValueFirstStylePreset,
} from "@/lib/onboarding/value-first-onboarding-state";
import {
  buildOneSetupCapabilityRoute,
  buildOneSetupCloudRoute,
  buildPhoneMandateRoute,
  ROUTES,
} from "@/lib/navigation/routes";
import { cn } from "@/lib/utils";

interface ConnectorRowSpec {
  id: ValueFirstConnectorId;
  brand: ConnectorBrand;
  title: string;
  valueLine: string;
  href?: string;
}

const VALUE_FIRST_CONNECTORS: readonly ConnectorRowSpec[] = [
  {
    id: "gmail",
    brand: "gmail",
    title: "Mail",
    valueLine: "Find emails that need a reply and summarize threads.",
    href: buildOneSetupCapabilityRoute("gmail"),
  },
  {
    id: "calendar",
    brand: "calendar",
    title: "Calendar",
    valueLine: "See your week clearly and find open time.",
    href: buildOneSetupCapabilityRoute("calendar"),
  },
  {
    id: "drive",
    brand: "drive",
    title: "Drive",
    valueLine: "Reference your documents and files when you ask.",
  },
  {
    id: "finance",
    brand: "plaid",
    title: "Finance",
    valueLine: "Track accounts, holdings, and spending privately.",
    href: buildOneSetupCapabilityRoute("finance"),
  },
  {
    id: "contacts",
    brand: "contacts",
    title: "Contacts",
    valueLine: "Match people you know and coordinate easily.",
  },
] as const;

function firstNameFromDisplay(displayName: string | null | undefined): string {
  const cleaned = (displayName ?? "").trim();
  if (!cleaned) return "";
  const first = cleaned.split(/\s+/)[0] ?? "";
  return first.slice(0, 24);
}

export interface ValueFirstA2uiOnboardingProps {
  ownerDisplayName?: string | null;
  draft: ValueFirstOnboardingDraft;
  onUpdateDraft: (patch: Partial<ValueFirstOnboardingDraft>) => void;
  connectedCapabilityIds: ReadonlySet<string>;
  returnTo: string | null;
  phoneState: "loading" | "required" | "complete";
  byokKeyRequired: boolean;
  provisioningBusy: boolean;
  provisioningError: string | null;
  onRetryProvisioning: () => void;
  canFinish: boolean;
  finishing: boolean;
  onFinish: () => void;
  onOpenMemoryImport: () => void;
  onNavigateConnector: (href: string, id: ValueFirstConnectorId) => void;
  initialContactsAvailable: boolean;
  initialContactsStatus: string;
  initialContactsConnectedCount: number;
  onStartInitialContacts: () => void;
  emailPreference: ReturnType<typeof useMarketingPreference>;
}

export function ValueFirstA2uiOnboarding({
  ownerDisplayName,
  draft,
  onUpdateDraft,
  connectedCapabilityIds,
  returnTo,
  phoneState,
  byokKeyRequired,
  provisioningBusy,
  provisioningError,
  onRetryProvisioning,
  canFinish,
  finishing,
  onFinish,
  onOpenMemoryImport,
  onNavigateConnector,
  initialContactsAvailable,
  initialContactsStatus,
  initialContactsConnectedCount,
  onStartInitialContacts,
  emailPreference,
}: ValueFirstA2uiOnboardingProps) {
  const [nameError, setNameError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const firstName = firstNameFromDisplay(ownerDisplayName);
  const greetingPrefix = firstName ? `Hi ${firstName}, I'm One.` : "Hi, I'm One.";

  // Frame each new conversational step cleanly from the top of the scroll root.
  useEffect(() => {
    const scrollRoot = rootRef.current?.closest<HTMLElement>(
      '[data-app-scroll-root="true"]',
    );
    if (scrollRoot && typeof scrollRoot.scrollTo === "function") {
      scrollRoot.scrollTo({ top: 0 });
    }
  }, [draft.step]);

  const nameSurface = useMemo(
    () =>
      buildOnboardingNameSurface({
        initialPreset: draft.namePreset,
        initialCustomName:
          draft.namePreset === "custom" ? draft.agentName : "",
      }),
    [draft.agentName, draft.namePreset],
  );

  const styleSurface = useMemo(
    () =>
      buildOnboardingStyleSurface({
        agentName: draft.agentName,
        initialPreset: draft.stylePreset,
        initialCustomNote: draft.customStyleNote,
      }),
    [draft.agentName, draft.stylePreset, draft.customStyleNote],
  );

  const handleNameAction: A2uiSurfaceActionHandler = (_sid, intent, payload) => {
    if (intent === "onboarding.name_keep_default") {
      setNameError(null);
      onUpdateDraft({
        agentName: DEFAULT_ONE_NAME,
        namePreset: "One",
        nameAnswered: false,
        step: "style",
      });
      return;
    }
    if (intent === "onboarding.name_continue") {
      const rawPreset =
        typeof payload.fieldValues.namePreset === "string"
          ? payload.fieldValues.namePreset
          : draft.namePreset;
      const rawCustom =
        typeof payload.fieldValues.customName === "string"
          ? payload.fieldValues.customName
          : "";
      const resolved = resolveOnboardingAgentName(rawPreset, rawCustom);
      if (!resolved.valid) {
        setNameError(
          `Enter up to ${ONE_NAME_MAX_LENGTH} letters, numbers, or spaces, or choose a quick pick.`,
        );
        return;
      }
      setNameError(null);
      onUpdateDraft({
        agentName: resolved.name,
        namePreset: resolved.preset,
        nameAnswered: resolved.name !== DEFAULT_ONE_NAME,
        step: "style",
      });
    }
  };

  const handleStyleAction: A2uiSurfaceActionHandler = (_sid, intent, payload) => {
    const rawPreset =
      typeof payload.fieldValues.stylePreset === "string"
        ? (payload.fieldValues.stylePreset as ValueFirstStylePreset)
        : draft.stylePreset;
    const rawCustomNote =
      typeof payload.fieldValues.customStyleNote === "string"
        ? payload.fieldValues.customStyleNote
        : draft.customStyleNote;

    if (intent === "onboarding.style_back") {
      onUpdateDraft({
        stylePreset: rawPreset,
        customStyleNote: rawCustomNote,
        step: "name",
      });
      return;
    }
    if (intent === "onboarding.style_continue") {
      onUpdateDraft({
        stylePreset: rawPreset,
        customStyleNote: rawCustomNote,
        styleAnswered: true,
        step: "connectors",
      });
    }
  };

  const toggleConnectorSelection = (id: ValueFirstConnectorId) => {
    const has = draft.selectedConnectors.includes(id);
    const next = has
      ? draft.selectedConnectors.filter((item) => item !== id)
      : [...draft.selectedConnectors, id];
    onUpdateDraft({ selectedConnectors: next });
  };

  const handleConnectorPress = (connector: ConnectorRowSpec) => {
    if (connector.id === "contacts" && initialContactsAvailable) {
      if (!draft.selectedConnectors.includes("contacts")) {
        onUpdateDraft({
          selectedConnectors: [...draft.selectedConnectors, "contacts"],
        });
      }
      onStartInitialContacts();
      return;
    }
    if (connector.href) {
      if (!draft.selectedConnectors.includes(connector.id)) {
        onUpdateDraft({
          selectedConnectors: [...draft.selectedConnectors, connector.id],
        });
      }
      onNavigateConnector(connector.href, connector.id);
      return;
    }
    toggleConnectorSelection(connector.id);
  };

  const advancedHostingHref = buildOneSetupCloudRoute(returnTo);
  const phoneVerifyHref = buildPhoneMandateRoute(ROUTES.ONE_SETUP);
  const styleSummaryLabel =
    draft.stylePreset === "custom" && draft.customStyleNote.trim()
      ? draft.customStyleNote.trim().slice(0, 64)
      : VALUE_FIRST_STYLE_LABELS[draft.stylePreset];

  return (
    <div
      ref={rootRef}
      data-testid="value-first-a2ui-onboarding"
      data-onboarding-step={draft.step}
      className="mx-auto flex w-full max-w-[36rem] flex-col gap-4 pb-6"
    >
      {/* Conversational Step 1 */}
      {draft.step === "name" ? (
        <div className="motion-step-enter flex flex-col gap-3.5">
          <OneChatBubble tone="assistant" className={CHAT_WELCOME_COPY_CLASSNAME}>
            {greetingPrefix} I help with your mail, calendar, money, and daily tasks privately.
          </OneChatBubble>

          <A2uiSurfaceView
            key="onboarding-step-name"
            surfaceId="onboarding-step-name"
            surface={nameSurface}
            hostOnly
            onSurfaceAction={handleNameAction}
          />

          {nameError ? (
            <p role="alert" className="px-1 text-xs font-medium text-destructive">
              {nameError}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Conversational Step 2 */}
      {draft.step === "style" ? (
        <div className="motion-step-enter flex flex-col gap-3.5">
          <div className="flex justify-end">
            <OneChatBubble tone="user" className="max-w-[82%]">
              {draft.agentName}
            </OneChatBubble>
          </div>
          <OneChatBubble tone="assistant" className={CHAT_WELCOME_COPY_CLASSNAME}>
            {draft.agentName === DEFAULT_ONE_NAME
              ? "One it is. How should I talk with you?"
              : `You can call me ${draft.agentName}. How should I talk with you?`}
          </OneChatBubble>

          <A2uiSurfaceView
            key="onboarding-step-style"
            surfaceId="onboarding-step-style"
            surface={styleSurface}
            hostOnly
            onSurfaceAction={handleStyleAction}
          />
        </div>
      ) : null}

      {/* Conversational Step 3 */}
      {draft.step === "connectors" ? (
        <div className="motion-step-enter flex flex-col gap-3.5">
          <div className="flex justify-end">
            <OneChatBubble tone="user" className="max-w-[82%]">
              {styleSummaryLabel}
            </OneChatBubble>
          </div>
          <OneChatBubble tone="assistant" className={CHAT_WELCOME_COPY_CLASSNAME}>
            Got it. Connect the apps you want me to help with, or skip for now.
          </OneChatBubble>

          <SurfaceCard
            tone="default"
            accent="neutral"
            data-testid="onboarding-connectors-card"
            className="relative min-w-0"
          >
            <SurfaceCardHeader className="space-y-1.5 px-5 pt-5 pb-2">
              <SurfaceCardTitle className="text-[16.5px] font-semibold leading-[1.3] tracking-[-0.02em] text-foreground">
                Set up your connectors
              </SurfaceCardTitle>
              <SurfaceCardDescription className="text-[13px] leading-[1.45] text-muted-foreground">
                Connect what helps most today. Everything here is optional.
              </SurfaceCardDescription>
            </SurfaceCardHeader>

            <SurfaceCardContent className="min-w-0 space-y-4 px-5 pt-2 pb-5">
              {/* Step tracker matching A2UI StepTracker grammar from Steps 1 & 2 */}
              <ol
                aria-label="Setup steps"
                className="grid grid-cols-1 gap-2 sm:grid-cols-3"
              >
                <li className="flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                  <Check className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">Name</span>
                </li>
                <li className="flex items-center gap-2 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                  <Check className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate">Style</span>
                </li>
                <li
                  aria-current="step"
                  className="flex items-center gap-2 rounded-full border border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)] px-3 py-1.5 text-xs font-medium text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]"
                >
                  <span className="inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-current/15 text-[10px] font-semibold tabular-nums">
                    3
                  </span>
                  <span className="truncate">Connect</span>
                </li>
              </ol>

              {/* Value-driven connector rows */}
              <div
                role="list"
                aria-label="Available connectors"
                className="grid gap-2"
              >
                {VALUE_FIRST_CONNECTORS.map((connector) => {
                  const isConnected =
                    connectedCapabilityIds.has(connector.id) ||
                    (connector.id === "contacts" &&
                      initialContactsStatus === "ready");
                  const isSelected = draft.selectedConnectors.includes(
                    connector.id,
                  );
                  const isCheckingContacts =
                    connector.id === "contacts" &&
                    (initialContactsStatus === "reading" ||
                      initialContactsStatus === "matching");
                  const statusText = isConnected
                    ? "Connected"
                    : isCheckingContacts
                      ? "Checking..."
                      : connector.href
                        ? isSelected
                          ? "Continue"
                          : "Connect"
                        : isSelected
                          ? "Selected"
                          : "Add";

                  const subtitleText =
                    connector.id === "contacts" &&
                    initialContactsStatus === "ready"
                      ? `${initialContactsConnectedCount} people matched and ready after setup.`
                      : connector.valueLine;

                  return (
                    <button
                      key={connector.id}
                      type="button"
                      role="listitem"
                      disabled={isCheckingContacts}
                      data-testid={`onboarding-connector-${connector.id}`}
                      data-connector-state={
                        isConnected
                          ? "connected"
                          : isSelected
                            ? "selected"
                            : "idle"
                      }
                      onClick={() => handleConnectorPress(connector)}
                      className={cn(
                        "relative isolate flex min-h-[58px] w-full items-center gap-3 overflow-hidden rounded-[12px] border px-3.5 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60 active:opacity-85 disabled:pointer-events-none disabled:opacity-60",
                        isConnected || isSelected
                          ? "border-[color:var(--app-accent-border)]/70 bg-[color:var(--app-accent-tint)]/35 hover:bg-[color:var(--app-accent-tint)]/55"
                          : "border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-compact)] hover:bg-foreground/[0.04]",
                      )}
                    >
                      <ConnectorBrandMark brand={connector.brand} size="md" />
                      <span className="min-w-0 flex-1">
                        <span className="block text-[14px] font-semibold leading-5 text-foreground">
                          {connector.title}
                        </span>
                        <span className="mt-0.5 block text-[12px] leading-4 text-muted-foreground">
                          {subtitleText}
                        </span>
                      </span>
                      <span
                        className={cn(
                          "inline-flex shrink-0 items-center gap-1 text-[12.5px] font-semibold",
                          isConnected || isSelected
                            ? "text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]"
                            : "text-muted-foreground",
                        )}
                      >
                        {isConnected || (!connector.href && isSelected) ? (
                          <Check className="size-3.5" aria-hidden="true" />
                        ) : null}
                        <span>{statusText}</span>
                        {connector.href && !isConnected ? (
                          <ChevronRight className="size-3.5 opacity-75" aria-hidden="true" />
                        ) : null}
                      </span>
                      <MaterialRipple variant="none" effect="fade" disableHover />
                    </button>
                  );
                })}
              </div>

              {/* Phone verification guardrail when required */}
              {phoneState === "required" ? (
                <div
                  data-testid="one-setup-phone-guardrail"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-[color:var(--app-accent-border)] bg-[color:var(--app-accent-tint)]/45 px-3.5 py-3"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <Smartphone
                      className="mt-0.5 size-4 shrink-0 text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent)]"
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <p className="text-[13.5px] font-semibold leading-5 text-foreground">
                        Verify your phone
                      </p>
                      <p className="text-[12px] leading-4 text-muted-foreground">
                        Needed once to secure your private account.
                      </p>
                    </div>
                  </div>
                  <Link
                    href={phoneVerifyHref}
                    className="inline-flex min-h-9 items-center justify-center rounded-full bg-[color:var(--app-accent)] px-3.5 text-[12.5px] font-semibold text-[color:var(--app-accent-fg)] transition-opacity hover:opacity-90"
                  >
                    Verify phone
                  </Link>
                </div>
              ) : null}

              {/* Explicit custom AI key guardrail if user opted into BYOK */}
              {byokKeyRequired ? (
                <div
                  data-testid="one-setup-byok-guardrail"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-border bg-[color:var(--app-card-surface-compact)] px-3.5 py-3"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <KeyRound
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <p className="text-[13.5px] font-semibold leading-5 text-foreground">
                        Finish your custom AI key
                      </p>
                      <p className="text-[12px] leading-4 text-muted-foreground">
                        Re-enter your key or switch back to the default option.
                      </p>
                    </div>
                  </div>
                  <Link
                    href={advancedHostingHref}
                    className="inline-flex min-h-9 items-center justify-center rounded-full border border-border bg-background px-3.5 text-[12.5px] font-semibold text-foreground transition-colors hover:bg-muted"
                  >
                    Open settings
                  </Link>
                </div>
              ) : null}

              {provisioningError ? (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-[12px] border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-xs text-destructive"
                >
                  <span>{provisioningError}</span>
                  <Button
                    type="button"
                    variant="none"
                    effect="fade"
                    size="sm"
                    onClick={onRetryProvisioning}
                  >
                    Try again
                  </Button>
                </div>
              ) : null}

              {/* Single Commitment Footer (50/50 paired actions) */}
              <div
                data-slot="a2ui-action-row"
                data-symmetric-pair="true"
                className="grid w-full grid-cols-2 items-center gap-2 pt-1"
              >
                <Button
                  type="button"
                  variant="none"
                  effect="fade"
                  size="default"
                  fullWidth
                  disabled={finishing}
                  onClick={() => onUpdateDraft({ step: "style" })}
                  className="min-h-11 rounded-full border border-[color:var(--app-card-border-standard)] bg-transparent text-[13.5px] font-semibold text-foreground"
                >
                  Back
                </Button>
                <Button
                  type="button"
                  variant="blue"
                  effect="fill"
                  size="default"
                  fullWidth
                  disabled={!canFinish}
                  loading={finishing || provisioningBusy}
                  onClick={onFinish}
                  data-testid="one-setup-master-ack"
                  data-voice-control-id="one-setup-continue"
                  data-voice-action-id="setup.hub_continue"
                  data-voice-label="Finish setup"
                  data-voice-purpose="Finish setup and open chat."
                  className="min-h-11 rounded-full text-[13.5px] font-semibold"
                >
                  Finish setup
                </Button>
              </div>
            </SurfaceCardContent>
          </SurfaceCard>

          <div className="mt-2 space-y-4">
            <PwmResearchDisclosure compact />
            <SettingsGroup>
              <MarketingPreferencePanel model={emailPreference} />
            </SettingsGroup>
          </div>
        </div>
      ) : null}

      {/* Quiet secondary links (transparent 44px hit area per Rule 14) */}
      <div className="flex flex-wrap items-center justify-center gap-1 pt-1 text-center text-[13px] text-muted-foreground">
        <Link
          href={advancedHostingHref}
          data-testid="one-setup-advanced-hosting-link"
          data-voice-control-id="one_setup_tile_cloud"
          className="inline-flex min-h-11 items-center rounded-lg px-2.5 font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60"
        >
          Advanced hosting
        </Link>
        {draft.step === "connectors" ? (
          <>
            <span aria-hidden="true" className="select-none opacity-50">
              ·
            </span>
            <button
              type="button"
              data-testid="one-setup-import-memory-link"
              onClick={onOpenMemoryImport}
              className="inline-flex min-h-11 items-center rounded-lg px-2.5 font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60"
            >
              Import memory
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}
