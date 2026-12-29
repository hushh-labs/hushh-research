"use client";

import { useCallback, useEffect, useId, useState } from "react";

import { Minus, Plus } from "@/components/icons";
import { cn } from "@/lib/utils";
import { DURATION_SELECTED_OPTION_CLASSNAME } from "./duration-option-styles";

export type DurationRung = { value: string; label: string };

/**
 * The duration ladder.
 *
 * A two-column scroll wheel is the right control for an arbitrary timer and
 * the wrong one for this: almost every share is one of five lengths, and the
 * wheel charged 200px of screen plus two coordinated drags to reach any of
 * them. The rungs are always visible, one tap each; the wheel is still here
 * for anything in between, behind `Custom`, where it costs nothing until
 * somebody asks for it.
 *
 * Rungs run from the 15-minute product floor (also the backend's floor —
 * `MIN_DURATION_HOURS = 0.25`) to a compact upper choice. Anything between
 * or beyond these common picks belongs behind `Custom`, where it is still one
 * deliberate tap away without making the default state read like a settings
 * panel.
 *
 * "Today" is deliberately absent. Its length is unreadable from its label —
 * 15 hours at 9am, 4 hours at 8pm — and it cannot survive the wheel at all:
 * `Number("today")` is NaN, so the wheel resolves it to 15 minutes and
 * writes "0.25" straight back over it.
 */
export const SHARE_DURATION_LADDER: DurationRung[] = [
  { value: "0.25", label: "15 min" },
  { value: "1", label: "1 hour" },
];

/**
 * Asking someone else for their location.
 *
 * Three rungs plus `Custom`, which the picker appends -- four cells, two rows
 * of two on a phone. It was five rungs plus Custom, and six cells is where a
 * ladder stops being a row of choices and starts being a keypad: the screen it
 * sits on also carries four Reason chips, a recipient rail and two stacked
 * actions, so the duration question alone was three rows of the card.
 *
 * The three that stay are the ones an ask is actually made in -- "where are
 * you now" (15 min), the default hour, and an afternoon (2 hours). 4 and 8
 * hours did not disappear: `Custom` reaches any value the backend accepts, and
 * a cell that is one deliberate tap away is not a feature removed.
 *
 * This is `FULL_DURATION_LADDER` renamed, not a second constant beside it.
 * That name was already only half true -- issue #6228 moved the live-share
 * editor onto {@link CHANGE_TIME_DURATION_LADDER}, leaving "full" describing
 * one lane -- and once trimmed it would have been the SHORTEST ladder in the
 * file while still calling itself the fullest.
 */
export const REQUEST_DURATION_LADDER: DurationRung[] = [
  { value: "0.25", label: "15 min" },
  { value: "1", label: "1 hour" },
  { value: "2", label: "2 hours" },
];

/**
 * The "Change time" ladder — the live-share end-time editor that opens from
 * the running-share card.
 *
 * Four common lengths plus the open-ended rung, and nothing else: no `8 hours`
 * and no `Custom` wheel. Changing a share that is already running is a quick
 * decision, and the sixth near-identical choice plus a two-drag scroll wheel
 * made the panel read like a settings screen sitting under the live clock.
 * Anything between these lengths is still reachable by stopping the share and
 * starting a new one.
 */
export const CHANGE_TIME_DURATION_LADDER: DurationRung[] = [
  { value: "0.25", label: "15 min" },
  { value: "1", label: "1 hour" },
  { value: "2", label: "2 hours" },
  { value: "4", label: "4 hours" },
];

export const SHARE_DURATION_UNTIL_STOP_VALUE = "until_stopped";

/** What `Custom` opens on when it is reached from the open-ended rung. */
const CUSTOM_SEED_VALUE = "1";

/**
 * Rows the on-demand wheel shows. 3, not the standalone 5: this panel opens
 * on a screen that was already too tall, and 5 rows is 200px. Must stay odd
 * — see the `pad` note in duration-wheel-picker's WheelColumn.
 */
export const DURATION_CUSTOM_VISIBLE_ROWS = 3;

/*
 * Exported so e2e/one-location-duration-ladder.layout.spec.ts measures the
 * SAME class strings this component ships, rather than a hand-copied harness
 * that can drift away from it.
 *
 * `min-h-11` (44px), not the `h-9` (36px) the surrounding chips use: 44pt is
 * Apple's minimum tap target and most of this app's users are on iPhone. A
 * raw <button>, not the morphy Button — that component's `size.default`
 * carries `min-h-[50px]` (a different tailwind-merge group from `h-*`, so it
 * survives every override) and `.ui-text-button-label`, which sets
 * `font-size: 17px !important`. At 17px "Until I stop" does not fit a compact
 * iPhone cell, and the grid reflows on exactly the phones that matter.
 *
 * From `sm` up the same cells stop being a grid and become a wrapping row of
 * content-width chips. A fixed grid stretches: inside the 880px Location
 * shell each cell reached 258px, and inside the wider Share card 440px —
 * slabs instead of choices. As
 * chips the whole ladder is one 44px row. Phones keep the grid, because ragged
 * wrapping at 320px is worse than a tidy two-column block and that layout is
 * already measured by e2e/one-location-duration-ladder.layout.spec.ts.
 */
export const DURATION_GRID_CLASS =
  "grid grid-cols-2 gap-2 sm:flex sm:flex-wrap";
/** Fill the phone card; keep a compact, left-aligned two-column group on desktop. */
export const DURATION_COMPACT_GRID_CLASS =
  "grid w-full grid-cols-2 gap-2 sm:max-w-[280px]";
/** Two-column duration options for Share Step 2. */
export const DURATION_STACKED_GRID_CLASS = "grid w-full grid-cols-2 gap-2";
export const DURATION_SINGLE_ROW_GRID_CLASS =
  "grid w-full grid-cols-2 gap-2 sm:grid-cols-4";
export const DURATION_CELL_CLASS =
  "flex min-h-11 items-center justify-center whitespace-nowrap rounded-[14px] border px-2 text-center text-[15px] font-semibold leading-5 transition-colors touch-manipulation sm:px-4";
export const DURATION_COMPACT_CELL_CLASS = "rounded-full px-3";
export const DURATION_CELL_OFF_CLASS =
  "border-[color:var(--app-separator)] bg-[color:var(--app-secondary-surface)] text-[color:var(--app-label)] hover:border-[color:var(--app-accent-ring)] hover:bg-[color:var(--app-neutral-fill-strong)]";
export const DURATION_CELL_ON_CLASS =
  DURATION_SELECTED_OPTION_CLASSNAME;

/**
 * "2h 45m" / "1h" / "45m" — six glyphs at most, so a live custom value still
 * fits the 80px cell at 320px.
 */
export function compactDurationLabel(value: string): string {
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) return "Custom";
  const totalMinutes = Math.round(hours * 60);
  const wholeHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (!wholeHours) return `${minutes}m`;
  if (!minutes) return `${wholeHours}h`;
  return `${wholeHours}h ${minutes}m`;
}

export function DurationPresetPicker({
  value,
  onChange,
  rungs = SHARE_DURATION_LADDER,
  untilStopValue = SHARE_DURATION_UNTIL_STOP_VALUE,
  allowUntilStop = true,
  allowCustom = true,
  centered = false,
  compact = false,
  stacked = false,
  singleRow = false,
  labelledBy,
  activeClassName,
}: {
  value: string;
  onChange: (next: string) => void;
  rungs?: DurationRung[];
  untilStopValue?: string;
  /**
   * False on the Request screen. "Until I stop" is a decision about your own
   * location; there is no such thing as asking to see someone else's until
   * THEY stop — the backend has no open-ended mode on that lane, and the
   * `durationHours` state this screen writes is shared with the public-link
   * and circle-invite lanes, which do `Number(value)` on it. Emitting a
   * non-numeric sentinel into it would send NaN to a `gt=0` field.
   */
  allowUntilStop?: boolean;
  /**
   * False drops the `Custom` cell and the scroll wheel behind it entirely, for
   * lanes where the timed rungs plus the open-ended row are the whole choice
   * (the live-share "New time" editor — see issue #6228). An off-grid incoming
   * value simply leaves no rung pressed; the read-back hint still states it.
   */
  allowCustom?: boolean;
  /**
   * From `sm` up, centre the wrapping chip row inside its container rather than
   * letting it start at the far left, and on the phone grid let the open-ended
   * row span both columns so it does not sit alone in the left cell. Used by
   * the "Change time" editor, whose container is much wider than the ladder.
   */
  centered?: boolean;
  /**
   * Keeps the four confirmation choices in a centred, bounded 2x2 group
   * instead of stretching them across the full card width.
   */
  compact?: boolean;
  /** Stacks the duration choices vertically instead of a 2x2 grid. */
  stacked?: boolean;
  /** Places all four duration choices on one horizontal row from `sm` up. */
  singleRow?: boolean;
  labelledBy?: string;
  activeClassName?: string;
}) {
  const selectedClassName = activeClassName ?? DURATION_CELL_ON_CLASS;
  const isUntilStop = allowUntilStop && value === untilStopValue;
  const isCustomValue =
    !isUntilStop && !rungs.some((rung) => rung.value === value);

  // Seeded from the incoming value, so an edit that arrives on 2h47m opens
  // showing 2h47m instead of a preset it never chose. Never opens when the
  // wheel is disabled — there is no cell to close it from.
  const [wheelOpen, setWheelOpen] = useState(allowCustom && isCustomValue);
  // The wheel has no row for the open-ended value, so remember the last real
  // number to hand it if Custom is opened from that rung. State, not a ref:
  // a ref written during render is what `react-hooks/refs` forbids, and this
  // one really is render-relevant — it decides what the wheel shows.
  const [lastTimed, setLastTimed] = useState(
    isUntilStop ? CUSTOM_SEED_VALUE : value,
  );
  useEffect(() => {
    if (!isUntilStop) setLastTimed(value);
  }, [isUntilStop, value]);

  const [maxLimitNotice, setMaxLimitNotice] = useState(false);
  const pickRung = useCallback(
    (next: string) => {
      setWheelOpen(false);
      setMaxLimitNotice(false);
      onChange(next);
    },
    [onChange],
  );

  const openCustom = useCallback(() => {
    if (isUntilStop) onChange(lastTimed);
    setWheelOpen(true);
  }, [isUntilStop, lastTimed, onChange]);

  const customPressed = wheelOpen || isCustomValue;
  const hoursId = useId();
  const minutesId = useId();
  const rawHours = Number(isUntilStop ? lastTimed : value);
  const clampedHours = Number.isFinite(rawHours)
    ? Math.min(24, Math.max(0.25, rawHours))
    : 1;
  const totalMinutes = Math.round(clampedHours * 60);
  const wholeHours = Math.min(24, Math.floor(totalMinutes / 60));
  const wholeMinutes = wholeHours >= 24 ? 0 : totalMinutes % 60;

  const [focusedField, setFocusedField] = useState<"hours" | "minutes" | null>(
    null,
  );
  const [hoursDraft, setHoursDraft] = useState(String(wholeHours));
  const [minutesDraft, setMinutesDraft] = useState(
    String(wholeMinutes).padStart(2, "0"),
  );
  useEffect(() => {
    if (focusedField !== "hours") setHoursDraft(String(wholeHours));
    if (focusedField !== "minutes") {
      setMinutesDraft(String(wholeMinutes).padStart(2, "0"));
    }
  }, [focusedField, wholeHours, wholeMinutes]);

  const emitIfValid = (nextHoursRaw: string, nextMinutesRaw: string) => {
    const h = nextHoursRaw === "" ? 0 : Number(nextHoursRaw);
    const m = nextMinutesRaw === "" ? 0 : Number(nextMinutesRaw);
    const total = h * 60 + m;
    if (total > 1440) {
      setMaxLimitNotice(true);
      return;
    }
    setMaxLimitNotice(false);
    if (m <= 59 && total >= 15) {
      onChange(String(Number((total / 60).toFixed(4))));
    }
  };
  const handleHoursChange = (raw: string) => {
    const digits = raw.replace(/\D/g, "").slice(0, 2);
    setHoursDraft(digits);
    emitIfValid(digits, minutesDraft);
  };
  const handleMinutesChange = (raw: string) => {
    const digits = raw.replace(/\D/g, "").slice(0, 2);
    setMinutesDraft(digits);
    emitIfValid(hoursDraft, digits);
  };
  const commitCustomDraft = () => {
    const h = hoursDraft === "" ? 0 : Number(hoursDraft);
    const m = minutesDraft === "" ? 0 : Number(minutesDraft);
    const rawTotal = h * 60 + m;
    setMaxLimitNotice(rawTotal > 1440);
    const clampedTotal = Math.min(1440, Math.max(15, rawTotal));
    const clampedH = Math.floor(clampedTotal / 60);
    const clampedM = clampedTotal % 60;
    setFocusedField(null);
    setHoursDraft(String(clampedH));
    setMinutesDraft(String(clampedM).padStart(2, "0"));
    onChange(String(Number((clampedTotal / 60).toFixed(4))));
  };
  const stepHours = (delta: number) => {
    const h = hoursDraft === "" ? wholeHours : Number(hoursDraft);
    const m = minutesDraft === "" ? wholeMinutes : Number(minutesDraft);
    const attemptedTotal = (h + delta) * 60 + m;
    setMaxLimitNotice(attemptedTotal > 1440);
    const clampedTotal = Math.min(1440, Math.max(15, attemptedTotal));
    const clampedH = Math.floor(clampedTotal / 60);
    const clampedM = clampedTotal % 60;
    setHoursDraft(String(clampedH));
    setMinutesDraft(String(clampedM).padStart(2, "0"));
    onChange(String(Number((clampedTotal / 60).toFixed(4))));
  };
  const stepMinutes = (delta: number) => {
    const h = hoursDraft === "" ? wholeHours : Number(hoursDraft);
    const m = minutesDraft === "" ? wholeMinutes : Number(minutesDraft);
    const attemptedTotal = h * 60 + m + delta;
    setMaxLimitNotice(attemptedTotal > 1440);
    const clampedTotal = Math.min(1440, Math.max(15, attemptedTotal));
    const clampedH = Math.floor(clampedTotal / 60);
    const clampedM = clampedTotal % 60;
    setHoursDraft(String(clampedH));
    setMinutesDraft(String(clampedM).padStart(2, "0"));
    onChange(String(Number((clampedTotal / 60).toFixed(4))));
  };
  const currentHours = hoursDraft === "" ? wholeHours : Number(hoursDraft);
  const currentMinutes =
    minutesDraft === "" ? wholeMinutes : Number(minutesDraft);
  const currentTotal = currentHours * 60 + currentMinutes;

  return (
    <div role="group" aria-labelledby={labelledBy} className="space-y-2">
      <div
        className={cn(
          singleRow
            ? DURATION_SINGLE_ROW_GRID_CLASS
            : stacked
              ? DURATION_STACKED_GRID_CLASS
              : compact
                ? DURATION_COMPACT_GRID_CLASS
                : DURATION_GRID_CLASS,
          centered && !compact && !stacked && !singleRow && "sm:justify-center",
        )}
      >
        {rungs.map((rung) => {
          const active = !wheelOpen && value === rung.value;
          return (
            <button
              data-connect-role="duration-option"
              data-selected={active}
              key={rung.value}
              type="button"
              aria-pressed={active}
              onClick={() => pickRung(rung.value)}
              className={cn(
                DURATION_CELL_CLASS,
                compact && DURATION_COMPACT_CELL_CLASS,
                active ? selectedClassName : DURATION_CELL_OFF_CLASS,
              )}
            >
              {rung.label}
            </button>
          );
        })}
        {allowCustom ? (
          <button
            data-connect-role="duration-option"
            data-selected={customPressed}
            type="button"
            aria-pressed={customPressed}
            aria-expanded={wheelOpen}
            onClick={() => (wheelOpen ? setWheelOpen(false) : openCustom())}
            className={cn(
              DURATION_CELL_CLASS,
              compact && DURATION_COMPACT_CELL_CLASS,
              customPressed ? selectedClassName : DURATION_CELL_OFF_CLASS,
            )}
          >
            {isCustomValue ? compactDurationLabel(value) : "Custom"}
          </button>
        ) : null}

        {/* The open-ended rung. Same height, border and radius as every cell
            beside it: it is the longest duration on the ladder, not a switch
            that greys out the control it sits under.

            It sits INSIDE the ladder, not under it, and shares the same
            two-by-two mobile grid as the timed choices. From `sm` up the
            ladder is a wrapping chip row, where it is simply the last chip.

            `centered` gives it both columns of the phone grid, so with an even
            number of timed rungs beside it, it is a full-width row rather than
            a lone chip in the left cell. */}
        {allowUntilStop ? (
          <button
            data-connect-role="duration-option"
            data-selected={isUntilStop}
            type="button"
            aria-pressed={isUntilStop}
            onClick={() => pickRung(untilStopValue)}
            className={cn(
              DURATION_CELL_CLASS,
              compact && DURATION_COMPACT_CELL_CLASS,
              centered && "col-span-2 sm:col-span-1",
              isUntilStop ? selectedClassName : DURATION_CELL_OFF_CLASS,
            )}
          >
            Until I stop
          </button>
        ) : null}
      </div>

      {wheelOpen ? (
        <div className="space-y-1.5 pt-1">
          <fieldset className="m-0 flex flex-wrap items-end gap-3 border-0 p-0">
          <legend className="sr-only">Custom duration</legend>
          <div className="flex flex-col">
            <label
              htmlFor={hoursId}
              className="mb-1 text-[12px] font-medium text-[color:var(--app-secondary-label)]"
            >
              Hours
            </label>
            <div className="flex h-11 min-h-11 items-center gap-0.5 rounded-[14px] border border-[color:var(--app-accent-border)] bg-[color:var(--app-primary-surface)] px-0 transition-colors focus-within:border-[color:var(--app-accent)] focus-within:ring-2 focus-within:ring-[color:var(--app-accent-ring)]">
              <button
                type="button"
                aria-label="Decrease hours"
                disabled={currentHours <= 0 || currentTotal <= 15}
                onClick={() => stepHours(-1)}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[color:var(--app-accent)] transition-colors hover:bg-[color:var(--app-accent-tint)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <Minus className="h-4 w-4" aria-hidden="true" />
              </button>
              <input
                id={hoursId}
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={2}
                placeholder="0"
                value={hoursDraft}
                onFocus={(event) => {
                  setFocusedField("hours");
                  event.currentTarget.select();
                }}
                onChange={(event) => handleHoursChange(event.target.value)}
                onBlur={commitCustomDraft}
                className="w-11 bg-transparent text-center text-[16px] font-semibold tabular-nums text-[color:var(--app-label)] outline-none placeholder:text-muted-foreground/50 selection:bg-[color:var(--app-accent)] selection:text-[color:var(--app-accent-fg)]"
              />
              <button
                type="button"
                aria-label="Increase hours"
                onClick={() => stepHours(1)}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[color:var(--app-accent)] transition-colors hover:bg-[color:var(--app-accent-tint)]"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </div>
          <span
            aria-hidden="true"
            className="pb-2.5 text-[16px] font-bold text-[color:var(--app-secondary-label)]"
          >
            :
          </span>
          <div className="flex flex-col">
            <label
              htmlFor={minutesId}
              className="mb-1 text-[12px] font-medium text-[color:var(--app-secondary-label)]"
            >
              Minutes
            </label>
            <div className="flex h-11 min-h-11 items-center gap-0.5 rounded-[14px] border border-[color:var(--app-accent-border)] bg-[color:var(--app-primary-surface)] px-0 transition-colors focus-within:border-[color:var(--app-accent)] focus-within:ring-2 focus-within:ring-[color:var(--app-accent-ring)]">
              <button
                type="button"
                aria-label="Decrease minutes"
                disabled={currentTotal <= 15}
                onClick={() => stepMinutes(-15)}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[color:var(--app-accent)] transition-colors hover:bg-[color:var(--app-accent-tint)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <Minus className="h-4 w-4" aria-hidden="true" />
              </button>
              <input
                id={minutesId}
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={2}
                placeholder="00"
                value={minutesDraft}
                onFocus={(event) => {
                  setFocusedField("minutes");
                  event.currentTarget.select();
                }}
                onChange={(event) => handleMinutesChange(event.target.value)}
                onBlur={commitCustomDraft}
                className="w-11 bg-transparent text-center text-[16px] font-semibold tabular-nums text-[color:var(--app-label)] outline-none placeholder:text-muted-foreground/50 selection:bg-[color:var(--app-accent)] selection:text-[color:var(--app-accent-fg)]"
              />
              <button
                type="button"
                aria-label="Increase minutes"
                onClick={() => stepMinutes(15)}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[color:var(--app-accent)] transition-colors hover:bg-[color:var(--app-accent-tint)]"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </div>
          </fieldset>
          {maxLimitNotice ? (
            <p
              role="status"
              className="px-1 text-[12px] font-medium text-[color:var(--app-secondary-label)]"
            >
              Maximum duration is 24 hours.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
