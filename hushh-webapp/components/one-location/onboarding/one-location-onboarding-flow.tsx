"use client";

import { openPersonProfilePreview } from "@/lib/connections/person-profile-preview";
import { useSessionChromeSuppression } from "@/lib/auth/use-session-chrome-suppression";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronRight,
  ContactsBookIcon,
  Copy,
  KeyRound,
  Loader2,
  Share2,
  X,
} from "@/components/icons";
import { SaveLocationModal, type SaveLocationModalProps } from "./save-location-modal";
import { OnboardingOptionSheet } from "./onboarding-option-sheet";
import { SHELL_ICON_BUTTON_CLASSNAME } from "@/components/app-ui/shell-action-surface-base";
import { NativeTestBeacon } from "@/components/app-ui/native-test-beacon";
import { Button } from "@/components/ui/button";
import { Button as MorphyButton } from "@hushh/morphy/ui/button";
import {
  LOCATION_CONNECT_ACTION_PILL_CLASSNAME,
  LOCATION_CONNECT_ACTION_TARGET_CLASSNAME,
} from "@/components/one-location/redesign/location-action-styles";
import { ContactSourceBadge } from "@/components/connections/contact-source-badge";
import { OnboardingLiveMap } from "@/components/one-location/onboarding/onboarding-live-map";
import {
  LOCATION_ONBOARDING_CIRCLE_TITLE,
  type OneLocationOnboardingScreen,
} from "@/components/one-location/onboarding/one-location-onboarding-steps";
import {
  READY_CODE_CLASSNAME,
  READY_MAP_CLASSNAME,
  READY_PANEL_CLASSNAME,
  READY_SURFACE_CLASSNAME,
} from "@/components/one-location/onboarding/ready-panel-layout";
import { COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME } from "@/components/one-location/onboarding/save-location-sheet-layout";
import { resolveOnboardingFinaleMapPoint } from "@/lib/one-location/onboarding-map-point";
import { normalizeCircleCode } from "@/lib/one-location/pending-circle-join";
import { isLocationPermissionDeniedError } from "@/lib/one-location/location-readiness";
import { useCurrentLocation } from "@/lib/one-location/use-current-location";
import locationOnboardingContract from "@/lib/onboarding/one-location-onboarding.contract.json";
import { trackEvent } from "@/lib/observability/client";
import { trackLocationFunnelStepCompleted } from "@/lib/observability/growth";
import { resolveRouteId } from "@/lib/observability/route-map";
import { cn } from "@/lib/utils";
import { useBackLayer } from "@/lib/navigation/back-layers";

type OnboardingScreen = OneLocationOnboardingScreen;

const LOCATION_SCREEN_TEST_IDS = Object.fromEntries(
  locationOnboardingContract.screens.map(({ key, testId }) => [key, testId]),
) as Record<OnboardingScreen, string>;

// Legacy entry names restart at the Your place screen.
export type OneLocationOnboardingStart = "features" | "welcome" | "permissions";

export type ConnectionRequestResult = {
  sentUserIds: string[];
  failedUserIds: string[];
};

/**
 * The user's own Circle invite handle, surfaced on the onboarding "Invite"
 * screen so a brand-new person can copy/share a joinable code before they even
 * build a contact list. The parent (page.tsx) owns provisioning: it finds or
 * creates the person's first Circle and returns its active member-visible code.
 */
export type OnboardingCircleInvite = {
  circleId: string;
  circleName: string;
  code: string;
};

/**
 * Someone from the person's own address book who already has One.
 *
 * Deliberately not the same thing as the directory list this flow used to show:
 * that was every Hushh user, so it asked a new person to share location
 * with strangers. These are people whose number is already in their phone.
 */
export type OnboardingContactMatch = {
  userId: string;
  displayName: string;
  connectionStatus:
    "auto_connected" | "already_connected" | "request_required" | "suppressed";
};

/**
 * What a circle code points at, shown before anyone joins it.
 *
 * Seeing the circle's name, its owner and how many people are already in it is
 * the difference between accepting an invitation and accepting a string. It is
 * also the moment where someone decides whether to share location with
 * these people, which is not a decision to make blind.
 */
export type OnboardingCirclePreview = {
  name: string;
  ownerDisplayName: string;
  memberCount: number;
  alreadyMember: boolean;
};

export type OnboardingContactSyncResult =
  | {
      status: "matched";
      matches: OnboardingContactMatch[];
      partial?: boolean;
      summary?: string;
    }
  | { status: "none"; partial: boolean; summary?: string }
  | { status: "cancelled" }
  | { status: "failed"; message: string; canOpenSettings: boolean };

type OnboardingContactState =
  | { kind: "idle" }
  | { kind: "busy" }
  | { kind: "none"; partial: boolean; summary?: string }
  | { kind: "matched"; partial: boolean; summary?: string }
  | { kind: "failed"; message: string; canOpenSettings: boolean };

type OneLocationOnboardingFlowProps = {
  startAt: OneLocationOnboardingStart;
  /** Account-scoped checkpoint for the introduction. */
  activeScreen?: OnboardingScreen;
  onScreenChange?: (screen: OnboardingScreen) => void;
  currentUserName: string;
  nativeTest: React.ComponentProps<typeof NativeTestBeacon>;
  onBack: () => void | Promise<void>;
  onComplete: () => void | Promise<void>;
  onSkip?: () => void | Promise<void>;
  /**
   * Label for the final CTA. Setup ends back in the wizard, the workspace ends
   * on the Location hub, and saying so beats a generic "Done" that leaves the
   * person guessing where the button goes.
   */
  completeLabel?: string;
  completeControlId?: string;
  /**
   * Whether this device can read an address book at all.
   *
   * False on a desktop browser, where there is nothing to read. The step is
   * then skipped rather than rendered as an apology: a screen whose entire
   * content is "this does not work here" is a step that should not exist.
   *
   * This is a platform capability, not a missing prop -- the distinction
   * matters, because a screen that disappears because a caller forgot to pass
   * a handler is the bug this flow just removed.
   */
  /** Where to centre the finale map. Null renders the stylised fallback. */
  mapPoint?: { lat: number; lng: number } | null;
  /** Acquire only on an explicit request, including retry after an interrupted request. */
  onPrepareLocation?: (reason: "retry") => Promise<boolean>;
  /** A completed save retained by the account-scoped page through auth gates. */
  savedPlace?: boolean;
  /** Existing saved-place transaction and account-scoped draft state. */
  place?: Omit<SaveLocationModalProps, "open" | "onBack" | "onSkip" | "unifiedOnboarding" | "compactOnboarding" | "onRequestLocation" | "requestingLocation" | "onboardingPlaceSaved" | "onContinue">;
  contactsStepAvailable?: boolean;
  /** Account-backed web fallback versus the device address book. */
  contactsSource?: "device" | "google";
  /**
   * Read the address book and return whichever contacts already have One.
   * Called only after the person taps on the contacts screen, never on mount.
   */
  onSyncOnboardingContacts?: (options?: {
    chooseGoogleAccount?: boolean;
  }) => Promise<OnboardingContactSyncResult>;
  /** Latest settled result, including retries started from the named sheet. */
  contactSyncResult?: OnboardingContactSyncResult | null;
  /** Offer the Google account chooser after an empty Google read. */
  showGoogleAccountSwitcher?: boolean;
  /** Send a connection request to one matched contact. */
  onAddOnboardingContact?: (userId: string) => Promise<void>;
  /** Open the OS settings page so a declined permission can be changed. */
  onOpenContactSettings?: (resume: () => void) => void;
  /** Look up a circle code so it can be previewed before joining. */
  onPreviewCircleCode?: (code: string) => Promise<OnboardingCirclePreview>;
  /**
   * Accept a previewed circle. Joining needs a vault, which does not exist
   * during setup, so the parent parks the code and redeems it once one does.
   */
  onAcceptCircleCode?: (code: string) => Promise<void>;
  /**
   * Find-or-create the person's first Circle and return its active,
   * member-visible invite code only when the owner asks for one.
   */
  onPrepareOnboardingCircleInvite?: () => Promise<OnboardingCircleInvite>;
  /** Copy the invite code to the clipboard (parent owns the toast). */
  onCopyOnboardingCircleCode?: (code: string) => Promise<void> | void;
  /** Open the native/web share sheet with the invite code. */
  onShareOnboardingCircleCode?: (
    invite: OnboardingCircleInvite,
  ) => Promise<void> | void;
};

function PrimaryButton({
  children,
  onClick,
  disabled = false,
  busy = false,
  inverse = false,
  className,
  voiceControlId,
}: {
  children: ReactNode;
  voiceControlId?: string;
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  inverse?: boolean;
  className?: string;
}) {
  return (
    <Button data-location-type-role="primary-action"
      type="button"
      size="prominent"
      onClick={onClick}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      data-voice-control-id={voiceControlId}
      className={cn(
        "mx-auto flex w-full max-w-[244px] disabled:cursor-not-allowed disabled:opacity-50",
        inverse
          ? "bg-white text-[color:var(--app-accent-deep)] hover:bg-white/90 hover:text-[color:var(--app-accent-deep)] dark:bg-white dark:hover:bg-white/90 dark:text-[#07111f] dark:hover:text-[#07111f]"
          : "bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] hover:bg-[color:var(--app-accent-hover)]",
        className,
      )}
    >
      {busy ? (
        <Loader2 className="mr-2 h-5 w-5 animate-spin" aria-hidden="true" />
      ) : null}
      {children}
    </Button>
  );
}

function OnboardingSkipButton({
  onClick,
  disabled = false,
  inverse = false,
  floating = false,
  plain = false,
}: {
  onClick: () => void;
  disabled?: boolean;
  inverse?: boolean;
  floating?: boolean;
  plain?: boolean;
}) {
  return (
    <button data-location-type-role="utility-action"
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "ui-text-button-label min-h-11 justify-self-end rounded-full disabled:opacity-50",
        plain
          ? "px-2 text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]"
          : floating
            ? "h-11 bg-[#eef1f5] px-5 text-[color:var(--app-accent-deep)] shadow-[0_4px_14px_rgba(26,42,65,0.14)] ring-1 ring-black/[0.06] dark:bg-[color:var(--app-secondary-surface)] dark:text-[color:var(--app-accent-bright)] dark:shadow-none dark:ring-[color:var(--app-separator)]"
            : inverse
              ? "text-white"
              : "min-h-11 px-2 text-[color:var(--app-accent-deep)] dark:text-[color:var(--app-accent-bright)]",
      )}
    >
      Skip
    </button>
  );
}

function formatCircleCode(code: string): string {
  const compact = String(code || "")
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "");
  if (!compact) return "";
  return compact.replace(/(.{4})(?=.)/g, "$1-");
}

/**
 * Find the people you already know who are already on One.
 *
 * Primed, not sprung: the OS contacts prompt fires only after the person taps
 * the button on this screen, which is what lifts opt-in and is how Snapchat
 * ties the prompt to "find friends" rather than to app launch. Every state has
 * a way forward, so nobody is stuck behind a permission they declined.
 */
function ContactsScreen({
  state,
  source,
  matches,
  addedUserIds,
  addingUserIds,
  onSync,
  onAdd,
  onOpenSettings,
  onBack,
  onSkip,
  onContinue,
  leaving,
  embedded = false,
  showGoogleAccountSwitcher = false,
  onSyncDifferentGoogleAccount,
}: {
  state: OnboardingContactState;
  source: "device" | "google";
  matches: OnboardingContactMatch[];
  addedUserIds: string[];
  addingUserIds: string[];
  onSync: () => void;
  onAdd: (userId: string) => void;
  onOpenSettings: () => void;
  onBack: () => void;
  onSkip: () => void;
  onContinue: () => void;
  leaving: boolean;
  embedded?: boolean;
  /**
   * Offer the Google account chooser after an empty Google read. Silent
   * retries re-read the same (possibly empty) account, so without this the
   * person loops on "No eligible contacts matched" with no way out.
   */
  showGoogleAccountSwitcher?: boolean;
  onSyncDifferentGoogleAccount?: () => void;
}) {
  const MATCH_PAGE_SIZE = 100;
  const [visibleMatchCount, setVisibleMatchCount] = useState(MATCH_PAGE_SIZE);
  useEffect(() => setVisibleMatchCount(MATCH_PAGE_SIZE), [matches]);
  const visibleMatches = matches.slice(0, visibleMatchCount);
  const primed = state.kind === "idle" || state.kind === "busy";
  const contactOperationBusy = state.kind === "busy";
  const navigationDisabled = leaving || contactOperationBusy;

  return (
    <div
      className={cn(
        embedded
          ? "rounded-[18px] bg-[color:var(--app-card-surface-compact)] px-3.5 pb-3.5"
          : "flex min-h-0 flex-1 flex-col bg-[color:var(--app-grouped-background)]",
      )}
      data-testid="one-location-onboarding-contacts-surface"
      aria-busy={contactOperationBusy}
    >
      {/* pt clears the status bar and notch. A bare pt-2 put Back and Skip
          under the clock and battery on every notched iPhone -- reachable
          only by guessing where they were. */}
      {!embedded ? (
        <header className="flex min-h-16 shrink-0 items-center justify-between px-5 pb-2 pt-[max(var(--app-safe-area-top-effective,0px),8px)]">
          <button
            type="button"
            onClick={onBack}
            disabled={navigationDisabled}
            className="press-scale flex h-11 w-11 items-center justify-center rounded-full bg-black/[0.05] text-[#1f2b3d] disabled:opacity-50 dark:bg-[color:var(--app-secondary-surface)] dark:text-[color:var(--app-label)]"
            aria-label="Go back"
          >
            <ArrowLeft className="h-6 w-6" />
          </button>
          <OnboardingSkipButton
            onClick={onSkip}
            disabled={navigationDisabled}
          />
        </header>
      ) : null}

      <div
        className={cn(!embedded && "min-h-0 flex-1 overflow-y-auto px-6 pb-4")}
      >
        <div className="mx-auto flex w-full max-w-[520px] flex-col">
          {!embedded ? (
            <>
              <span className="mt-2 flex h-14 w-14 items-center justify-center rounded-2xl bg-[color:var(--app-accent-soft)] text-[color:var(--app-accent)]">
                <ContactsBookIcon className="h-7 w-7" aria-hidden />
              </span>
              <h1 data-location-type-role="flow-title" className="ui-text-agent-title mt-4 text-[#151b26] dark:!text-[color:var(--app-label)]">
                Find your people
              </h1>
            </>
          ) : null}
          <p data-location-type-role="row-description" className="ui-text-page-subtitle mt-2 text-[#73777f] dark:text-[color:var(--app-secondary-label)]">
            {primed
              ? "Find people from your contacts already on One. Exact matches connect automatically."
              : state.kind === "matched"
                ? "Your matched ONE contacts and connection results are ready."
                : "You can always find people later from the People tab."}
          </p>

          {primed ? (
            <>
              <div
                className={cn(
                  "rounded-[20px] border border-[#e4e6e9] bg-white p-5 dark:border-[color:var(--app-separator)] dark:bg-[color:var(--app-primary-surface)]",
                  embedded ? "mt-4" : "mt-7",
                )}
              >
                {state.kind === "busy" ? (
                  <div data-location-type-role="row-description" className="flex min-h-32 items-center justify-center gap-2 text-sm text-[#777d86] dark:text-[color:var(--app-secondary-label)]">
                    <Loader2 className="h-5 w-5 animate-spin" /> Checking your
                    contacts
                  </div>
                ) : (
                  <div className="flex min-h-28 flex-col items-center justify-center gap-4 text-center">
                    <p data-location-type-role="row-description" className="max-w-[320px] text-[15px] leading-5 text-[#5c626c] dark:text-[color:var(--app-secondary-label)]">
                      Connect contacts to see who is already here.
                    </p>
                    <button data-location-type-role="primary-action"
                      type="button"
                      className="min-h-11 px-2 text-[15px] font-semibold text-[color:var(--app-accent-deep)] disabled:opacity-50 dark:text-[color:var(--app-accent-bright)]"
                      onClick={onSync}
                      disabled={leaving}
                    >
                      Check my contacts
                    </button>
                  </div>
                )}
              </div>
            </>
          ) : null}

          {state.kind === "matched" ? (
            <ul
              className="mt-6 space-y-2"
              data-testid="onboarding-contact-matches"
            >
              {visibleMatches.map((match) => {
                const added = addedUserIds.includes(match.userId);
                const adding = addingUserIds.includes(match.userId);
                const connected =
                  match.connectionStatus === "auto_connected" ||
                  match.connectionStatus === "already_connected";
                const requestRequired =
                  match.connectionStatus === "request_required";
                return (
                  <li
                    key={match.userId}
                    className="flex items-center justify-between gap-3 rounded-2xl border border-[#e4e6e9] bg-white px-4 py-3 dark:border-[color:var(--app-separator)] dark:bg-[color:var(--app-primary-surface)]"
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[15px] font-medium text-[#151b26] dark:text-[color:var(--app-label)]">
                      <button type="button" data-location-type-role="row-description" className="min-w-0 break-words text-left"
                        aria-label={`View ${match.displayName}'s profile`}
                        onClick={event => openPersonProfilePreview({ userId: match.userId }, event.currentTarget)}>
                        {match.displayName}
                      </button>
                      {connected ? <ContactSourceBadge /> : null}
                    </span>
                    {requestRequired ? (
                      <MorphyButton
                        type="button"
                        variant="plain"
                        size="compact"
                        onClick={() => onAdd(match.userId)}
                        disabled={added || adding || leaving}
                        aria-busy={adding || undefined}
                        className={cn(LOCATION_CONNECT_ACTION_TARGET_CLASSNAME, "shrink-0")}
                      >
                        <span data-location-type-role="compact-action" className={cn(
                          LOCATION_CONNECT_ACTION_PILL_CLASSNAME,
                          added && "!border-[color:var(--app-card-border-standard)] !text-[color:var(--app-secondary-label)]",
                        )}>
                          {adding ? (
                            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                          ) : added ? (
                            <Check className="h-4 w-4" strokeWidth={2.5} aria-hidden="true" />
                          ) : null}
                          {added ? "Requested" : adding ? "Sending" : "Request"}
                        </span>
                      </MorphyButton>
                    ) : (
                      <span data-location-type-role="helper" className="inline-flex shrink-0 items-center gap-1.5 text-[13px] font-semibold text-[#5c626c] dark:text-[#aeb8c7]">
                        {connected ? (
                          <Check className="h-4 w-4 text-emerald-600" />
                        ) : null}
                        {match.connectionStatus === "auto_connected"
                          ? "Connected now"
                          : match.connectionStatus === "already_connected"
                            ? "Already connected"
                            : "Kept disconnected"}
                      </span>
                    )}
                  </li>
                );
              })}
              {visibleMatches.length < matches.length ? (
                <li className="flex flex-col items-center gap-2 pt-2">
                  <span data-location-type-role="helper" className="text-xs text-[#73777f]" aria-live="polite">
                    Showing {visibleMatches.length} of {matches.length}
                  </span>
                  <button data-location-type-role="primary-action"
                    type="button"
                    onClick={() =>
                      setVisibleMatchCount((current) =>
                        Math.min(current + MATCH_PAGE_SIZE, matches.length),
                      )
                    }
                    className="press-scale min-h-11 rounded-full border border-[#e4e6e9] px-5 text-sm font-semibold dark:border-white/[0.08]"
                  >
                    Show more
                  </button>
                </li>
              ) : null}
              {state.summary || state.partial ? (
                <li data-location-type-role="row-description" className="rounded-2xl bg-amber-500/10 px-4 py-3 text-sm leading-5 text-foreground">
                  {state.summary ||
                    "Only part of your contact list was checked."}
                </li>
              ) : null}
              <li className="flex justify-center pt-2">
                <button data-location-type-role="utility-action"
                  type="button"
                  onClick={onSync}
                  disabled={leaving}
                  className="press-scale min-h-11 rounded-full border border-[#d5d9df] bg-white px-5 text-sm font-bold text-[#1f2b3d] disabled:opacity-50 dark:border-[color:var(--app-separator)] dark:bg-[color:var(--app-secondary-surface)] dark:text-[color:var(--app-label)]"
                >
                  Sync again
                </button>
              </li>
            </ul>
          ) : null}

          {state.kind === "none" ? (
            <div className="mt-7 rounded-[20px] border border-[#e4e6e9] bg-[#f8f9fb] p-6 text-center dark:border-[color:var(--app-separator)] dark:bg-[color:var(--app-primary-surface)]">
              <p data-location-type-role="row-description" className="text-[15px] leading-5 text-[#5c626c] dark:text-[color:var(--app-secondary-label)]">
                No eligible contacts matched.
              </p>
              <p data-location-type-role="row-description" className="mt-2 text-[13px] leading-5 text-[#96999e] dark:text-[color:var(--app-secondary-label)]">
                {state.partial
                  ? state.summary ||
                    "Only part of your contact list was checked. "
                  : "ONE users with an exact verified phone match connect automatically unless they are hidden, opted out, or were previously disconnected. "}
                Get a circle code to invite anyone you want here.
              </p>
              <div className="mt-4 flex flex-col items-center gap-2">
                {showGoogleAccountSwitcher && onSyncDifferentGoogleAccount ? (
                  <button data-location-type-role="primary-action"
                    type="button"
                    onClick={onSyncDifferentGoogleAccount}
                    disabled={leaving}
                    aria-label="Check a different Google account"
                    className="press-scale inline-flex min-h-11 items-center justify-center rounded-full bg-[color:var(--app-accent)] px-5 text-sm font-bold text-[color:var(--app-accent-fg)] disabled:opacity-50"
                  >
                    Use a different Google account
                  </button>
                ) : null}
                <button data-location-type-role="utility-action"
                  type="button"
                  onClick={onSync}
                  disabled={leaving}
                  className="press-scale inline-flex min-h-11 items-center justify-center rounded-full border border-[#d5d9df] bg-white px-5 text-sm font-bold text-[#1f2b3d] disabled:opacity-50 dark:border-[color:var(--app-separator)] dark:bg-[color:var(--app-secondary-surface)] dark:text-[color:var(--app-label)]"
                >
                  Sync again
                </button>
              </div>
            </div>
          ) : null}

          {state.kind === "failed" ? (
            <div className="mt-7 rounded-[20px] border border-[#e4e6e9] bg-[#f8f9fb] p-6 text-center dark:border-[color:var(--app-separator)] dark:bg-[color:var(--app-primary-surface)]">
              <p data-location-type-role="row-description" className="text-[15px] leading-5 text-[#5c626c] dark:text-[color:var(--app-secondary-label)]">
                {state.message}
              </p>
              {state.canOpenSettings ? (
                <button data-location-type-role="utility-action"
                  type="button"
                  onClick={onOpenSettings}
                  className="press-scale mt-4 inline-flex min-h-11 items-center justify-center rounded-full border border-[#d5d9df] bg-white px-5 text-sm font-bold text-[#1f2b3d] dark:border-[color:var(--app-separator)] dark:bg-[color:var(--app-secondary-surface)] dark:text-[color:var(--app-label)]"
                >
                  Open Settings
                </button>
              ) : null}
              {!state.canOpenSettings || source === "google" ? (
                <button data-location-type-role="utility-action"
                  type="button"
                  onClick={onSync}
                  disabled={leaving}
                  className="press-scale mt-4 inline-flex min-h-11 items-center justify-center rounded-full border border-[#d5d9df] bg-white px-5 text-sm font-bold text-[#1f2b3d] disabled:opacity-50 dark:border-[color:var(--app-separator)] dark:bg-[color:var(--app-secondary-surface)] dark:text-[color:var(--app-label)]"
                >
                  Try again
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {!embedded ? (
        <footer className="shrink-0 px-6 pb-[calc(env(safe-area-inset-bottom,0px)+18px)] pt-3">
          {/* Always present, whatever happened above. Declining contacts, finding
            nobody, or a plugin failure must never be a dead end. */}
          <div className="mx-auto w-full max-w-[520px]">
            <PrimaryButton
              onClick={onContinue}
              disabled={navigationDisabled}
              inverse={primed && state.kind === "idle"}
            >
              {state.kind === "idle" ? "Not now" : "Continue"}
            </PrimaryButton>
          </div>
        </footer>
      ) : null}
    </div>
  );
}

/** Circle invitations and optional people tasks share the final screen. */
function ReadyScreen({
  routeId,  currentUserName: _currentUserName,
  mapPoint,
  mapEmptyLabel,
  placeSaved = false,
  savedPlaceLabel = null,
  savedNoticeDismissed = false,
  onDismissSavedNotice,
  invite,
  loading,
  error,
  copied,
  onPrepareCode,
  onCopy,
  onShare,
  onBack,
  onContinue,
  leaving,
  completeLabel,
  completeControlId,
  completing,
  settlementRetryCount,
  joinCode,
  joinPreview,
  joinBusy,
  joinError,
  joinAccepted,
  joinEnabled,
  onJoinCodeChange,
  onPreviewJoinCode,
  onAcceptJoinCode,
  onClearJoinPreview,
  activeDisclosure,
  onToggleDisclosure,
  onCloseDisclosure,
  contactsAvailable,
  contactState,
  contactsSource,
  contactMatches,
  addedContactIds,
  addingContactIds,
  onSyncContacts,
  onAddContact,
  onOpenContactSettings,
  showGoogleAccountSwitcher = false,
  onSyncDifferentGoogleAccount,
}: {
  routeId: string;
  currentUserName: string;
  mapPoint: { lat: number; lng: number } | null;
  /** What the map band says when there is no coordinate to draw. */
  mapEmptyLabel: string;
  placeSaved?: boolean;
  savedPlaceLabel?: string | null;
  savedNoticeDismissed?: boolean;
  onDismissSavedNotice?: () => void;
  invite: OnboardingCircleInvite | null;
  loading: boolean;
  error: string | null;
  copied: boolean;
  onPrepareCode?: () => void;
  onCopy: () => void;
  onShare: () => void;
  onBack: () => void;
  onContinue: () => void;
  leaving: boolean;
  completeLabel: string;
  completeControlId?: string;
  completing: boolean;
  settlementRetryCount: number;
  joinCode: string;
  joinPreview: OnboardingCirclePreview | null;
  joinBusy: boolean;
  joinError: string | null;
  joinAccepted: boolean;
  joinEnabled: boolean;
  onJoinCodeChange: (value: string) => void;
  onPreviewJoinCode: () => void;
  onAcceptJoinCode: () => void;
  onClearJoinPreview: () => void;
  activeDisclosure: "join" | "contacts" | null;
  onToggleDisclosure: (disclosure: "join" | "contacts") => void;
  onCloseDisclosure: (disclosure: "join" | "contacts") => void;
  contactsAvailable: boolean;
  contactState: OnboardingContactState;
  contactsSource: "device" | "google";
  contactMatches: OnboardingContactMatch[];
  addedContactIds: string[];
  addingContactIds: string[];
  onSyncContacts: () => void;
  onAddContact: (userId: string) => void;
  onOpenContactSettings: () => void;
  showGoogleAccountSwitcher?: boolean;
  onSyncDifferentGoogleAccount?: () => void;
}) {
  const formattedCode = invite ? formatCircleCode(invite.code) : "";
  const showSavedBanner = placeSaved && !savedNoticeDismissed;
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, []);

  return (
    <div
      className={READY_SURFACE_CLASSNAME}
      data-testid="one-location-onboarding-ready-surface"
    >
      <header className="col-span-full -mx-4 shrink-0 border-b border-[color:var(--app-separator)]/70 px-4 pb-2.5 sm:-mx-[15px] sm:px-[15px]">
        <div className="flex min-h-11 items-center justify-between gap-2 sm:gap-3">
          <button type="button" onClick={onBack} disabled={leaving || completing || joinBusy || contactState.kind === "busy" || addingContactIds.length > 0} className={cn(SHELL_ICON_BUTTON_CLASSNAME, "!h-11 !w-11 shrink-0")} aria-label="Go back">
            <ArrowLeft className="h-5 w-5" aria-hidden />
          </button>
          <h1 ref={headingRef} tabIndex={-1} data-location-type-role="overlay-title" className="min-w-0 flex-1 break-words text-center text-[color:var(--app-label)] outline-none" data-one-ready-title>{LOCATION_ONBOARDING_CIRCLE_TITLE}</h1>
          <div aria-hidden="true" className="flex shrink-0 items-center justify-end gap-1.5 sm:w-11">
            <span className="h-1.5 w-1.5 rounded-full bg-[color:var(--app-accent)]/40" />
            <span className="h-1.5 w-5 rounded-full bg-[color:var(--app-accent)]" />
          </div>
        </div>
      </header>

      <div
        className={READY_PANEL_CLASSNAME}
        data-testid="one-location-onboarding-ready-panel"
      >
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain py-1">
          <div
            data-testid="onboarding-ready-map-card"
            className={cn(
              "shrink-0 overflow-hidden bg-[color:var(--app-primary-surface)] shadow-[0_1px_3px_rgba(15,23,42,0.05),0_0_0_1px_var(--app-separator)] dark:shadow-[0_0_0_1px_var(--app-separator)]",
              COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME,
            )}
          >
            <OnboardingLiveMap
              point={mapPoint}
              emptyLabel={mapEmptyLabel}
              showLocationBadges
              className={cn(
                READY_MAP_CLASSNAME,
                showSavedBanner
                  ? "rounded-t-[16px]"
                  : COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME,
              )}
            />
            {showSavedBanner ? (
              <div
                data-testid="onboarding-saved-place-banner"
                className="flex items-center gap-3 border-t border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] px-4 py-3"
              >
                <CheckCircle2
                  className="h-5 w-5 shrink-0 text-[color:var(--app-label)]"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <p
                    data-location-type-role="row-title"
                    className="font-semibold leading-5 text-[color:var(--app-label)]"
                  >
                    Location saved securely.
                  </p>
                  {savedPlaceLabel ? (
                    <p
                      data-location-type-role="row-description"
                      className="truncate text-[color:var(--app-secondary-label)]"
                    >
                      {savedPlaceLabel}
                    </p>
                  ) : null}
                </div>
                {onDismissSavedNotice ? (
                  <button
                    type="button"
                    onClick={onDismissSavedNotice}
                    aria-label="Dismiss saved location notice"
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-neutral-fill)] text-[color:var(--app-secondary-label)] transition-colors hover:bg-[color:var(--app-separator)] hover:text-[color:var(--app-label)]"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          <div
            className={cn(
              "shrink-0 border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] p-4 shadow-[0_1px_3px_rgba(15,23,42,0.05)] dark:shadow-none",
              COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME,
            )}
            data-testid="one-location-onboarding-invite-card"
            data-one-ready-code
          >
            {loading ? (
              <div data-location-type-role="row-description" className="flex min-h-20 items-center justify-center gap-2 text-sm text-[color:var(--app-secondary-label)]">
                <Loader2 className="h-5 w-5 animate-spin" /> Getting your code
              </div>
            ) : error ? (
              <div className="flex min-h-20 flex-col items-center justify-center gap-3 text-center">
                <p data-location-type-role="row-description" className="max-w-[280px] text-sm leading-5 text-[color:var(--app-secondary-label)]">
                  {error}
                </p>
                <Button
                  data-location-type-role="compact-action"
                  type="button"
                  size="action"
                  onClick={onPrepareCode}
                  disabled={leaving || completing}
                  className="w-full rounded-full"
                >
                  Try again
                </Button>
              </div>
            ) : invite ? (
              <>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-0.5 text-left">
                    <p data-location-type-role="row-title" className="font-semibold leading-5 text-[color:var(--app-label)]">
                      Your circle code
                    </p>
                    {/* Kept, shortened. The expiry changes what the person does with
                      the code, so it stays; "You can get a fresh one any time" is a
                      reassurance about a screen they have not reached yet. */}
                    <p data-location-type-role="row-description" className="text-one-caption text-[color:var(--app-secondary-label)]">
                      Expires in 72 hours
                    </p>
                  </div>
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]" aria-hidden="true">
                    <KeyRound className="h-4 w-4" />
                  </span>
                </div>
                <div className="mt-3 flex min-h-11 w-full items-center justify-center gap-1.5 rounded-full bg-[color:var(--app-accent-tint)] px-3 py-2 text-center">
                  <span className="shrink-0 text-[14px] font-semibold text-[color:var(--app-accent)]/80">
                    Code:
                  </span>
                  <p
                    data-location-type-exception="invitation-code"
                    className={READY_CODE_CLASSNAME}
                    data-testid="one-location-onboarding-invite-code"
                    data-ui-contract="required-copy"
                    data-ui-id="onboarding-invite-code"
                    data-ui-truncation="forbid"
                  >
                    {formattedCode}
                  </p>
                </div>
                <div className="mt-3 grid grid-cols-2 items-center gap-2.5">
                  <Button
                    data-location-type-role="utility-action"
                    type="button"
                    variant="outline"
                    size="action"
                    onClick={onCopy}
                    className="min-h-11 w-full rounded-full border-[color:var(--app-separator)] bg-[color:var(--app-secondary-surface)] text-[color:var(--app-label)]"
                  >
                    {copied ? (
                      <Check className="h-4 w-4" strokeWidth={2.5} />
                    ) : (
                      <Copy className="h-4 w-4" strokeWidth={2} />
                    )}
                    {copied ? "Copied" : "Copy"}
                  </Button>

                  <Button
                    data-location-type-role="utility-action"
                    type="button"
                    variant="outline"
                    size="action"
                    onClick={onShare}
                    className="min-h-11 w-full rounded-full border-[color:var(--app-separator)] bg-[color:var(--app-secondary-surface)] text-[color:var(--app-label)]"
                  >
                    <Share2 className="h-4 w-4" strokeWidth={2} />
                    Share
                  </Button>
                </div>
              </>
            ) : onPrepareCode ? (
              <div className="flex flex-col gap-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-0.5 text-left">
                    <p data-location-type-role="row-title" className="text-[14px] font-semibold leading-5 text-[color:var(--app-label)]">
                      Invite people to your circle
                    </p>
                    <p data-location-type-role="row-description" className="text-[12px] leading-4 text-[color:var(--app-secondary-label)]">
                      Creates a circle if you don&apos;t have one.
                    </p>
                  </div>
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]" aria-hidden="true">
                    <KeyRound className="h-4 w-4" />
                  </span>
                </div>
                <button
                  data-location-type-role="compact-action"
                  type="button"
                  onClick={onPrepareCode}
                  disabled={leaving || completing}
                  className="inline-flex min-h-11 w-full items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] px-4 font-semibold text-[color:var(--app-accent)] transition-colors hover:bg-[color:var(--app-accent-tint)]/80 active:opacity-90 disabled:opacity-50"
                >
                  Get circle code
                </button>
              </div>
            ) : null}
          </div>

          {joinEnabled || contactsAvailable ? (
            <div
              data-testid="onboarding-ready-actions-card"
              className={cn(
                "shrink-0 overflow-hidden border border-[color:var(--app-separator)] bg-[color:var(--app-primary-surface)] shadow-[0_1px_3px_rgba(15,23,42,0.05)] dark:shadow-none",
                COMPACT_ONBOARDING_INNER_RADIUS_CLASSNAME,
              )}
            >
              {joinEnabled ? (
                <div data-testid="onboarding-join-circle">
                  <button
                    type="button"
                    onClick={() => onToggleDisclosure("join")}
                    aria-expanded={activeDisclosure === "join"}
                    aria-controls="onboarding-join-circle-panel"
                    aria-haspopup="dialog"
                    className="flex min-h-[54px] w-full items-center gap-3 px-4 py-2.5 text-left text-[15px] font-semibold text-[color:var(--app-label)] transition-colors hover:bg-[color:var(--app-neutral-fill)]/60 active:bg-[color:var(--app-neutral-fill)]"
                    data-testid="onboarding-join-circle-toggle"
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]">
                      <KeyRound className="h-4 w-4" aria-hidden />
                    </span>
                    <span data-location-type-role="utility-action" className="min-w-0 flex-1 break-words">Join a circle with a code</span>
                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                  </button>
                      <OnboardingOptionSheet routeId={routeId} open={activeDisclosure === "join"} onClose={() => onCloseDisclosure("join")} title="Join a circle with a code" busy={joinBusy} centered>
                        <div
                          id="onboarding-join-circle-panel"
                          className="mt-3"
                          data-testid="onboarding-join-circle-panel"
                        >
                          {joinAccepted ? (
                            <p data-location-type-role="status"
                              className="flex items-center gap-2 rounded-[18px] border border-[color:var(--app-accent)]/25 bg-[color:var(--app-accent-soft)] px-4 py-3 text-[14px] font-medium leading-5 text-[#1f2b3d] dark:bg-[color:var(--app-accent-tint)] dark:text-[color:var(--app-label)]"
                              role="status"
                            >
                              <Check
                                className="h-4 w-4 shrink-0 text-[color:var(--app-accent)]"
                                strokeWidth={2.5}
                                aria-hidden
                              />
                              You&apos;ll join {joinPreview?.name ?? "their circle"}{" "}
                              after setup.
                            </p>
                          ) : joinPreview ? (
                            <div
                              className="rounded-[18px] border border-[#e4e6e9] bg-[#f8f9fb] p-4 dark:border-[color:var(--app-separator)] dark:bg-[color:var(--app-primary-surface)]"
                              data-testid="onboarding-join-circle-preview"
                            >
                              <p data-location-type-role="row-title" className="break-words text-[15px] font-bold leading-5 text-[#151b26] dark:text-[color:var(--app-label)]">
                                {joinPreview.name}
                              </p>
                              <p data-location-type-role="row-description" className="mt-1 break-words text-[13px] leading-[18px] text-[#73777f] dark:text-[color:var(--app-secondary-label)]">
                                {joinPreview.ownerDisplayName} &middot;{" "}
                                {joinPreview.memberCount}{" "}
                                {joinPreview.memberCount === 1 ? "person" : "people"}
                              </p>
                              {joinPreview.alreadyMember ? (
                                <p data-location-type-role="row-description" className="mt-3 text-[13px] text-muted-foreground">
                                  Already in this circle.
                                </p>
                              ) : null}
                              <div className="mx-auto mt-3 flex w-full max-w-[224px] flex-col gap-2">
                                {!joinPreview.alreadyMember ? (
                                  <button data-location-type-role="primary-action"
                                    type="button"
                                    onClick={onAcceptJoinCode}
                                    disabled={joinBusy || leaving}
                                    className="press-scale inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-full bg-[color:var(--app-accent)] px-3 text-[15px] font-bold text-[color:var(--app-accent-fg)] disabled:opacity-60"
                                  >
                                    {joinBusy ? (
                                      <Loader2
                                        className="h-4 w-4 shrink-0 animate-spin"
                                        aria-hidden
                                      />
                                    ) : null}
                                    Join circle
                                  </button>
                                ) : null}
                                <button data-location-type-role="primary-action"
                                  type="button"
                                  onClick={onClearJoinPreview}
                                  disabled={joinBusy || leaving}
                                  className="press-scale min-h-11 w-full px-3 text-[14px] font-bold text-[color:var(--app-accent-deep)] disabled:opacity-50"
                                  data-testid="onboarding-join-circle-reset"
                                >
                                  Use a different code
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="grid gap-2 min-[420px]:grid-cols-[minmax(0,1fr)_auto]">
                              <input data-location-type-exception="invitation-code"
                                value={joinCode}
                                onChange={(event) =>
                                  onJoinCodeChange(event.target.value)
                                }
                                placeholder="Enter their code"
                                aria-label="Circle code"
                                autoCapitalize="characters"
                                autoCorrect="off"
                                spellCheck={false}
                                aria-describedby={
                                  joinError ? "onboarding-join-code-error" : undefined
                                }
                                className="h-11 w-full min-w-0 rounded-full border border-[#d5d9df] bg-white px-4 font-mono text-[15px] uppercase tracking-[0.08em] text-[#151b26] outline-none focus:border-[color:var(--app-accent)] dark:border-[color:var(--app-separator)] dark:bg-[color:var(--app-secondary-surface)] dark:text-[color:var(--app-label)]"
                              />
                              <button data-location-type-role="utility-action"
                                type="button"
                                onClick={onPreviewJoinCode}
                                disabled={joinBusy || !joinCode.trim() || leaving}
                                className="press-scale inline-flex min-h-11 max-w-full items-center justify-center gap-2 justify-self-center rounded-full border border-[#d5d9df] bg-white px-4 text-[15px] font-bold text-[#1f2b3d] disabled:opacity-50 dark:border-[color:var(--app-separator)] dark:bg-[color:var(--app-secondary-surface)] dark:text-[color:var(--app-label)]"
                              >
                                {joinBusy ? (
                                  <Loader2
                                    className="h-4 w-4 animate-spin"
                                    aria-hidden
                                  />
                                ) : null}
                                Preview circle
                              </button>
                            </div>
                          )}
                          {joinError ? (
                            <p data-location-type-role="row-description"
                              id="onboarding-join-code-error"
                              className="mt-2 text-center text-[13px] leading-[18px] text-[color:var(--app-destructive)]"
                              role="alert"
                            >
                              {joinError}
                            </p>
                          ) : null}
                        </div>
                      </OnboardingOptionSheet>
                    </div>
                  ) : null}

                  {joinEnabled && contactsAvailable ? (
                    <div aria-hidden="true" className="ml-[64px] mr-4 h-px bg-[color:var(--app-separator)]/70" />
                  ) : null}

                  {contactsAvailable ? (
                    <div data-testid="onboarding-contacts-disclosure">
                      <button
                        type="button"
                        onClick={() => onToggleDisclosure("contacts")}
                        aria-expanded={activeDisclosure === "contacts"}
                        aria-controls="onboarding-contacts-panel"
                        aria-haspopup="dialog"
                        className="flex min-h-[54px] w-full items-center gap-3 px-4 py-2.5 text-left text-[15px] font-semibold text-[color:var(--app-label)] transition-colors hover:bg-[color:var(--app-neutral-fill)]/60 active:bg-[color:var(--app-neutral-fill)]"
                      >
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[color:var(--app-accent-tint)] text-[color:var(--app-accent)]">
                          <ContactsBookIcon className="h-4 w-4" aria-hidden />
                        </span>
                        <span data-location-type-role="utility-action" className="min-w-0 flex-1 break-words">Sync contacts</span>
                        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                      </button>
                      <OnboardingOptionSheet routeId={routeId} open={activeDisclosure === "contacts"} onClose={() => onCloseDisclosure("contacts")} title="Sync contacts" busy={contactState.kind === "busy" || addingContactIds.length > 0}>
                        <div id="onboarding-contacts-panel" className="-mt-2">
                          <ContactsScreen
                            embedded
                            state={contactState}
                            source={contactsSource}
                            matches={contactMatches}
                            addedUserIds={addedContactIds}
                            addingUserIds={addingContactIds}
                            onSync={onSyncContacts}
                            onAdd={onAddContact}
                            onOpenSettings={onOpenContactSettings}
                            showGoogleAccountSwitcher={showGoogleAccountSwitcher}
                            onSyncDifferentGoogleAccount={onSyncDifferentGoogleAccount}
                            onBack={() => undefined}
                            onSkip={() => undefined}
                            onContinue={() => undefined}
                            leaving={leaving}
                          />
                        </div>
                      </OnboardingOptionSheet>
                    </div>
                  ) : null}
                </div>
          ) : null}
        </div>

        {/* The SAME surface as the panel it sits inside, by token rather than
            by a second hand-picked hex. When the panel moved to the semantic
            token and this did not, dark mode showed the panel at #1c1c1e and
            its own footer at #14171d -- one card with a seam across it. */}
        <footer className="relative z-10 shrink-0 border-t border-[color:var(--app-separator)] pt-3">
          {settlementRetryCount > 0 ? (
            <p data-location-type-role="status"
              className="mb-3 text-center text-[13px] leading-5 text-[color:var(--app-secondary-label)]"
              role="status"
            >
              That didn&apos;t save. Tap again.
            </p>
          ) : null}
          {/* Always the completion CTA. A code that failed to load is not a
              reason to record the whole capability as skipped -- the person
              finished the introduction, so opening Location is the honest
              outcome. Retrying the code lives inside the card above. */}
          <PrimaryButton
            voiceControlId={completeControlId}
            className="min-h-11 max-w-none rounded-full"
            onClick={onContinue}
            busy={completing}
            disabled={leaving}
          >
            {completeLabel}
          </PrimaryButton>
        </footer>
      </div>

      <style>{`
        [data-one-ready-title] { animation: oneReadyRise 150ms cubic-bezier(0.22, 1, 0.36, 1) both; }
        [data-one-ready-code] { animation: oneReadyRise 150ms cubic-bezier(0.22, 1, 0.36, 1) both; }
        @keyframes oneReadyRise {
          from { opacity: 0; transform: translateY(14px); }
          to   { opacity: 1; transform: translateY(0); }
        }
        @media (prefers-reduced-motion: reduce) {
          [data-one-ready-title],
          [data-one-ready-code] {
            animation: none;
            opacity: 1;
            transform: none;
          }
        }
      `}</style>
    </div>
  );
}

function initialScreen(): OnboardingScreen {
  return "features";
}

export function OneLocationOnboardingFlow({
  startAt,
  activeScreen,
  onScreenChange,
  currentUserName,
  nativeTest,
  onBack,
  onComplete,
  onSkip,
  completeLabel = "Open One Location",
  completeControlId,
  mapPoint = null,
  contactsStepAvailable = true,
  contactsSource = "device",
  onPrepareLocation,
  place,
  savedPlace = false,
  onSyncOnboardingContacts,
  contactSyncResult,
  showGoogleAccountSwitcher = false,
  onAddOnboardingContact,
  onOpenContactSettings,
  onPreviewCircleCode,
  onAcceptCircleCode,
  onPrepareOnboardingCircleInvite,
  onCopyOnboardingCircleCode,
  onShareOnboardingCircleCode,
}: OneLocationOnboardingFlowProps) {
  // Onboarding owns the whole screen: no tab bar, top bar or agent dock under it.
  useSessionChromeSuppression(true);

  // Subscribe to an existing fix without requesting permission or starting GPS.
  const { snapshot: deviceSnapshot } = useCurrentLocation({ auto: false });

  const finaleMapPoint = useMemo(
    () =>
      resolveOnboardingFinaleMapPoint({
        onboarding: mapPoint,
        device: deviceSnapshot,
      }),
    [deviceSnapshot, mapPoint],
  );

  const [internalScreen, setInternalScreen] = useState<OnboardingScreen>(() =>
    initialScreen(),
  );
  const screen = activeScreen ?? internalScreen;
  const setScreen = useCallback(
    (next: OnboardingScreen) => {
      setInternalScreen(next);
      onScreenChange?.(next);
    },
    [onScreenChange],
  );
  // Invite screen (final step) state. The parent provisions the code; we cache
  // it so navigating back/forward never refetches or rotates it.
  const [circleInvite, setCircleInvite] =
    useState<OnboardingCircleInvite | null>(null);
  const [circleInviteLoading, setCircleInviteLoading] = useState(false);
  const [circleInviteError, setCircleInviteError] = useState<string | null>(
    null,
  );
  const [circleInviteCopied, setCircleInviteCopied] = useState(false);
  const circleInviteInFlightRef = useRef(false);
  const circleInviteCopiedTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  // Contacts screen. Nothing runs until the person asks for it, so "idle" is
  // the resting state rather than a loading one.
  const [contactState, setContactState] = useState<OnboardingContactState>({
    kind: "idle",
  });
  // Mirror for the sync handler: dismissing the chooser must restore the
  // exact state the run started from, which the busy state has covered by
  // the time a cancellation lands.
  const contactStateRef = useRef(contactState);
  contactStateRef.current = contactState;
  const [contactMatches, setContactMatches] = useState<
    OnboardingContactMatch[]
  >([]);
  const [addedContactIds, setAddedContactIds] = useState<string[]>([]);
  const [addingContactIds, setAddingContactIds] = useState<string[]>([]);

  // "Someone sent me a code" is the other half of this product, and it had no
  // route through onboarding at all: a person handed a code finished setup
  // alone and then had to go hunting for Join a circle on the hub.
  const [joinCode, setJoinCode] = useState("");
  const [joinPreview, setJoinPreview] =
    useState<OnboardingCirclePreview | null>(null);
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinAccepted, setJoinAccepted] = useState(false);

  const [leaving, setLeaving] = useState(false);
  const [localPlaceSaved, setPlaceSaved] = useState(false);
  const [savedPlaceLabel, setSavedPlaceLabel] = useState<string | null>(null);
  const [savedNoticeDismissed, setSavedNoticeDismissed] = useState(false);
  const placeSaved = savedPlace || localPlaceSaved;
  const placeSaveInFlightRef = useRef(false);
  const [locationPreparing, setLocationPreparing] = useState(false);
  const [captureRevision, setCaptureRevision] = useState(0);
  const locationPreparingRef = useRef(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [locationDenied, setLocationDenied] = useState(false);
  const [retryCheckedMessage, setRetryCheckedMessage] = useState<string | null>(null);
  const [completionBusy, setCompletionBusy] = useState(false);
  const [settlementRetryCount, setSettlementRetryCount] = useState(0);
  const [activeReadyDisclosure, setActiveReadyDisclosure] = useState<
    "join" | "contacts" | null
  >(null);
  // Funnel bookkeeping. Refs, not state: none of this should cause a render.
  const codeSharedRef = useRef(false);
  const codeCopiedRef = useRef(false);
  const outcomeReportedRef = useRef(false);
  const screensSeenRef = useRef<Set<OnboardingScreen>>(new Set());
  const completionInFlightRef = useRef(false);

  useEffect(() => {
    if (activeScreen) return;
    setInternalScreen(initialScreen());
  }, [activeScreen, startAt]);

  const prepareCircleInvite = useCallback(async () => {
    if (!onPrepareOnboardingCircleInvite) return;
    if (circleInviteInFlightRef.current) return;
    circleInviteInFlightRef.current = true;
    setCircleInviteLoading(true);
    setCircleInviteError(null);
    try {
      const prepared = await onPrepareOnboardingCircleInvite();
      setCircleInvite(prepared);
    } catch (error) {
      setCircleInvite(null);
      setCircleInviteError(
        error instanceof Error && error.message
          ? error.message
          : // The state, not the apology. "Try again" is the button directly
            // under this line, so the sentence does not have to say it too.
            "Couldn't get your code.",
      );
    } finally {
      circleInviteInFlightRef.current = false;
      setCircleInviteLoading(false);
    }
  }, [onPrepareOnboardingCircleInvite]);

  useEffect(() => {
    screensSeenRef.current.add(screen);
  }, [screen]);

  useEffect(() => {
    return () => {
      if (circleInviteCopiedTimerRef.current) {
        clearTimeout(circleInviteCopiedTimerRef.current);
      }
    };
  }, []);

  const handleCopyCircleInvite = useCallback(() => {
    if (!circleInvite) return;
    codeCopiedRef.current = true;
    void Promise.resolve(onCopyOnboardingCircleCode?.(circleInvite.code)).catch(
      () => {
        /* parent surfaces its own failure toast */
      },
    );
    setCircleInviteCopied(true);
    if (circleInviteCopiedTimerRef.current) {
      clearTimeout(circleInviteCopiedTimerRef.current);
    }
    circleInviteCopiedTimerRef.current = setTimeout(
      () => setCircleInviteCopied(false),
      2000,
    );
  }, [circleInvite, onCopyOnboardingCircleCode]);

  const handleShareCircleInvite = useCallback(() => {
    if (!circleInvite) return;
    codeSharedRef.current = true;
    void Promise.resolve(onShareOnboardingCircleCode?.(circleInvite)).catch(
      () => {
        /* parent surfaces its own failure toast */
      },
    );
  }, [circleInvite, onShareOnboardingCircleCode]);

  const canOpenContactSettings = Boolean(onOpenContactSettings);
  const applyContactSyncResult = useCallback(
    (result: OnboardingContactSyncResult) => {
      if (result.status === "cancelled") {
        setContactState({ kind: "idle" });
        return;
      }
      if (result.status === "matched" && result.matches.length > 0) {
        setContactMatches(result.matches);
        setContactState({
          kind: "matched",
          partial: Boolean(result.partial),
          summary: result.summary,
        });
        return;
      }
      // A declined permission resolves rather than throws, and must not be
      // reported as "nobody matched" -- that would hide the one thing that
      // could fix it, and on iOS the decline is otherwise permanent.
      if (result.status === "failed") {
        setContactState({
          kind: "failed",
          message: result.message,
          canOpenSettings: result.canOpenSettings && canOpenContactSettings,
        });
        return;
      }
      // "matched" with an empty list lands here too, which is the same outcome
      // as "none" from the person's point of view.
      setContactState({
        kind: "none",
        partial: result.status === "none" ? result.partial : false,
        summary: result.status === "none" ? result.summary : undefined,
      });
    },
    [canOpenContactSettings],
  );

  useEffect(() => {
    if (contactSyncResult) applyContactSyncResult(contactSyncResult);
  }, [applyContactSyncResult, contactSyncResult]);

  const contactSyncInFlightRef = useRef(false);
  const handleSyncContacts = useCallback(
    async (chooseGoogleAccount = false) => {
      if (!onSyncOnboardingContacts || contactSyncInFlightRef.current) return;
      contactSyncInFlightRef.current = true;
      // Dismissing the Google chooser or consent sheet is not a reset: a
      // cancellation restores exactly this state instead of idling.
      const resumeState =
        contactStateRef.current.kind === "matched" ||
        contactStateRef.current.kind === "none"
          ? contactStateRef.current
          : null;
      setContactState({ kind: "busy" });
      try {
        const result = await onSyncOnboardingContacts(
          chooseGoogleAccount ? { chooseGoogleAccount: true } : undefined,
        );
        if (result.status === "cancelled") {
          setContactState((current) =>
            current.kind === "busy"
              ? (resumeState ?? { kind: "idle" })
              : current,
          );
          return;
        }
        applyContactSyncResult(result);
      } catch (error) {
        setContactState({
          kind: "failed",
          message:
            error instanceof Error && error.message
              ? error.message
              : "We couldn't check your contacts. You can try again later.",
          canOpenSettings: canOpenContactSettings,
        });
      } finally {
        contactSyncInFlightRef.current = false;
      }
    },
    [applyContactSyncResult, canOpenContactSettings, onSyncOnboardingContacts],
  );

  const handleAddContact = useCallback(
    (userId: string) => {
      if (!onAddOnboardingContact) return;
      setAddingContactIds((current) =>
        current.includes(userId) ? current : [...current, userId],
      );
      void Promise.resolve(onAddOnboardingContact(userId))
        .then(() => {
          setAddedContactIds((current) =>
            current.includes(userId) ? current : [...current, userId],
          );
        })
        .catch(() => {
          /* the parent owns the failure toast; the row simply stays addable */
        })
        .finally(() => {
          setAddingContactIds((current) =>
            current.filter((id) => id !== userId),
          );
        });
    },
    [onAddOnboardingContact],
  );

  const handlePreviewJoinCode = useCallback(async () => {
    if (!onPreviewCircleCode) return;
    const trimmed = joinCode.trim();
    if (!trimmed) return;
    // Your own code resolves to a circle you already own, so the generic
    // "you're already in this circle" would be technically true and useless.
    // Caught before the request, because there is nothing to look up.
    if (
      circleInvite &&
      normalizeCircleCode(trimmed) === normalizeCircleCode(circleInvite.code)
    ) {
      setJoinPreview(null);
      setJoinError(
        "That's your own code — send it to someone else so they can join you.",
      );
      return;
    }
    setJoinBusy(true);
    setJoinError(null);
    try {
      setJoinPreview(await onPreviewCircleCode(trimmed));
    } catch (error) {
      setJoinPreview(null);
      setJoinError(
        error instanceof Error && error.message
          ? error.message
          : "That code did not match a circle. Check it and try again.",
      );
    } finally {
      setJoinBusy(false);
    }
  }, [circleInvite, joinCode, onPreviewCircleCode]);

  const handleAcceptJoinCode = useCallback(async () => {
    if (!onAcceptCircleCode || !joinPreview) return;
    setJoinBusy(true);
    setJoinError(null);
    try {
      await onAcceptCircleCode(joinCode.trim());
      setJoinAccepted(true);
    } catch (error) {
      setJoinError(
        error instanceof Error && error.message
          ? error.message
          : "We couldn't join that circle. You can try again from Circles.",
      );
    } finally {
      setJoinBusy(false);
    }
  }, [joinCode, joinPreview, onAcceptCircleCode]);

  // Report how onboarding ended, once per exit. Removing the contact picker is
  // a bet on drop-off; without this there is no way to tell whether it paid off
  // or simply moved where people leave. The circle code is deliberately never
  // included -- this screen's whole content is a shareable secret.
  const reportOutcome = useCallback(
    (exitedVia: "complete" | "skip") => {
      if (outcomeReportedRef.current) return;
      outcomeReportedRef.current = true;
      trackEvent("one_location_onboarding_completed", {
        route_id: resolveRouteId(window.location.pathname),
        result: "success",
        exited_via: exitedVia,
        code_shared: codeSharedRef.current,
        code_copied: codeCopiedRef.current,
        screens_seen: screensSeenRef.current.size,
        contacts_matched: contactMatches.length,
        contacts_added: addedContactIds.length,
      });
      // Only a finish counts as a funnel step. A skip is a real exit and is
      // still legible on the feature event above via `exited_via`; folding it
      // in here would flatter the funnel and hide the drop.
      if (exitedVia === "complete") {
        trackLocationFunnelStepCompleted("onboarding_completed");
      }
    },
    [addedContactIds.length, contactMatches.length],
  );

  // Paired with the step above so the ratio between them is the onboarding
  // drop-off rate.
  useEffect(() => {
    trackLocationFunnelStepCompleted("onboarding_started");
  }, []);

  // Completion is a press, not a timer. The settlement guard and retry counter
  // are unchanged -- they are what makes setup completion durable when the
  // capability coordinator rejects -- but a screen that finished itself after
  // four seconds could not be skipped, could not be tested by the reviewer
  // flow, and made the person wait for nothing.
  const finishFromInvite = useCallback(() => {
    if (completionInFlightRef.current || leaving) return;
    completionInFlightRef.current = true;
    setCompletionBusy(true);
    reportOutcome("complete");
    void Promise.resolve(onComplete()).then(
      () => {
        // Only on settle. `reportOutcome` above fires when the button is
        // pressed; this fires when setup actually took, and setup is a one-time
        // lock — the two diverge exactly when settlement is failing, which is
        // the case worth seeing.
        trackEvent("one_location_setup_completed", {
          route_id: resolveRouteId(window.location.pathname),
          result: "success",
          settlement_retries: settlementRetryCount,
        });
      },
      () => {
        completionInFlightRef.current = false;
        setCompletionBusy(false);
        setSettlementRetryCount((current) => current + 1);
      },
    );
  }, [leaving, onComplete, reportOutcome, settlementRetryCount]);

  const runBack = async () => {
    if (leaving) return;
    setLeaving(true);
    try {
      await onBack();
    } catch {
      setLeaving(false);
    }
  };

  const requestLocation = useCallback(() => {
    if (leaving || locationPreparingRef.current || placeSaveInFlightRef.current || !onPrepareLocation) return;
    const wasAlreadyBlocked = Boolean(place?.locationAccessBlocked || locationDenied);
    locationPreparingRef.current = true;
    setLocationError(null);
    setRetryCheckedMessage(null);
    setLocationPreparing(true);
    void (async () => {
      try {
        if (await onPrepareLocation("retry")) {
          setLocationDenied(false);
          setRetryCheckedMessage(null);
          setCaptureRevision((revision) => revision + 1);
          return;
        }
        if (wasAlreadyBlocked) {
          setRetryCheckedMessage("Still blocked. Enable Location using the steps above, then try again.");
        }
      } catch (error) {
        if (isLocationPermissionDeniedError(error)) {
          setLocationDenied(true);
          if (wasAlreadyBlocked) {
            setRetryCheckedMessage("Still blocked. Enable Location using the steps above, then try again.");
          }
        }
        // The same recovery is available for a rejected acquisition.
      } finally {
        locationPreparingRef.current = false;
        setLocationPreparing(false);
      }
      setLocationError("Couldn't find your location. Try again, or check that location access is enabled.");
    })();
  }, [leaving, locationDenied, onPrepareLocation, place?.locationAccessBlocked]);

  // Deferral exits the journey. Advancing to the invite screen is not a skip.
  const deferSetup = async () => {
    if (leaving || completionInFlightRef.current || placeSaveInFlightRef.current || locationPreparingRef.current) return;
    if (!onSkip) return runBack();
    setLeaving(true);
    try {
      await onSkip();
      reportOutcome("skip");
    } catch {
      setLeaving(false);
    }
  };

  // All Back surfaces unwind the same local flow, including native Back and
  // legacy/controlled entries that start directly on the feature screen.
  const handleFlowBack = () => {
    if (leaving || locationPreparing || placeSaveInFlightRef.current || completionBusy || joinBusy || contactState.kind === "busy" || addingContactIds.length > 0) return true;
    if (screen === "features") {
      void runBack();
    } else if (screen === "ready" && activeReadyDisclosure) {
      setActiveReadyDisclosure(null);
    } else {
      setScreen("features");
    }
    return true;
  };
  useBackLayer(nativeTest.routeId, activeReadyDisclosure ? 2 : 1, handleFlowBack);

  return (
    <main
      // Onboarding is modal; nothing from the app shell belongs over it. Keep
      // it above elevated Talk to One / bottom-nav states without touching those
      // global controls.
      className="fixed inset-0 z-[9000] flex h-dvh min-h-[100svh] w-full items-stretch justify-center overflow-hidden bg-white text-[#171d28] dark:bg-[color:var(--app-grouped-background)] dark:text-[color:var(--app-label)]"
      data-one-onboarding-design="location-agent-v3"
      data-location-type-scale="connect"
      data-location-type-context="flow"
      data-no-route-swipe
      data-testid="one-location-onboarding"
      data-location-onboarding-screen={screen}
    >
      <NativeTestBeacon {...nativeTest} />
      <section
        className={cn(
          "flex h-full min-h-0 w-full flex-col items-center justify-center overflow-hidden",
          screen === "ready" && "sm:bg-[color:var(--app-scrim-color)]",
        )}
        data-testid={LOCATION_SCREEN_TEST_IDS[screen]}
      >
        <SaveLocationModal
          {...place}
          open={screen === "features"}
          takeover
          collectAddressDetails
          unifiedOnboarding
          compactOnboarding
          onboardingRouteId={nativeTest.routeId}
          onBack={handleFlowBack}
          onRequestLocation={onPrepareLocation ? () => requestLocation() : undefined}
          captureRevision={captureRevision}
          requestingLocation={locationPreparing}
          locationError={locationError}
          locationAccessBlocked={Boolean(place?.locationAccessBlocked || locationDenied)}
          lastLocationCheckedMessage={place?.lastLocationCheckedMessage ?? retryCheckedMessage}
          onboardingPlaceSaved={placeSaved}
          onContinue={() => setScreen("ready")}
          onSkip={() => void deferSetup()}
          onSave={async (...args) => {
            if (placeSaveInFlightRef.current || !place) return false;
            placeSaveInFlightRef.current = true;
            try {
              const saved = await place.onSave(...args);
              if (saved !== true) return false;
              const [category, label] = args;
              const trimmedLabel = label.trim();
              setSavedPlaceLabel(
                trimmedLabel ||
                  (category === "home"
                    ? "Home"
                    : category === "work"
                      ? "Work"
                      : "Saved place"),
              );
              setSavedNoticeDismissed(false);
              setPlaceSaved(true);
              setScreen("ready");
              return true;
            } finally {
              placeSaveInFlightRef.current = false;
            }
          }}
        />
        {screen === "ready" ? (
          <ReadyScreen
            routeId={nativeTest.routeId}
            currentUserName={currentUserName}
            mapPoint={finaleMapPoint}
            mapEmptyLabel="Turn on Location when you're ready."
            placeSaved={placeSaved}
            savedPlaceLabel={savedPlaceLabel}
            savedNoticeDismissed={savedNoticeDismissed}
            onDismissSavedNotice={() => setSavedNoticeDismissed(true)}
            invite={circleInvite}
            loading={circleInviteLoading}
            error={circleInviteError}
            copied={circleInviteCopied}
            onPrepareCode={onPrepareOnboardingCircleInvite ? () => void prepareCircleInvite() : undefined}
            onCopy={handleCopyCircleInvite}
            onShare={handleShareCircleInvite}
            onBack={handleFlowBack}
            onContinue={finishFromInvite}
            leaving={leaving}
            completeLabel={completeLabel}
            completeControlId={completeControlId}
            completing={completionBusy}
            settlementRetryCount={settlementRetryCount}
            joinCode={joinCode}
            joinPreview={joinPreview}
            joinBusy={joinBusy}
            joinError={joinError}
            joinAccepted={joinAccepted}
            joinEnabled={Boolean(onPreviewCircleCode && onAcceptCircleCode)}
            onJoinCodeChange={(value) => {
              setJoinCode(value);
              setJoinPreview(null);
              setJoinError(null);
            }}
            onPreviewJoinCode={() => void handlePreviewJoinCode()}
            onAcceptJoinCode={() => void handleAcceptJoinCode()}
            onClearJoinPreview={() => {
              // Keep the typed code so a single wrong character is a quick
              // edit rather than a retype of all twelve.
              setJoinPreview(null);
              setJoinError(null);
            }}
            activeDisclosure={activeReadyDisclosure}
            onToggleDisclosure={(disclosure) =>
              setActiveReadyDisclosure((current) =>
                current === disclosure ? null : disclosure,
              )
            }
            onCloseDisclosure={(disclosure) => setActiveReadyDisclosure((current) => current === disclosure ? null : current)}
            contactsAvailable={
              contactsStepAvailable && Boolean(onSyncOnboardingContacts)
            }
            contactState={contactState}
            contactsSource={contactsSource}
            contactMatches={contactMatches}
            addedContactIds={addedContactIds}
            addingContactIds={addingContactIds}
            onSyncContacts={() => void handleSyncContacts()}
            onSyncDifferentGoogleAccount={() => void handleSyncContacts(true)}
            onAddContact={handleAddContact}
            onOpenContactSettings={() =>
              onOpenContactSettings?.(() => void handleSyncContacts())
            }
            showGoogleAccountSwitcher={showGoogleAccountSwitcher}
          />
        ) : null}
      </section>
    </main>
  );
}
