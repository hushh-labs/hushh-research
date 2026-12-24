"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import {
  A2uiSurfaceView,
  type A2uiSurfaceActionHandler,
} from "@/components/a2ui/a2ui-surface-view";
import {
  CHAT_WELCOME_COPY_CLASSNAME,
  OneChatBubble,
} from "@/components/agent/chat-message-styles";
import { SettingsGroup } from "@/components/app-ui/settings-ui";
import { MarketingPreferencePanel } from "@/components/account/marketing-preference-panel";
import type { useMarketingPreference } from "@/components/account/use-marketing-preference";
import { setupResearchDisclosure } from "@/components/onboarding/setup/pwm-research-disclosure";
import {
  DEFAULT_ONE_NAME,
  ONE_NAME_MAX_LENGTH,
} from "@/lib/agent/one-name-preference";
import {
  CONNECT_INTENT_PREFIX,
  buildOnboardingConnectorsSurface,
  buildOnboardingNameSurface,
  buildOnboardingStyleSurface,
  type OnboardingBlocker,
  type OnboardingConnectorRow,
} from "@/lib/onboarding/value-first-a2ui-surfaces";
import {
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

interface ConnectorSpec {
  id: ValueFirstConnectorId;
  title: string;
  value: string;
  /** Contacts is matched on this device, so it has no setup page. */
  href?: string;
}

const VALUE_FIRST_CONNECTORS: readonly ConnectorSpec[] = [
  {
    id: "gmail",
    title: "Mail",
    value: "Catch up fast and see which emails need a reply.",
    href: buildOneSetupCapabilityRoute("gmail"),
  },
  {
    id: "calendar",
    title: "Calendar",
    value: "See your week and find open time.",
    href: buildOneSetupCapabilityRoute("calendar"),
  },
  {
    id: "finance",
    title: "Finance",
    value: "Follow your accounts, holdings, and spending.",
    href: buildOneSetupCapabilityRoute("finance"),
  },
  {
    id: "contacts",
    title: "Contacts",
    value: "Find people you know who are already here.",
  },
] as const;

const FINISH_CONTROLS = {
  "onboarding.finish": {
    testId: "one-setup-master-ack",
    voiceControlId: "one-setup-continue",
    voiceActionId: "setup.hub_continue",
  },
} as const;

const QUIET_LINK_CLASSNAME =
  "inline-flex min-h-11 items-center rounded-lg px-2.5 font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60";

function firstNameFromDisplay(displayName: string | null | undefined): string {
  const cleaned = (displayName ?? "").trim();
  if (!cleaned) return "";
  const first = cleaned.split(/\s+/)[0] ?? "";
  return first.slice(0, 24);
}

function joinTitles(titles: readonly string[]): string {
  if (titles.length < 2) return titles[0] ?? "";
  return `${titles.slice(0, -1).join(", ")} and ${titles[titles.length - 1]}`;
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
  onFinish: () => Promise<unknown>;
  onOpenMemoryImport: () => void;
  onNavigateConnector: (href: string, id: ValueFirstConnectorId) => void;
  initialContactsAvailable: boolean;
  initialContactsStatus: string;
  initialContactsConnectedCount: number;
  onStartInitialContacts: () => void;
  emailPreference: ReturnType<typeof useMarketingPreference>;
}

export function ValueFirstA2uiOnboarding(props: ValueFirstA2uiOnboardingProps) {
  const { draft } = props;
  const rootRef = useRef<HTMLDivElement>(null);

  // Frame each new conversational step cleanly from the top of the scroll root.
  useEffect(() => {
    const scrollRoot = rootRef.current?.closest<HTMLElement>(
      '[data-app-scroll-root="true"]',
    );
    if (scrollRoot && typeof scrollRoot.scrollTo === "function") {
      scrollRoot.scrollTo({ top: 0 });
    }
  }, [draft.step]);

  return (
    <div
      ref={rootRef}
      data-testid="value-first-a2ui-onboarding"
      data-onboarding-step={draft.step}
      className="mx-auto flex w-full max-w-[36rem] flex-col gap-4 pb-6"
    >
      {draft.step === "name" ? (
        <NameStep {...props} />
      ) : draft.step === "connectors" ? (
        <ConnectorsStep {...props} />
      ) : (
        <StyleStep {...props} />
      )}
    </div>
  );
}

function NameStep({
  ownerDisplayName,
  draft,
  onUpdateDraft,
}: ValueFirstA2uiOnboardingProps) {
  const [nameError, setNameError] = useState<string | null>(null);
  const firstName = firstNameFromDisplay(ownerDisplayName);
  const greeting = firstName ? `Hi ${firstName}, I'm One.` : "Hi, I'm One.";

  const surface = useMemo(
    () =>
      buildOnboardingNameSurface({
        initialPreset: draft.namePreset,
        initialCustomName: draft.namePreset === "custom" ? draft.agentName : "",
      }),
    [draft.agentName, draft.namePreset],
  );

  const handleAction: A2uiSurfaceActionHandler = (_sid, intent, payload) => {
    if (intent === "onboarding.name_keep_default") {
      onUpdateDraft({
        agentName: DEFAULT_ONE_NAME,
        namePreset: "One",
        nameAnswered: false,
        step: "connectors",
      });
      return;
    }
    if (intent !== "onboarding.name_continue") return;
    const { namePreset, customName } = payload.fieldValues;
    const resolved = resolveOnboardingAgentName(
      typeof namePreset === "string" ? namePreset : draft.namePreset,
      typeof customName === "string" ? customName : "",
    );
    if (!resolved.valid) {
      setNameError(
        `Enter up to ${ONE_NAME_MAX_LENGTH} letters, numbers, or spaces, or choose a quick pick.`,
      );
      return;
    }
    onUpdateDraft({
      agentName: resolved.name,
      namePreset: resolved.preset,
      nameAnswered: resolved.name !== DEFAULT_ONE_NAME,
      step: "connectors",
    });
  };

  return (
    <div className="motion-step-enter flex flex-col gap-3.5">
      <OneChatBubble tone="assistant" className={CHAT_WELCOME_COPY_CLASSNAME}>
        {greeting} I can catch you up on mail, find time in your calendar, and
        keep an eye on your money. First, what would you like to call me?
      </OneChatBubble>
      <A2uiSurfaceView
        surfaceId="onboarding-step-name"
        surface={surface}
        hostOnly
        onSurfaceAction={handleAction}
      />
      {nameError ? (
        <p role="alert" className="px-1 text-xs font-medium text-destructive">
          {nameError}
        </p>
      ) : null}
    </div>
  );
}

function ConnectorsStep({
  draft,
  onUpdateDraft,
  connectedCapabilityIds,
  onNavigateConnector,
  initialContactsAvailable,
  initialContactsStatus,
  initialContactsConnectedCount,
  onStartInitialContacts,
}: ValueFirstA2uiOnboardingProps) {
  const surface = useMemo(() => {
    const contactsReady = initialContactsStatus === "ready";
    const contactsChecking =
      initialContactsStatus === "reading" || initialContactsStatus === "matching";
    const rows = VALUE_FIRST_CONNECTORS.flatMap(
      (connector): OnboardingConnectorRow[] => {
        const isContacts = connector.id === "contacts";
        const connected =
          connectedCapabilityIds.has(connector.id) ||
          (isContacts && contactsReady);
        // Never offer a Connect button that has nothing behind it.
        if (isContacts && !connected && !initialContactsAvailable) return [];
        return [
          {
            id: connector.id,
            title: connector.title,
            value:
              isContacts && contactsReady
                ? `${initialContactsConnectedCount} people matched and ready after setup.`
                : connector.value,
            state: connected
              ? "connected"
              : isContacts && contactsChecking
                ? "checking"
                : "available",
          },
        ];
      },
    );
    return buildOnboardingConnectorsSurface({ connectors: rows });
  }, [
    connectedCapabilityIds,
    initialContactsAvailable,
    initialContactsConnectedCount,
    initialContactsStatus,
  ]);

  const handleAction: A2uiSurfaceActionHandler = (_sid, intent) => {
    if (intent === "onboarding.connectors_back") {
      onUpdateDraft({ step: "name" });
      return;
    }
    if (intent === "onboarding.connectors_continue") {
      onUpdateDraft({ step: "style" });
      return;
    }
    const connector = VALUE_FIRST_CONNECTORS.find(
      (item) => intent === `${CONNECT_INTENT_PREFIX}${item.id}`,
    );
    if (!connector) return;
    onUpdateDraft({
      selectedConnectors: [...draft.selectedConnectors, connector.id],
    });
    if (connector.href) onNavigateConnector(connector.href, connector.id);
    else onStartInitialContacts();
  };

  return (
    <div className="motion-step-enter flex flex-col gap-3.5">
      <div className="flex justify-end">
        <OneChatBubble tone="user" className="max-w-[82%]">
          {draft.agentName}
        </OneChatBubble>
      </div>
      <OneChatBubble tone="assistant" className={CHAT_WELCOME_COPY_CLASSNAME}>
        {draft.agentName === DEFAULT_ONE_NAME
          ? "One it is."
          : `You can call me ${draft.agentName}.`}{" "}
        Connect an app and I can start helping right away. All of it is
        optional.
      </OneChatBubble>
      <A2uiSurfaceView
        surfaceId="onboarding-step-connectors"
        surface={surface}
        hostOnly
        onSurfaceAction={handleAction}
      />
    </div>
  );
}

function StyleStep({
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
  emailPreference,
}: ValueFirstA2uiOnboardingProps) {
  const router = useRouter();
  const hostingHref = buildOneSetupCloudRoute(returnTo);
  // The surface owns its fields while it is open; the draft only seeds them.
  const [initial] = useState(() => ({
    preset: draft.stylePreset,
    note: draft.customStyleNote,
  }));

  const surface = useMemo(() => {
    const blockers: OnboardingBlocker[] = [];
    if (phoneState === "required") {
      blockers.push({
        id: "phone",
        title: "Verify your phone",
        description: "Needed once to keep your account yours.",
        actionLabel: "Verify phone",
        intent: "onboarding.verify_phone",
      });
    }
    if (byokKeyRequired) {
      blockers.push({
        id: "ai_key",
        title: "Finish your AI key",
        description: "Enter your key again, or switch back to the default.",
        actionLabel: "Open settings",
        intent: "onboarding.open_hosting",
      });
    }
    if (provisioningError) {
      blockers.push({
        id: "workspace",
        title: "Your private space is not ready yet",
        description: "Something went wrong on our side. Your choices are kept.",
        actionLabel: "Try again",
        intent: "onboarding.retry_workspace",
      });
    }
    return buildOnboardingStyleSurface({
      agentName: draft.agentName,
      initialPreset: initial.preset,
      initialCustomNote: initial.note,
      blockers,
      disclosure: setupResearchDisclosure(),
      finish: { ready: canFinish, preparing: provisioningBusy && !finishing },
    });
  }, [
    byokKeyRequired,
    canFinish,
    draft.agentName,
    finishing,
    initial,
    phoneState,
    provisioningBusy,
    provisioningError,
  ]);

  const handleAction: A2uiSurfaceActionHandler = (_sid, intent) => {
    switch (intent) {
      case "onboarding.style_back":
        onUpdateDraft({ step: "connectors" });
        return;
      case "onboarding.verify_phone":
        router.push(buildPhoneMandateRoute(ROUTES.ONE_SETUP));
        return;
      case "onboarding.open_hosting":
        router.push(hostingHref);
        return;
      case "onboarding.retry_workspace":
        onRetryProvisioning();
        return;
      case "onboarding.finish":
        onUpdateDraft({ styleAnswered: true });
        return onFinish().then(() => undefined);
      default:
        return;
    }
  };

  const connectedTitles = VALUE_FIRST_CONNECTORS.filter((connector) =>
    connectedCapabilityIds.has(connector.id),
  ).map((connector) => connector.title);

  return (
    <>
      <div className="motion-step-enter flex flex-col gap-3.5">
        <OneChatBubble tone="assistant" className={CHAT_WELCOME_COPY_CLASSNAME}>
          {connectedTitles.length > 0
            ? `${joinTitles(connectedTitles)} ${connectedTitles.length > 1 ? "are" : "is"} ready. `
            : ""}
          Last one: how should I write to you?
        </OneChatBubble>
        <A2uiSurfaceView
          surfaceId="onboarding-step-style"
          surface={surface}
          hostOnly
          hostControls={FINISH_CONTROLS}
          onFieldValuesChange={({ stylePreset, customStyleNote }) =>
            onUpdateDraft({
              styleAnswered: true,
              ...(typeof stylePreset === "string"
                ? { stylePreset: stylePreset as ValueFirstStylePreset }
                : {}),
              ...(typeof customStyleNote === "string"
                ? { customStyleNote }
                : {}),
            })
          }
          onSurfaceAction={handleAction}
        />
      </div>

      <SettingsGroup>
        <MarketingPreferencePanel model={emailPreference} />
      </SettingsGroup>

      <div className="flex flex-wrap items-center justify-center gap-1 pt-1 text-center text-[13px] text-muted-foreground">
        <button
          type="button"
          data-testid="one-setup-import-memory-link"
          onClick={onOpenMemoryImport}
          className={QUIET_LINK_CLASSNAME}
        >
          Import memory
        </button>
        <span aria-hidden="true" className="select-none opacity-50">
          ·
        </span>
        <Link
          href={hostingHref}
          data-testid="one-setup-hosting-settings-link"
          data-voice-control-id="one_setup_tile_cloud"
          className={QUIET_LINK_CLASSNAME}
        >
          Hosting settings
        </Link>
      </div>
    </>
  );
}
