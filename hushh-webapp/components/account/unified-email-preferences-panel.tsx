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
import styles from "./unified-email-preferences-panel.module.css";
import type { useLifecycleEmailPreference } from "./use-lifecycle-email-preference";
import type { useMarketingPreference } from "./use-marketing-preference";

type MarketingEmailModel = ReturnType<typeof useMarketingPreference>;
type LifecycleEmailModel = ReturnType<typeof useLifecycleEmailPreference>;

export const EMAIL_MASTER_TITLE = "Email updates";
export const EMAIL_EMBEDDED_MASTER_TITLE = "Allow email updates";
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
      ? "Loading email preferences"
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
      ? "Loading reminders"
      : "Reminders unavailable"
    : marketing.loading
      ? "Loading product news"
      : "Product news unavailable";

  if (active.length > 0) {
    return `${active.join(" · ")} · ${unavailableLabel}`;
  }

  const loadedOffLabel = lifecycleLoaded ? "Reminders off" : "Product news off";
  return `${loadedOffLabel} · ${unavailableLabel}`;
}

function InlineFrequencyPicker({
  model,
  onEdited,
}: {
  model: MarketingEmailModel;
  onEdited: () => void;
}) {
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
    <div className={cn(styles.controlRow, styles.insetDivider)}>
      <span className={styles.controlLabel}>Product news cadence</span>
      <Select
        value={model.frequencyDraft}
        open={menu !== null}
        onOpenChange={setMenuOpen}
        onValueChange={(value) => {
          onEdited();
          model.edit(model.enabledDraft, value as EmailFrequency);
        }}
      >
        <SelectTrigger
          aria-label="Email frequency"
          data-voice-control-id="one_email_updates_frequency"
          className={styles.selectTrigger}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end" position="popper">
          <SelectItem value="weekly" className={styles.selectItem}>
            Weekly digest
          </SelectItem>
          <SelectItem value="daily" className={styles.selectItem}>
            Daily tips
          </SelectItem>
          <SelectItem value="updates" className={styles.selectItem}>
            Product updates only
          </SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

function InlineQuietHoursTimeZonePicker({
  model,
  onEdited,
}: {
  model: LifecycleEmailModel;
  onEdited: () => void;
}) {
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
    <div className={cn(styles.controlRow, styles.insetDivider)}>
      <span className={styles.controlLabel}>Time zone</span>
      <Select
        value={selectedTz}
        open={menu !== null}
        onOpenChange={setMenuOpen}
        onValueChange={(value) => {
          onEdited();
          model.edit({ timeZone: value });
        }}
      >
        <SelectTrigger
          aria-label="Quiet hours time zone"
          className={styles.selectTrigger}
        >
          <SelectValue placeholder="Choose your local time zone" />
        </SelectTrigger>
        <SelectContent align="end" position="popper">
          {options.map((item) => (
            <SelectItem key={item.value} value={item.value} className={styles.selectItem}>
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
  onToggle: () => void;
}

function CategoryChip({
  label,
  ariaLabel,
  selected,
  onToggle,
}: CategoryChipProps) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      aria-pressed={selected}
      onClick={onToggle}
      className={styles.chip}
    >
      <span className={cn(styles.chipPill, selected && styles.chipPillSelected)}>
        {selected ? <Check className={styles.chipCheck} aria-hidden="true" /> : null}
        <span>{label}</span>
      </span>
    </button>
  );
}

/**
 * Streamlined Profile Email Preferences panel (#10554).
 *
 * Enforces a strict maximum of 2 switches at any time and degrades per endpoint:
 * - Default (OFF): 1 master switch ("Email updates" / "Allow email updates" inside disclosure).
 * - Enabled (ON): master switch + 3 compact accent-tinted category chips
 *   (Action reminders, Follow-ups & guides, Product news) + flat inline cadence picker
 *   (only when Product news is selected) + optional 2nd switch ("Quiet hours",
 *   only when reminders are active) + flat inline time zone row + 1 unified Save footer.
 * - Partial outage: whichever endpoint loaded stays fully interactive while the
 *   unavailable endpoint exposes an inline Retry control without falsely reporting "Off".
 */
export function UnifiedEmailPreferencesPanel({
  marketing,
  lifecycle,
  embeddedInDisclosure = false,
}: {
  marketing: MarketingEmailModel;
  lifecycle: LifecycleEmailModel;
  /** True when mounted inside Profile's collapsible "Email updates" disclosure card,
   *  eliminating the duplicate header/icon/summary row and aligning inner rows cleanly. */
  embeddedInDisclosure?: boolean;
}) {
  const masterLabelId = useId();
  const masterSwitchId = useId();
  const masterDescId = useId();
  const quietLabelId = useId();
  const quietSwitchId = useId();
  const quietDescId = useId();
  const [lastSaveSucceeded, setLastSaveSucceeded] = useState(false);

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
    const retryButton = !anyLoading ? (
      <Button
        data-voice-control-id="one_email_updates_retry"
        type="button"
        variant="link"
        className={cn("min-h-11 px-3", styles.retryLink)}
        aria-label="Retry email preferences"
        onClick={() => {
          if (!marketingLoaded) void marketing.refresh();
          if (!lifecycleLoaded) void lifecycle.refresh();
        }}
      >
        Retry
      </Button>
    ) : null;

    if (embeddedInDisclosure) {
      return (
        <div className={styles.panel}>
          <div className={styles.row}>
            <div className={styles.rowCopy}>
              <span className={styles.rowTitle}>
                {anyLoading ? "Loading preferences" : "Preferences unavailable"}
              </span>
              {anyLoading ? (
                <span role="status" className={styles.rowDescription}>
                  Loading email preferences
                </span>
              ) : (
                <span
                  role={errorMessage ? "alert" : undefined}
                  className={errorMessage ? styles.rowError : styles.rowDescription}
                >
                  {errorMessage || EMAIL_UNAVAILABLE_SUMMARY}
                </span>
              )}
            </div>
            {retryButton ? <div className={styles.rowTrailing}>{retryButton}</div> : null}
          </div>
        </div>
      );
    }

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
                Loading email preferences
              </span>
            ) : null}
            {errorMessage && !anyLoading ? (
              <span role="alert" className="block text-destructive">
                {errorMessage}
              </span>
            ) : null}
          </>
        }
        trailing={retryButton}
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

  const clearSavedState = () => setLastSaveSucceeded(false);

  const handleMasterToggle = (checked: boolean) => {
    clearSavedState();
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
    clearSavedState();
    const nextAction = !lifecycle.actionRemindersDraft;
    const stillHasReminders = nextAction || lifecycle.nudgesAndGuidesDraft;
    lifecycle.edit({
      actionRemindersEnabled: nextAction,
      ...(stillHasReminders ? {} : { quietHoursEnabled: false }),
    });
  };

  const handleToggleNudges = () => {
    if (!lifecycleLoaded) return;
    clearSavedState();
    const nextNudges = !lifecycle.nudgesAndGuidesDraft;
    const stillHasReminders = lifecycle.actionRemindersDraft || nextNudges;
    lifecycle.edit({
      nudgesAndGuidesEnabled: nextNudges,
      ...(stillHasReminders ? {} : { quietHoursEnabled: false }),
    });
  };

  const handleToggleProductNews = () => {
    if (!marketingLoaded) return;
    clearSavedState();
    marketing.edit(!marketing.enabledDraft, marketing.frequencyDraft);
  };

  const handleSave = async () => {
    if (!hasAnyChanges || anyBusy) return;
    setLastSaveSucceeded(false);
    const ops: Array<Promise<boolean>> = [];
    if (marketingLoaded && marketing.hasChanges) {
      ops.push(marketing.save(marketing.enabledDraft, marketing.frequencyToSave));
    }
    if (lifecycleLoaded && lifecycle.hasChanges) {
      ops.push(lifecycle.save());
    }
    if (ops.length === 0) return;
    const outcomes = await Promise.all(ops);
    setLastSaveSucceeded(outcomes.every(Boolean));
  };

  // Announce success only when every submitted write succeeded, no endpoint is
  // in an error/unavailable state, and no newer mid-flight draft remains unsaved.
  const showSavedStatus =
    lastSaveSucceeded &&
    !activeSaveError &&
    !hasAnyChanges &&
    !anyBusy;

  const embeddedMasterDescription = anyEmailDraft
    ? "Choose what One can send. Unsubscribe anytime."
    : "Security and sign-in emails always deliver.";

  const masterSwitch = (
    <Switch
      id={embeddedInDisclosure ? masterSwitchId : undefined}
      size="ios"
      className="relative after:absolute after:inset-x-0 after:-inset-y-2"
      data-voice-control-id="one_email_updates_enabled"
      aria-label={embeddedInDisclosure ? undefined : EMAIL_MASTER_TITLE}
      aria-labelledby={embeddedInDisclosure ? masterLabelId : undefined}
      aria-describedby={masterDescId}
      checked={anyEmailDraft}
      onCheckedChange={handleMasterToggle}
    />
  );

  const quietHoursSwitch = (
    <Switch
      id={embeddedInDisclosure ? quietSwitchId : undefined}
      size="ios"
      className="relative after:absolute after:inset-x-0 after:-inset-y-2"
      aria-label={embeddedInDisclosure ? undefined : QUIET_HOURS_TITLE}
      aria-labelledby={embeddedInDisclosure ? quietLabelId : undefined}
      aria-describedby={quietDescId}
      checked={lifecycle.quietHoursDraft}
      onCheckedChange={(value) => {
        clearSavedState();
        lifecycle.edit({ quietHoursEnabled: value });
      }}
    />
  );

  return (
    <form
      aria-label="Email preferences"
      data-testid="unified-email-preferences-panel"
      className={styles.panel}
      onSubmit={(event) => {
        event.preventDefault();
        void handleSave();
      }}
    >
      {embeddedInDisclosure ? (
        <div className={styles.row}>
          <div className={styles.rowCopy}>
            <label
              id={masterLabelId}
              htmlFor={masterSwitchId}
              className={styles.rowTitle}
            >
              {EMAIL_EMBEDDED_MASTER_TITLE}
            </label>
            <span id={masterDescId} className={styles.rowDescription}>
              {embeddedMasterDescription}
            </span>
            {activeSaveError ? (
              <span role="alert" className={styles.rowError}>
                {activeSaveError}
              </span>
            ) : null}
          </div>
          <div className={styles.rowTrailing}>{masterSwitch}</div>
        </div>
      ) : (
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
          trailing={masterSwitch}
        />
      )}

      {anyEmailDraft ? (
        <>
          <div
            data-testid="email-category-chips"
            className={cn(styles.section, styles.insetDivider)}
          >
            <span className={styles.sectionLabel}>Include</span>
            <div className={styles.chipGroup} role="group" aria-label="Email categories">
              {lifecycleLoaded ? (
                <>
                  <CategoryChip
                    label="Action reminders"
                    ariaLabel={ACTION_REMINDERS_TITLE}
                    selected={lifecycle.actionRemindersDraft}
                    onToggle={handleToggleActionReminders}
                  />
                  <CategoryChip
                    label="Follow-ups & guides"
                    ariaLabel={NUDGES_AND_GUIDES_TITLE}
                    selected={lifecycle.nudgesAndGuidesDraft}
                    onToggle={handleToggleNudges}
                  />
                </>
              ) : null}
              {marketingLoaded ? (
                <CategoryChip
                  label="Product news"
                  ariaLabel={PRODUCT_UPDATES_TITLE}
                  selected={marketing.enabledDraft}
                  onToggle={handleToggleProductNews}
                />
              ) : null}
            </div>
            {!embeddedInDisclosure ? (
              <p className={styles.helperCopy}>
                Pending requests, optional check-in follow-ups, or release news. Unsubscribe
                anytime.
              </p>
            ) : null}
          </div>
          {marketingLoaded && marketing.enabledDraft ? (
            <InlineFrequencyPicker model={marketing} onEdited={clearSavedState} />
          ) : null}
        </>
      ) : null}

      {hasReminderDraft ? (
        <>
          {embeddedInDisclosure ? (
            <div className={cn(styles.row, styles.insetDivider)}>
              <div className={styles.rowCopy}>
                <label
                  id={quietLabelId}
                  htmlFor={quietSwitchId}
                  className={styles.rowTitle}
                >
                  {QUIET_HOURS_TITLE}
                </label>
                <span id={quietDescId} className={styles.rowDescription}>
                  {QUIET_HOURS_DESCRIPTION}
                </span>
              </div>
              <div className={styles.rowTrailing}>{quietHoursSwitch}</div>
            </div>
          ) : (
            <SettingsRow
              icon={PROFILE_ICONS.bellOff}
              iconTone="capability"
              title={QUIET_HOURS_TITLE}
              description={<span id={quietDescId}>{QUIET_HOURS_DESCRIPTION}</span>}
              trailing={quietHoursSwitch}
            />
          )}
          {lifecycle.quietHoursDraft ? (
            <InlineQuietHoursTimeZonePicker model={lifecycle} onEdited={clearSavedState} />
          ) : null}
        </>
      ) : null}

      {marketingFailed ? (
        <div
          role="alert"
          data-testid="email-marketing-partial-error"
          className={cn(styles.alertRow, styles.insetDivider)}
        >
          <span className={styles.rowError}>
            {marketing.error ?? "Product news preferences are temporarily unavailable."}
          </span>
          <Button
            type="button"
            variant="link"
            className={cn("min-h-11", styles.retryLink)}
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
          className={cn(styles.alertRow, styles.insetDivider)}
        >
          <span className={styles.rowError}>
            {lifecycle.error ?? "Reminder email preferences are temporarily unavailable."}
          </span>
          <Button
            type="button"
            variant="link"
            className={cn("min-h-11", styles.retryLink)}
            aria-label="Retry reminder preferences"
            onClick={() => void lifecycle.refresh()}
          >
            Retry
          </Button>
        </div>
      ) : null}

      {hasAnyChanges || anyBusy ? (
        <div className={cn(styles.saveRow, styles.insetDivider)}>
          <span className={styles.rowDescription}>
            {anyBusy
              ? "Saving email preferences"
              : anyEmailDraft
                ? "Unsaved changes"
                : "Turn off optional email updates?"}
          </span>
          <Button
            data-voice-control-id="one_email_updates_save"
            type="submit"
            size="sm"
            className={styles.saveButton}
            disabled={anyBusy}
            aria-label="Save email preferences"
          >
            {anyBusy ? "Saving" : "Save"}
          </Button>
        </div>
      ) : null}

      <span role="status" className="sr-only">
        {showSavedStatus ? "Email preferences saved." : ""}
      </span>
    </form>
  );
}
