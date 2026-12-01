"use client"

import * as React from "react"
import {
  addDays,
  addMonths,
  endOfMonth,
  endOfWeek,
  format,
  isAfter,
  isBefore,
  isSameDay,
  isSameMonth,
  startOfMonth,
  startOfWeek,
  subMonths,
} from "date-fns"

import { ChevronLeftIcon, ChevronRightIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

export interface DateRangeValue {
  from?: Date
  to?: Date
}

export type CalendarProps = {
  className?: string
  mode?: "single" | "range"
  selected?: Date | DateRangeValue
  onSelect?: (value: Date | DateRangeValue | undefined) => void
  defaultMonth?: Date
  disabled?: (date: Date) => boolean
  "aria-label"?: string
}

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"] as const

function isDateRange(value: Date | DateRangeValue | undefined): value is DateRangeValue {
  return Boolean(value && !(value instanceof Date) && typeof value === "object")
}

function Calendar({
  className,
  mode = "single",
  selected,
  onSelect,
  defaultMonth,
  disabled,
  "aria-label": ariaLabel = "Calendar",
}: CalendarProps) {
  const initialMonth = React.useMemo(() => {
    if (defaultMonth) return startOfMonth(defaultMonth)
    if (selected instanceof Date) return startOfMonth(selected)
    if (isDateRange(selected) && selected.from) return startOfMonth(selected.from)
    return startOfMonth(new Date())
  }, [defaultMonth, selected])

  const [month, setMonth] = React.useState<Date>(initialMonth)

  const days = React.useMemo(() => {
    const start = startOfWeek(startOfMonth(month))
    const end = endOfWeek(endOfMonth(month))
    const result: Date[] = []
    let cursor = start
    while (!isAfter(cursor, end)) {
      result.push(cursor)
      cursor = addDays(cursor, 1)
    }
    return result
  }, [month])

  const handleSelectDay = (day: Date) => {
    if (disabled?.(day)) return
    if (mode === "single") {
      onSelect?.(day)
      return
    }
    const current = isDateRange(selected) ? selected : undefined
    if (!current?.from || (current.from && current.to)) {
      onSelect?.({ from: day, to: undefined })
      return
    }
    if (isBefore(day, current.from)) {
      onSelect?.({ from: day, to: current.from })
      return
    }
    onSelect?.({ from: current.from, to: day })
  }

  return (
    <div
      data-slot="calendar"
      role="application"
      aria-label={ariaLabel}
      className={cn("w-fit select-none p-3", className)}
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Previous month"
          onClick={() => setMonth((current) => subMonths(current, 1))}
        >
          <ChevronLeftIcon className="size-4" />
        </Button>
        <div
          data-slot="calendar-caption"
          className="text-sm font-medium text-foreground"
        >
          {format(month, "MMMM yyyy")}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Next month"
          onClick={() => setMonth((current) => addMonths(current, 1))}
        >
          <ChevronRightIcon className="size-4" />
        </Button>
      </div>

      <div className="grid grid-cols-7 gap-1 text-center">
        {WEEKDAYS.map((weekday) => (
          <div
            key={weekday}
            className="flex h-8 w-8 items-center justify-center text-[11px] font-medium text-muted-foreground"
          >
            {weekday}
          </div>
        ))}
        {days.map((day) => {
          const outside = !isSameMonth(day, month)
          const isDayDisabled = Boolean(disabled?.(day))
          const isSingleSelected =
            mode === "single" && selected instanceof Date && isSameDay(day, selected)
          const range = mode === "range" && isDateRange(selected) ? selected : undefined
          const isRangeStart = Boolean(range?.from && isSameDay(day, range.from))
          const isRangeEnd = Boolean(range?.to && isSameDay(day, range.to))
          const isInRange = Boolean(
            range?.from &&
              range?.to &&
              isAfter(day, range.from) &&
              isBefore(day, range.to)
          )
          const isEndpoint = isSingleSelected || isRangeStart || isRangeEnd

          return (
            <button
              key={day.toISOString()}
              type="button"
              disabled={isDayDisabled}
              data-slot="calendar-day"
              data-selected={isEndpoint || undefined}
              data-range-middle={isInRange || undefined}
              aria-label={format(day, "PPP")}
              aria-pressed={isEndpoint}
              onClick={() => handleSelectDay(day)}
              className={cn(
                "flex h-8 w-8 items-center justify-center rounded-md text-xs font-normal tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden disabled:pointer-events-none disabled:opacity-40",
                outside && !isEndpoint && "text-muted-foreground/60",
                !isEndpoint && !isInRange && "hover:bg-accent hover:text-accent-foreground",
                isInRange && "bg-[color:var(--app-accent-tint)] text-foreground rounded-none",
                isEndpoint && "bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] font-medium"
              )}
            >
              {format(day, "d")}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export { Calendar }
