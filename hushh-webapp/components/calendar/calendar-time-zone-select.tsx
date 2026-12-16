"use client";

import { useMemo, useState } from "react";
import { calendarTimeZoneChoiceLabel, calendarTimeZoneChoiceLabelForWallTime, calendarTimeZoneChoices } from "@/lib/calendar/calendar-time-zone";
import {
  MorphyCombobox,
  type MorphyComboboxOption,
} from "@/lib/morphy-ux/ui/searchable-combobox";

/** Searchable combobox accessibility, with readable labels and exact IANA values. */
export function CalendarTimeZoneSelect({ value, at, date, time, onChange, disabled, className }: {
  value: string;
  at?: string | number;
  date?: string;
  time?: string;
  onChange: (zone: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const [focused, setFocused] = useState(false);
  const zones = useMemo(() => calendarTimeZoneChoices(value), [value]);
  const ordinaryLabels = useMemo(() => date && time ? null : zones.map(zone => calendarTimeZoneChoiceLabel(zone, at)), [zones, at, date, time]);
  const wallTimeLabels = useMemo(() => date && time && focused
    ? zones.map(zone => calendarTimeZoneChoiceLabelForWallTime(zone, date, time))
    : null, [zones, date, time, focused]);

  const options = useMemo<readonly MorphyComboboxOption[]>(
    () =>
      zones.map((zone, index) => ({
        value: zone,
        label:
          wallTimeLabels?.[index] ??
          (date && time
            ? zone === value
              ? calendarTimeZoneChoiceLabelForWallTime(zone, date, time)
              : zone.split("/").at(-1)?.replaceAll("_", " ") || zone
            : (ordinaryLabels?.[index] ?? zone)),
        keywords: `${zone} ${zone.replaceAll("/", " ").replaceAll("_", " ")}`,
      })),
    [zones, wallTimeLabels, date, time, value, ordinaryLabels],
  );

  return (
    <MorphyCombobox
      aria-label="Time zone"
      searchPlaceholder="Search time zone..."
      value={value}
      disabled={disabled}
      onOpenTrigger={() => setFocused(true)}
      onValueChange={onChange}
      options={options}
      className={className}
    />
  );
}
