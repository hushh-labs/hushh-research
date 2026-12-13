"use client";

import { useCallback, useId, useMemo, useState } from "react";
import { SettingsRow } from "@/components/app-ui/settings-ui";
import { Bell, BellOff, Globe, Sparkle } from "@/components/icons";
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
import type { useLifecycleEmailPreference } from "./use-lifecycle-email-preference";

type LifecycleEmailModel = ReturnType<typeof useLifecycleEmailPreference>;

export const ACTION_REMINDERS_TITLE = "Action and request reminders";
export const ACTION_REMINDERS_DESCRIPTION =
  "Pending location, document, access, wallet, and advisor requests, Circle invites, and expiring calendar holds.";

export const NUDGES_AND_GUIDES_TITLE = "Post-visit and workflow nudges";
export const NUDGES_AND_GUIDES_DESCRIPTION =
  "Post-visit place rating prompts, ended check-in wrap-ups, unfinished workflow reminders, and subagent guides.";

export const QUIET_HOURS_TITLE = "Quiet hours";
export const QUIET_HOURS_DESCRIPTION =
  "Pause non-urgent reminder emails from 10:00 PM to 8:00 AM in your local time zone.";

function QuietHoursTimeZoneSelect({ model }: { model: LifecycleEmailModel }) {
  const [tzMenu, setTzMenu] = useState<{
    pathname: string;
    query: Record<string, string>;
  } | null>(null);
  const setTzOpen = useCallback((open: boolean) => {
    setTzMenu(
      open
        ? {
            pathname: window.location.pathname,
            query: Object.fromEntries(new URLSearchParams(window.location.search)),
          }
        : null,
    );
  }, []);
  useBackLayer(
    tzMenu?.pathname ?? "",
    tzMenu ? 100 : 0,
    () => {
      if (!tzMenu) return false;
      setTzMenu(null);
      return true;
    },
    tzMenu?.query,
  );

  const options = useMemo(
    () => buildTimeZoneOptions(model.timeZoneDraft),
    [model.timeZoneDraft],
  );
  const selectedTz = model.timeZoneDraft ?? options[0]?.value ?? "America/Los_Angeles";

  return (
    <SettingsRow
      icon={Globe}
      iconTone="capability"
      title={
        <Select
          value={selectedTz}
          disabled={model.busy}
          open={tzMenu !== null}
          onOpenChange={setTzOpen}
          onValueChange={(value) => model.edit({ timeZone: value })}
        >
          <SelectTrigger
            aria-label="Quiet hours time zone"
            className="min-h-11 w-full border-0 bg-transparent px-0 text-inherit shadow-none dark:bg-transparent"
          >
            <SelectValue placeholder="Choose your local time zone" />
          </SelectTrigger>
          <SelectContent align="end" position="popper">
            {options.map((item) => (
              <SelectItem key={item.value} value={item.value} className="min-h-11 py-2.5">
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      }
      description="Evaluated strictly in your selected local time zone."
    />
  );
}

export function LifecycleEmailPreferencePanel({ model }: { model: LifecycleEmailModel }) {
  const actionDescId = useId();
  const nudgesDescId = useId();
  const quietDescId = useId();

  if (!model.value) {
    return (
      <div className="min-h-[216px]">
        <SettingsRow
          icon={Bell}
          iconTone="capability"
          title={ACTION_REMINDERS_TITLE}
          description={
            <>
              <span>{ACTION_REMINDERS_DESCRIPTION}</span>
              {model.loading ? (
                <span role="status" className="block">
                  Loading reminder preferences...
                </span>
              ) : null}
              {model.error ? (
                <span role="alert" className="block">
                  {model.error}
                </span>
              ) : null}
            </>
          }
          trailing={
            !model.loading ? (
              <Button
                type="button"
                variant="link"
                className="min-h-11 px-2"
                aria-label="Retry reminder preferences"
                onClick={() => void model.refresh()}
              >
                Retry
              </Button>
            ) : null
          }
        />
      </div>
    );
  }

  return (
    <form
      aria-label="Reminder email preferences"
      onSubmit={(event) => {
        event.preventDefault();
        if (model.hasChanges) void model.save();
      }}
    >
      <SettingsRow
        icon={Bell}
        iconTone="capability"
        title={ACTION_REMINDERS_TITLE}
        description={
          <>
            <span id={actionDescId}>{ACTION_REMINDERS_DESCRIPTION}</span>
            {model.error ? (
              <span role="alert" className="block">
                {model.error}
              </span>
            ) : null}
          </>
        }
        trailing={
          <Switch
            size="ios"
            className="relative after:absolute after:inset-x-0 after:-inset-y-2"
            aria-label={ACTION_REMINDERS_TITLE}
            aria-describedby={actionDescId}
            checked={model.actionRemindersDraft}
            disabled={model.busy}
            onCheckedChange={(value) => model.edit({ actionRemindersEnabled: value })}
          />
        }
      />

      <SettingsRow
        icon={Sparkle}
        iconTone="capability"
        title={NUDGES_AND_GUIDES_TITLE}
        description={<span id={nudgesDescId}>{NUDGES_AND_GUIDES_DESCRIPTION}</span>}
        trailing={
          <Switch
            size="ios"
            className="relative after:absolute after:inset-x-0 after:-inset-y-2"
            aria-label={NUDGES_AND_GUIDES_TITLE}
            aria-describedby={nudgesDescId}
            checked={model.nudgesAndGuidesDraft}
            disabled={model.busy}
            onCheckedChange={(value) => model.edit({ nudgesAndGuidesEnabled: value })}
          />
        }
      />

      <SettingsRow
        icon={BellOff}
        iconTone="capability"
        title={QUIET_HOURS_TITLE}
        description={<span id={quietDescId}>{QUIET_HOURS_DESCRIPTION}</span>}
        trailing={
          <Switch
            size="ios"
            className="relative after:absolute after:inset-x-0 after:-inset-y-2"
            aria-label={QUIET_HOURS_TITLE}
            aria-describedby={quietDescId}
            checked={model.quietHoursDraft}
            disabled={model.busy}
            onCheckedChange={(value) => model.edit({ quietHoursEnabled: value })}
          />
        }
      />

      {model.quietHoursDraft ? <QuietHoursTimeZoneSelect model={model} /> : null}

      {model.hasChanges || model.busy ? (
        <div className="mx-4 mb-2 mt-1 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-primary/20 bg-primary/5 px-3.5 py-2.5">
          <span className="text-xs font-medium text-foreground">
            {model.busy
              ? "Saving reminder preferences..."
              : "Confirm to update your optional reminder email preferences."}
          </span>
          <Button
            type="submit"
            size="sm"
            className="min-h-9 px-4"
            disabled={model.busy}
            aria-label="Save reminder preferences"
          >
            {model.busy ? "Saving..." : "Save reminder preferences"}
          </Button>
        </div>
      ) : null}

      <span role="status" className="sr-only">
        {model.saved ? "Reminder preferences saved." : ""}
      </span>
    </form>
  );
}
