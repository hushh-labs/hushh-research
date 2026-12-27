"use client";

import { useCallback, useId, useMemo, useState } from "react";
import { SettingsRow } from "@/components/app-ui/settings-ui";
import { Check } from "@/components/icons";
import { PROFILE_ICONS } from "@/components/icons/profile-icons";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { buildTimeZoneOptions } from "@/lib/services/lifecycle-email-preference-service";
import type { EmailFrequency } from "@/lib/services/marketing-preference-service";
import { cn } from "@/lib/utils";
import {
  ACTION_REMINDERS_TITLE,
  NUDGES_AND_GUIDES_TITLE,
  QUIET_HOURS_DESCRIPTION,
  QUIET_HOURS_TITLE,
} from "./lifecycle-email-preference-panel";
import { PRODUCT_UPDATES_TITLE } from "./marketing-preference-panel";
import type { useLifecycleEmailPreference } from "./use-lifecycle-email-preference";
import type { useMarketingPreference } from "./use-marketing-preference";

type MarketingEmailModel = ReturnType<typeof useMarketingPreference>;
type LifecycleEmailModel = ReturnType<typeof useLifecycleEmailPreference>;

export const EMAIL_MASTER_TITLE = "Email updates";
export const EMAIL_OFF_SUMMARY = "Off. Security and sign-in emails always deliver.";
export const EMAIL_UNAVAILABLE_SUMMARY = "Email preferences are temporarily unavailable.";

const FREQUENCY_SHORT_LABELS: Record<EmailFrequency, string> = {
  weekly: "Weekly",
  daily: "Daily",
  updates: "Updates only",
};

export function formatEmailPreferencesSummary(
  marketing: Pick<MarketingEmailModel, "value" | "loading" | "enabledDraft" | "frequencyDraft">,
  lifecycle: Pick<
    LifecycleEmailModel,
    "value" | "loading" | "actionRemindersDraft" | "nudgesAndGuidesDraft"
  >,
): string {
  const marketingLoaded = Boolean(marketing.value);
  const lifecycleLoaded = Boolean(lifecycle.value);

  if (!marketingLoaded && !lifecycleLoaded) {
    return marketing.loading || lifecycle.loading
      ? "Loading email preferences..."
      : EMAIL_UNAVAILABLE_SUMMARY;
  }

  const active: string[] = [];
  if (lifecycleLoaded && lifecycle.actionRemindersDraft) active.push("Action reminders");
  if (lifecycleLoaded && lifecycle.nudgesAndGuidesDraft) active.push("Follow-ups");
  if (marketingLoaded && marketing.enabledDraft) {
    active.push(`Product news (${FREQUENCY_SHORT_LABELS[marketing.frequencyDraft]})`);
  }

  if (marketingLoaded && lifecycleLoaded) {
    return active.length > 0 ? active.join(" · ") : EMAIL_OFF_SUMMARY;
  }

  const unavailableLabel = !lifecycleLoaded
    ? lifecycle.loading
      ? "Loading reminders..."
      : "Reminders unavailable"
    : marketing.loading
      ? "Loading product news..."
      : "Product news unavailable";

  if (active.length > 0) {
    return `${active.join(" · ")} · ${unavailableLabel}`;
  }

  const loadedOffLabel = lifecycleLoaded ? "Reminders off" : "Product news off";
  return `${loadedOffLabel} · ${unavailableLabel}`;
}

function InlineFrequencyPicker({ model }: { model: MarketingEmailModel }) {
  const [menu, setMenu] = useState<{ pathname: string; query: Record<string, string> } | null>(
    null,
  );
  const setMenuOpen = useCallback((open: boolean) => {
    setMenu(
      open
        ? {
            pathname: window.location.pathname,
            query: Object.fromEntries(new URLSearchParams(window.location.search)),
          }
        : null,
    );
  }, []);
  useBackLayer(
    menu?.pathname ?? "",
    menu ? 100 : 0,
    () => {
      if (!menu) return false;
      setMenu(null);
      return true;
    },
    menu?.query,
  );

  return (
    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[color:var(--app-separator)] pt-2.5">
      <span className="text-xs font-medium text-muted-foreground">Product news cadence</span>
      <Select
        value={model.frequencyDraft}
        disabled={model.busy}
        open={menu !== null}
        onOpenChange={setMenuOpen}
        onValueChange={(value) => model.edit(model.enabledDraft, value as EmailFrequency)}
      >
        <SelectTrigger
          aria-label="Email frequency"
          data-voice-control-id="one_email_updates_frequency"
          className="h-11 min-h-11 w-auto min-w-[152px] rounded-full border border-[color:var(--app-separator)] bg-background px-3.5 text-xs font-medium text-foreground shadow-none"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end" position="popper">
          <SelectItem value="weekly" className="min-h-11 py-2">
            Weekly digest
          </SelectItem>
          <SelectItem value="daily" className="min-h-11 py-2">
            Daily tips
          </SelectItem>
          <SelectItem value="updates" className="min-h-11 py-2">
            Product updates only
          </SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

function InlineQuietHoursTimeZonePicker({ model }: { model: LifecycleEmailModel }) {
  const [menu, setMenu] = useState<{ pathname: string; query: Record<string, string> } | null>(
    null,
  );
  const setMenuOpen = useCallback((open: boolean) => {
    setMenu(
      open
        ? {
            pathname: window.location.pathname,
            query: Object.fromEntries(new URLSearchParams(window.location.search)),
          }
        : null,
    );
  }, []);
  useBackLayer(
    menu?.pathname ?? "",
    menu ? 100 : 0,
    () => {
      if (!menu) return false;
      setMenu(null);
      return true;
    },
    menu?.query,
  );

  const options = useMemo(
    () => buildTimeZoneOptions(model.timeZoneDraft),
    [model.timeZoneDraft],
  );
  const selectedTz = model.timeZoneDraft ?? options[0]?.value ?? "America/Los_Angeles";

  return (
    <div className="mx-4 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[color:var(--app-separator)] bg-muted/35 px-3 py-2">
      <span className="text-xs font-medium text-muted-foreground">Time zone</span>
      <Select
        value={selectedTz}
        disabled={model.busy}
        open={menu !== null}
        onOpenChange={setMenuOpen}
        onValueChange={(value) => model.edit({ timeZone: value })}
      >
        <SelectTrigger
          aria-label="Quiet hours time zone"
          className="h-11 min-h-11 w-auto max-w-full rounded-full border border-[color:var(--app-separator)] bg-background px-3.5 text-xs font-medium text-foreground shadow-none"
        >
          <SelectValue placeholder="Choose your local time zone" />
        </SelectTrigger>
        <SelectContent align="end" position="popper">
          {options.map((item) => (
            <SelectItem key={item.value} value={item.value} className="min-h-11 py-2">
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

interface CategoryChipProps {
  label: string;
  ariaLabel: string;
  selected: boolean;
  disabled: boolean;
  onToggle: () => void;
}

function CategoryChip({
  label,
  ariaLabel,
  selected,
  disabled,
  onToggle,
}: CategoryChipProps) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      aria-pressed={selected}
      disabled={disabled}
      onClick={onToggle}
      className={cn(
        "inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3.5 py-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-50",
        selected
          ? "border-primary/35 bg-primary/12 text-primary"
          : "border-[color:var(--app-separator)] bg-background text-muted-foreground hover:border-foreground/25 hover:text-foreground",
      )}
    >
      {selected ? <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> : null}
      <span>{label}</span>
    </button>
  );
}

/**
 * Streamlined Profile Email Preferences panel (#10554).
 *
 * Enforces a strict maximum of 2 switches at any time and degrades per endpoint:
 * - Default (OFF): 1 master switch ("Email updates").
 * - Enabled (ON): master switch + 3 lightweight selectable category chips
 *   (Action reminders, Follow-ups & guides, Product news) + inline cadence picker
 *   (only when Product news is selected) + optional 2nd switch ("Quiet hours",
 *   only when reminders are active) + 1 single unified Save bar.
 * - Partial outage: whichever endpoint loaded stays fully interactive while the
 *   unavailable endpoint exposes an inline Retry control without falsely reporting "Off".
 */
export function UnifiedEmailPreferencesPanel({
  marketing,
  lifecycle,
}: {
  marketing: MarketingEmailModel;
  lifecycle: LifecycleEmailModel;
}) {
  const masterDescId = useId();
  const quietDescId = useId();

  const marketingLoaded = Boolean(marketing.value);
  const lifecycleLoaded = Boolean(lifecycle.value);
  const anyLoaded = marketingLoaded || lifecycleLoaded;
  const anyLoading = marketing.loading || lifecycle.loading;
  const anyBusy = marketing.busy || lifecycle.busy;
  const marketingFailed = !marketingLoaded && !marketing.loading;
  const lifecycleFailed = !lifecycleLoaded && !lifecycle.loading;
  const summaryText = formatEmailPreferencesSummary(marketing, lifecycle);

  if (!anyLoaded) {
    const errorMessage = marketing.error ?? lifecycle.error;
    return (
      <SettingsRow
        icon={PROFILE_ICONS.mail}
        iconTone="capability"
        title={EMAIL_MASTER_TITLE}
        description={
          <>
            <span>{summaryText}</span>
            {anyLoading ? (
              <span role="status" className="block">
                Loading email preferences...
              </span>
            ) : null}
            {errorMessage && !anyLoading ? (
              <span role="alert" className="block text-destructive">
                {errorMessage}
              </span>
            ) : null}
          </>
        }
        trailing={
          !anyLoading ? (
            <Button
              data-voice-control-id="one_email_updates_retry"
              type="button"
              variant="link"
              className="min-h-11 px-3"
              aria-label="Retry email preferences"
              onClick={() => {
                if (!marketingLoaded) void marketing.refresh();
                if (!lifecycleLoaded) void lifecycle.refresh();
              }}
            >
              Retry
            </Button>
          ) : null
        }
      />
    );
  }

  const anyEmailDraft = Boolean(
    (marketingLoaded && marketing.enabledDraft) ||
      (lifecycleLoaded &&
        (lifecycle.actionRemindersDraft || lifecycle.nudgesAndGuidesDraft)),
  );
  const hasReminderDraft = Boolean(
    lifecycleLoaded && (lifecycle.actionRemindersDraft || lifecycle.nudgesAndGuidesDraft),
  );
  const hasAnyChanges =
    (marketingLoaded && marketing.hasChanges) || (lifecycleLoaded && lifecycle.hasChanges);
  const activeSaveError =
    (marketingLoaded ? marketing.error : null) ?? (lifecycleLoaded ? lifecycle.error : null);

  const handleMasterToggle = (checked: boolean) => {
    if (checked) {
      // Strict #10554 opt-in: prefer Action reminders when lifecycle loaded;
      // fall back to Product news only if lifecycle endpoint is unavailable.
      if (lifecycleLoaded) {
        lifecycle.edit({ actionRemindersEnabled: true });
      } else if (marketingLoaded) {
        marketing.edit(true, marketing.frequencyDraft);
      }
      return;
    }
    if (marketingLoaded && marketing.enabledDraft) {
      marketing.edit(false, marketing.frequencyDraft);
    }
    if (
      lifecycleLoaded &&
      (lifecycle.actionRemindersDraft ||
        lifecycle.nudgesAndGuidesDraft ||
        lifecycle.quietHoursDraft)
    ) {
      lifecycle.edit({
        actionRemindersEnabled: false,
        nudgesAndGuidesEnabled: false,
        quietHoursEnabled: false,
      });
    }
  };

  const handleToggleActionReminders = () => {
    if (!lifecycleLoaded) return;
    const nextAction = !lifecycle.actionRemindersDraft;
    const stillHasReminders = nextAction || lifecycle.nudgesAndGuidesDraft;
    lifecycle.edit({
      actionRemindersEnabled: nextAction,
      ...(stillHasReminders ? {} : { quietHoursEnabled: false }),
    });
  };

  const handleToggleNudges = () => {
    if (!lifecycleLoaded) return;
    const nextNudges = !lifecycle.nudgesAndGuidesDraft;
    const stillHasReminders = lifecycle.actionRemindersDraft || nextNudges;
    lifecycle.edit({
      nudgesAndGuidesEnabled: nextNudges,
      ...(stillHasReminders ? {} : { quietHoursEnabled: false }),
    });
  };

  const handleToggleProductNews = () => {
    if (!marketingLoaded) return;
    marketing.edit(!marketing.enabledDraft, marketing.frequencyDraft);
  };

  const handleSave = async () => {
    if (!hasAnyChanges || anyBusy) return;
    const ops: Array<Promise<boolean>> = [];
    if (marketingLoaded && marketing.hasChanges) {
      ops.push(marketing.save(marketing.enabledDraft, marketing.frequencyToSave));
    }
    if (lifecycleLoaded && lifecycle.hasChanges) {
      ops.push(lifecycle.save());
    }
    await Promise.all(ops);
  };

  const showSavedStatus =
    (marketing.saved || lifecycle.saved) && !hasAnyChanges && !anyBusy;

  return (
    <form
      aria-label="Email preferences"
      data-testid="unified-email-preferences-panel"
      onSubmit={(event) => {
        event.preventDefault();
        void handleSave();
      }}
    >
      <SettingsRow
        icon={PROFILE_ICONS.mail}
        iconTone="capability"
        title={EMAIL_MASTER_TITLE}
        description={
          <>
            <span id={masterDescId}>{summaryText}</span>
            {activeSaveError ? (
              <span role="alert" className="block text-destructive">
                {activeSaveError}
              </span>
            ) : null}
          </>
        }
        trailing={
          <Switch
            size="ios"
            className="relative after:absolute after:inset-x-0 after:-inset-y-2"
            data-voice-control-id="one_email_updates_enabled"
            aria-label={EMAIL_MASTER_TITLE}
            aria-describedby={masterDescId}
            checked={anyEmailDraft}
            disabled={anyBusy}
            onCheckedChange={handleMasterToggle}
          />
        }
      />

      {anyEmailDraft ? (
        <div
          data-testid="email-category-chips"
          className="mx-4 mb-2 rounded-xl border border-[color:var(--app-separator)] bg-muted/25 px-3.5 py-3"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              Choose what to receive
            </span>
          </div>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Email categories">
            {lifecycleLoaded ? (
              <>
                <CategoryChip
                  label="Action reminders"
                  ariaLabel={ACTION_REMINDERS_TITLE}
                  selected={lifecycle.actionRemindersDraft}
                  disabled={anyBusy}
                  onToggle={handleToggleActionReminders}
                />
                <CategoryChip
                  label="Follow-ups & guides"
                  ariaLabel={NUDGES_AND_GUIDES_TITLE}
                  selected={lifecycle.nudgesAndGuidesDraft}
                  disabled={anyBusy}
                  onToggle={handleToggleNudges}
                />
              </>
            ) : null}
            {marketingLoaded ? (
              <CategoryChip
                label="Product news"
                ariaLabel={PRODUCT_UPDATES_TITLE}
                selected={marketing.enabledDraft}
                disabled={anyBusy}
                onToggle={handleToggleProductNews}
              />
            ) : null}
          </div>
          <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
            Pending requests, optional check-in follow-ups, or release news. Unsubscribe anytime.
          </p>
          {marketingLoaded && marketing.enabledDraft ? (
            <InlineFrequencyPicker model={marketing} />
          ) : null}
        </div>
      ) : null}

      {hasReminderDraft ? (
        <>
          <SettingsRow
            icon={PROFILE_ICONS.bellOff}
            iconTone="capability"
            title={QUIET_HOURS_TITLE}
            description={<span id={quietDescId}>{QUIET_HOURS_DESCRIPTION}</span>}
            trailing={
              <Switch
                size="ios"
                className="relative after:absolute after:inset-x-0 after:-inset-y-2"
                aria-label={QUIET_HOURS_TITLE}
                aria-describedby={quietDescId}
                checked={lifecycle.quietHoursDraft}
                disabled={anyBusy}
                onCheckedChange={(value) => lifecycle.edit({ quietHoursEnabled: value })}
              />
            }
          />
          {lifecycle.quietHoursDraft ? (
            <InlineQuietHoursTimeZonePicker model={lifecycle} />
          ) : null}
        </>
      ) : null}

      {marketingFailed ? (
        <div
          role="alert"
          data-testid="email-marketing-partial-error"
          className="mx-4 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/25 bg-destructive/5 px-3.5 py-2"
        >
          <span className="text-xs text-destructive">
            {marketing.error ?? "Product news preferences are temporarily unavailable."}
          </span>
          <Button
            type="button"
            variant="link"
            className="min-h-11 px-3 text-xs"
            aria-label="Retry product news preferences"
            onClick={() => void marketing.refresh()}
          >
            Retry
          </Button>
        </div>
      ) : null}

      {lifecycleFailed ? (
        <div
          role="alert"
          data-testid="email-lifecycle-partial-error"
          className="mx-4 mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-destructive/25 bg-destructive/5 px-3.5 py-2"
        >
          <span className="text-xs text-destructive">
            {lifecycle.error ?? "Reminder email preferences are temporarily unavailable."}
          </span>
          <Button
            type="button"
            variant="link"
            className="min-h-11 px-3 text-xs"
            aria-label="Retry reminder preferences"
            onClick={() => void lifecycle.refresh()}
          >
            Retry
          </Button>
        </div>
      ) : null}

      {hasAnyChanges || anyBusy ? (
        <div className="mx-4 mb-2 mt-1 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/20 bg-primary/5 px-3.5 py-2.5">
          <span className="text-xs font-medium text-foreground">
            {anyBusy
              ? "Saving email preferences..."
              : anyEmailDraft
                ? "Confirm to save your email preferences."
                : "Confirm to turn off optional email updates."}
          </span>
          <Button
            data-voice-control-id="one_email_updates_save"
            type="submit"
            size="sm"
            className="min-h-11 px-4 text-xs"
            disabled={anyBusy}
            aria-label="Save email preferences"
          >
            {anyBusy ? "Saving..." : "Save preferences"}
          </Button>
        </div>
      ) : null}

      <span role="status" className="sr-only">
        {showSavedStatus ? "Email preferences saved." : ""}
      </span>
    </form>
  );
}
