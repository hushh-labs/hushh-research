"use client";

import { Key } from "@/components/one-ui/account-setup/Key";
import { Loader2 } from "@/components/icons";

import { Button } from "@hushh/morphy/ui/button";
import type { ColorVariant, ComponentEffect } from "@hushh/morphy/ui/types";
import { cn } from "@/lib/utils";

/**
 * The pinned placement. `bottom` adds only the chrome the scroll root's pad has
 * not reserved; the bottom padding is the keyboard-or-home-indicator floor plus
 * a 12px gap; the fade lets content scroll under the action legibly in both
 * themes (`--background` is the page canvas in light and dark).
 */
export const SETUP_FOOTER_PINNED_CLASSNAME =
  "sticky bottom-[var(--app-sticky-bottom-offset,0px)] z-20 bg-[linear-gradient(to_bottom,transparent,var(--background)_24%)] pt-3 pb-[calc(max(var(--kb-height,0px)-var(--app-scroll-bottom-pad,0px),var(--app-safe-area-bottom-effective,0px))+0.75rem)]";

type SetupCompletionFooterProps = {
  accountSetup?: boolean;
  label: string;
  onComplete: () => void;
  busy?: boolean;
  disabled?: boolean;
  /**
   * Looks unavailable but still accepts the tap, so `onComplete` can say what
   * is missing. Use this instead of `disabled` whenever a blocked action has a
   * reason worth speaking: a real `disabled` button swallows the event, and the
   * explanation then has to live in permanent copy nobody reads until after
   * they have already tapped.
   */
  blocked?: boolean;
  controlId: string;
  actionId?: string;
  testId?: string;
  purpose: string;
  supportingText?: string;
  /**
   * Whether this footer reserves space for the bottom app chrome itself.
   *
   * True is right when the footer sits directly under the scroll root. It is
   * WRONG when the footer is nested inside a host that already reserved the
   * same token: on the Finance questionnaire the wizard's main already carries
   * pb-[var(--app-scroll-bottom-pad)], so this added a second ~142px band and
   * the three question screens each scrolled into empty space below the Skip
   * control.
   *
   * The inset belongs to whichever box is outermost. Passing false lets a host
   * that already owns it say so, rather than every nested footer guessing.
   */
  insetBottom?: boolean;
  /**
   * Keeps the action in view above the bottom bars on a long step (UAT-04).
   *
   * In flow, the first-run action sat below the first screen on a 390px phone
   * with the "Talk to One" bar over it. Pinned, it rides the shared
   * `--app-sticky-bottom-offset` token: the scroll root's own
   * `--app-scroll-bottom-pad` already lifts a sticky child by that pad, and the
   * token is exactly the bottom chrome the pad has not covered, so the action
   * always clears the bars without a second, guessed reserve. The keyboard
   * term matches the Location flow footer, the other pinned action.
   */
  pinned?: boolean;
  /** Lets the hub make "Skip" intentionally quieter than a verified finish. */
  variant?: ColorVariant;
  /** Flat controls use the shared fade state layer in both themes. */
  effect?: ComponentEffect;
  size?: "standard" | "prominent";
};

/**
 * Shared terminal setup action.
 *
 * Routes may show this while a prerequisite is pending, but must mark it
 * `disabled` (inert) or `blocked` (tappable, and it names what is missing)
 * until their own completion condition is verified. Either way it drops the
 * accent fill: the blue is the promise that the tap finishes setup, so it is
 * spent only on an action that can. Prefer `blocked` when there is a specific
 * reason to give -- an inert control cannot tell anyone why. The canonical
 * bottom inset keeps it above app chrome on safe-area and keyboard-resized
 * native viewports, with the same calm full-width action cadence everywhere.
 */
export function SetupCompletionFooter({
  accountSetup,
  label,
  onComplete,
  busy = false,
  disabled = false,
  blocked = false,
  controlId,
  actionId,
  testId,
  purpose,
  supportingText,
  insetBottom = true,
  pinned = false,
  variant = "blue",
  effect = "fill",
  size = "prominent",
}: SetupCompletionFooterProps) {
  // A pending setup is deliberately secondary, but it must retain the same
  // Foundation accent and tactile feedback as the Agent Bar. Keeping callers
  // on the existing `none` + `fade` contract avoids creating a second setup
  // action vocabulary while preventing the light-theme gray container look.
  const isQuietSetupAction = variant === "none" && effect === "fade";
  const visualVariant = isQuietSetupAction || variant === "blue-gradient" ? "blue" : variant;
  // Accent means "this works". The stock disabled treatment only fades the
  // accent fill to 50%, which still reads as the blue primary action on a
  // light surface -- so a blocked finish looked tappable, absorbed the tap,
  // and explained itself only in the supporting line underneath. A blocked
  // action takes the same neutral container the quiet variant already uses.
  //
  // It keeps a border, and the border is the whole reason it stays a control.
  // In the light theme `muted` and the page surface are the same colour to
  // within 1:1 contrast (measured: rgb(242,242,245) on rgb(242,242,247)), so
  // the fill alone draws nothing -- the pill vanished and left a grey label
  // floating on the page. `border-border` is the same hairline every card on
  // this surface uses, and the enabled state already reserves 1px for a
  // transparent one, so making it visible costs no geometry.
  const isBlockedFilledAction = disabled && !busy && !isQuietSetupAction;
  // Same neutral container as above, for the case where the tap must still
  // land. Tailwind's `disabled:` variants key off the real disabled attribute
  // and never apply to an enabled button, so the blocked look is spelled out
  // unprefixed here. Hover stays put: the container is not promising passage.
  const isBlockedTappableAction =
    blocked && !disabled && !busy && !isQuietSetupAction;

  if (accountSetup) {
    return (
      <div
        data-setup-footer-placement={pinned ? "pinned" : "flow"}
        className={pinned ? SETUP_FOOTER_PINNED_CLASSNAME : undefined}
      >
        {supportingText && <p role="status" className="mb-2 text-center">{supportingText}</p>}
        <Key tone={busy || disabled || blocked ? "pale" : "black"} disabled={busy || disabled}
          rises onClick={onComplete} aria-busy={busy} data-testid={testId}
            data-voice-control-id={controlId}
            data-voice-action-id={actionId}
            data-voice-label={label}
            data-voice-purpose={purpose}
        >
          {busy ? "Saving" : label}
        </Key>
      </div>
    );
  }

  return (
    <div
      data-setup-footer-placement={pinned ? "pinned" : "flow"}
      className={cn(
        "mt-4",
        pinned
          ? SETUP_FOOTER_PINNED_CLASSNAME
          : insetBottom
            ? "pb-[calc(var(--app-scroll-bottom-pad,var(--onboarding-agent-bar-clearance,4rem))+24px)] sm:pb-8"
            : "pb-6",
      )}
    >
      <div className="relative z-20 space-y-2 bg-transparent">
        {supportingText ? (
          <p className="text-center text-[13px] leading-5 text-muted-foreground">
            {supportingText}
          </p>
        ) : null}
        <div className="mx-auto w-full sm:w-80">
          <Button
            type="button"
            onClick={onComplete}
            disabled={disabled}
            aria-disabled={isBlockedTappableAction || undefined}
            loading={busy}
            variant={visualVariant}
            effect={effect}
            size={size}
            fullWidth
            className={cn(
              isQuietSetupAction &&
                "!border-0 !bg-transparent !text-[var(--app-accent)] hover:!bg-[var(--app-accent-tint)] hover:!text-[var(--app-accent)] disabled:!bg-muted/35 disabled:!text-muted-foreground disabled:!opacity-100",
              isBlockedFilledAction &&
                "disabled:!border-border disabled:!bg-muted/60 disabled:!text-muted-foreground disabled:!opacity-100",
              isBlockedTappableAction &&
                "!border-border !bg-muted/60 !text-muted-foreground !opacity-100 hover:!bg-muted/60 hover:!text-muted-foreground",
            )}
            data-testid={testId}
            data-voice-control-id={controlId}
            data-voice-action-id={actionId}
            data-voice-label={label}
            data-voice-purpose={purpose}
          >
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            {label}
          </Button>
        </div>
      </div>
    </div>
  );
}
