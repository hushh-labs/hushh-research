"use client";

import { createContext, useState } from "react";
import { format, isValid, parseISO } from "date-fns";

import { FilterChip, FilterChipRow } from "@hushh/morphy/ui/filter-chip";
import { SegmentedTabs } from "@hushh/morphy/ui/segmented-tabs";
import { Button } from "@/components/ui/button";
import { Calendar, type DateRangeValue } from "@/components/ui/calendar";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSeparator,
  InputOTPSlot,
} from "@/components/ui/input-otp";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { RowDescription, RowLabel } from "@/components/app-ui/typography";
import { Calendar as CalendarIcon, CheckIcon, ChevronDown, LockIcon } from "@/components/icons";
import {
  readA2uiString,
  type A2uiActionItem,
  type A2uiComponent,
  type A2uiSurface,
} from "@/lib/a2ui/surface-store";
import type { A2uiFieldValue, A2uiSurfaceFieldValues } from "@/lib/a2ui/agent-bridge";
import { resolveStockButtonSize } from "@/lib/a2ui/theme";
import { cn } from "@/lib/utils";

export interface A2uiInputContext {
  surfaceId: string;
  surface: A2uiSurface;
  fieldValues: A2uiSurfaceFieldValues;
  pendingIntent?: string | null;
  calendarBlocked?: boolean;
  calendarConfirmBlocked?: boolean;
  setFieldValue: (fieldName: string, value: A2uiFieldValue) => void;
  setSecretRefValue: (secretRef: string, value: string) => void;
  hasSecretRefValue: (secretRef: string) => boolean;
  triggerAction: (intent: string) => void;
  triggerFollowUp?: (prompt: string) => void;
  /**
   * The message holding this surface is no longer the latest one. Its
   * follow-up chips ("Read thread 1", "Draft a reply to email 1") point at
   * that turn's results, so they are hidden instead of left as a dead bar.
   */
  followUpsRetired?: boolean;
  /** Stable host ids for commitment buttons, keyed by intent. */
  hostControls?: A2uiHostControls;
}

export type A2uiHostControls = Readonly<
  Record<string, { testId?: string; voiceControlId?: string; voiceActionId?: string }>
>;

/**
 * True for surfaces inside a chat message that a newer message has replaced.
 * Provided by the chat transcript; every other host leaves it false.
 */
export const A2uiFollowUpsRetiredContext = createContext(false);

function renderActionButton(
  action: A2uiActionItem,
  onTrigger: (intent: string) => void,
  key: string,
  options?: {
    uniformSize?: "compact" | "standard" | "prominent";
    fullWidth?: boolean;
    pendingIntent?: string | null;
    calendarBlocked?: boolean;
    calendarConfirmBlocked?: boolean;
    hostControls?: A2uiHostControls;
  },
) {
  const hostControl = options?.hostControls?.[action.intent];
  const hostAttributes = {
    "data-testid": hostControl?.testId,
    "data-voice-control-id": hostControl?.voiceControlId,
    "data-voice-action-id": hostControl?.voiceActionId,
  };
  const size = options?.uniformSize ?? resolveStockButtonSize(action.density);
  const isBusy = Boolean(options?.pendingIntent);
  const isThisPending = !action.disabled && options?.pendingIntent === action.intent;
  const symmetryClass = cn(
    "min-h-10 [@media(pointer:coarse)]:min-h-11 rounded-full px-4 text-[13.5px] font-semibold tabular-nums whitespace-normal leading-[1.2] text-center gap-1.5",
    options?.fullWidth && "w-full min-w-0 justify-center",
    isThisPending && "opacity-90",
  );
  const pendingSpinner = isThisPending ? (
    <span
      aria-hidden="true"
      className="inline-block size-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
    />
  ) : null;
  const isConfirmBlocked = Boolean(
    options?.calendarConfirmBlocked && action.intent.startsWith("calendar.confirm_proposal"),
  );
  const isDisabled = Boolean(action.disabled || isBusy || options?.calendarBlocked || isConfirmBlocked);
  const label = isThisPending && action.intent.startsWith("calendar.dismiss_proposal")
    ? "Dismissing"
    : isThisPending && action.intent.startsWith("calendar.confirm_proposal")
      ? action.label === "Add to Calendar" ? "Adding to Calendar" : "Saving changes"
      : action.label;
  if (action.variant === "primary" || (!action.variant && action.semanticRole === "action")) {
    return (
      <Button
        key={key}
        type="button"
        size={size}
        variant="default"
        disabled={isDisabled}
        aria-busy={isThisPending || undefined}
        data-a2ui-intent={action.intent}
        {...hostAttributes}
        className={symmetryClass}
        onClick={() => onTrigger(action.intent)}
      >
        {pendingSpinner}
        <span>{label}</span>
      </Button>
    );
  }
  const stockVariant =
    action.variant === "destructive"
      ? "destructive"
      : action.semanticRole === "danger"
        ? "danger"
        : action.semanticRole === "success"
          ? "success"
          : action.variant === "secondary"
            ? "secondary"
            : action.variant === "ghost"
              ? "ghost"
              : "outline";
  return (
    <Button
      key={key}
      type="button"
      size={size}
      variant={stockVariant}
      disabled={isDisabled}
      aria-busy={isThisPending || undefined}
      data-a2ui-intent={action.intent}
      {...hostAttributes}
      className={symmetryClass}
      onClick={() => onTrigger(action.intent)}
    >
      {pendingSpinner}
      <span>{label}</span>
    </Button>
  );
}

function ComboboxFieldView({
  node,
  ctx,
}: {
  node: Extract<A2uiComponent, { component: "ComboboxField" }>;
  ctx: A2uiInputContext;
}) {
  const [open, setOpen] = useState(false);
  const label = readA2uiString(ctx.surface, node.label) ?? node.fieldName;
  const current =
    typeof ctx.fieldValues[node.fieldName] === "string"
      ? (ctx.fieldValues[node.fieldName] as string)
      : (node.defaultValue ?? "");
  const selected = node.options.find((opt) => opt.value === current);

  return (
    <Field data-slot="a2ui-combobox-field">
      <FieldLabel>{label}</FieldLabel>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            className="w-full justify-between font-normal"
          >
            <span className="break-words">
              {selected ? selected.label : (node.placeholder ?? "Select an option")}
            </span>
            <ChevronDown className="ml-2 size-4 shrink-0 opacity-60" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-[280px] p-0" align="start">
          <Command>
            <CommandInput placeholder={node.placeholder ?? `Search ${label.toLowerCase()}`} />
            <CommandList>
              <CommandEmpty>No match found.</CommandEmpty>
              <CommandGroup>
                {node.options.map((opt) => (
                  <CommandItem
                    key={opt.value}
                    value={opt.label}
                    disabled={opt.disabled}
                    onSelect={() => {
                      ctx.setFieldValue(node.fieldName, opt.value);
                      setOpen(false);
                    }}
                  >
                    <CheckIcon
                      className={cn(
                        "mr-2 size-4",
                        opt.value === current ? "opacity-100" : "opacity-0",
                      )}
                    />
                    <span className="break-words">{opt.label}</span>
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </Field>
  );
}

function DateRangeFieldView({
  node,
  ctx,
}: {
  node: Extract<A2uiComponent, { component: "DateRangeField" }>;
  ctx: A2uiInputContext;
}) {
  const [open, setOpen] = useState(false);
  const label = readA2uiString(ctx.surface, node.label) ?? node.fieldName;
  const raw = ctx.fieldValues[node.fieldName];
  const current =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? raw
      : { start: node.defaultStart, end: node.defaultEnd };

  const parsedFrom = current.start ? parseISO(current.start) : undefined;
  const parsedTo = current.end ? parseISO(current.end) : undefined;
  const safeFrom = parsedFrom && isValid(parsedFrom) ? parsedFrom : undefined;
  const safeTo = parsedTo && isValid(parsedTo) ? parsedTo : undefined;
  const selectedRange: DateRangeValue = {
    from: safeFrom,
    to: safeTo,
  };

  const formatted =
    safeFrom && safeTo
      ? `${format(safeFrom, "MMM d, yyyy")} to ${format(safeTo, "MMM d, yyyy")}`
      : safeFrom
        ? `From ${format(safeFrom, "MMM d, yyyy")}`
        : "Pick date range";

  return (
    <Field data-slot="a2ui-date-range-field">
      <FieldLabel>{label}</FieldLabel>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="standard"
            className="h-auto min-h-11 w-full flex-wrap justify-start gap-2 font-normal"
          >
            <CalendarIcon className="size-4 text-muted-foreground" />
            <span className="whitespace-nowrap tabular-nums">{formatted}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0" align="start">
          <Calendar
            mode="range"
            selected={selectedRange}
            onSelect={(next) => {
              if (!next || next instanceof Date) return;
              ctx.setFieldValue(node.fieldName, {
                ...(next.from ? { start: format(next.from, "yyyy-MM-dd") } : {}),
                ...(next.to ? { end: format(next.to, "yyyy-MM-dd") } : {}),
              });
              if (next.from && next.to) setOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>
    </Field>
  );
}

function OtpSecretFieldView({
  node,
  ctx,
}: {
  node: Extract<A2uiComponent, { component: "OtpField" }>;
  ctx: A2uiInputContext;
}) {
  const [localOtp, setLocalOtp] = useState("");
  const label = readA2uiString(ctx.surface, node.label) ?? node.fieldName;
  const length = node.length ?? 6;
  const half = Math.floor(length / 2);

  return (
    <Field data-slot="a2ui-otp-field" data-secret-ref={node.secretRef}>
      <div className="flex items-center justify-between gap-2">
        <FieldLabel>{label}</FieldLabel>
        <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
          <LockIcon className="size-3" />
          Device-only
        </span>
      </div>
      <div className="max-w-full overflow-x-auto pb-0.5 tabular-nums">
        <InputOTP
          maxLength={length}
          value={localOtp}
          masked={node.masked ?? true}
          aria-label={label}
          onChange={(next) => {
            setLocalOtp(next);
            ctx.setSecretRefValue(node.secretRef, next);
          }}
        >
          <InputOTPGroup>
            {Array.from({ length: half }, (_, i) => (
              <InputOTPSlot key={i} index={i} className="tabular-nums" />
            ))}
          </InputOTPGroup>
          <InputOTPSeparator />
          <InputOTPGroup>
            {Array.from({ length: length - half }, (_, i) => (
              <InputOTPSlot key={i + half} index={i + half} className="tabular-nums" />
            ))}
          </InputOTPGroup>
        </InputOTP>
      </div>
    </Field>
  );
}

function PasswordSecretFieldView({
  node,
  ctx,
}: {
  node: Extract<A2uiComponent, { component: "PasswordField" }>;
  ctx: A2uiInputContext;
}) {
  const [localSecret, setLocalSecret] = useState("");
  const label = readA2uiString(ctx.surface, node.label) ?? node.fieldName;
  const inputId = `${ctx.surfaceId}-${node.id}-secret`;

  return (
    <Field data-slot="a2ui-password-field" data-secret-ref={node.secretRef}>
      <div className="flex items-center justify-between gap-2">
        <FieldLabel htmlFor={inputId}>{label}</FieldLabel>
        <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
          <LockIcon className="size-3" />
          Never sent to AI
        </span>
      </div>
      <Input
        id={inputId}
        type="password"
        autoComplete="off"
        value={localSecret}
        placeholder={node.placeholder ?? "Enter secret"}
        onChange={(event) => {
          const next = event.target.value;
          setLocalSecret(next);
          ctx.setSecretRefValue(node.secretRef, next);
        }}
      />
    </Field>
  );
}

function CurrencyFieldView({
  node,
  ctx,
}: {
  node: Extract<A2uiComponent, { component: "CurrencyField" }>;
  ctx: A2uiInputContext;
}) {
  const label = readA2uiString(ctx.surface, node.label) ?? node.fieldName;
  const description = readA2uiString(ctx.surface, node.description);
  const min = node.min ?? 0;
  const max = node.max ?? 100000;
  const current =
    typeof ctx.fieldValues[node.fieldName] === "number"
      ? (ctx.fieldValues[node.fieldName] as number)
      : (node.defaultAmount ?? 0);
  const [draft, setDraft] = useState<string | null>(null);
  const inputId = `${ctx.surfaceId}-${node.id}-currency`;
  const displayed = draft !== null ? draft : String(current);

  return (
    <Field data-slot="a2ui-currency-field">
      <FieldLabel htmlFor={inputId}>{label}</FieldLabel>
      <InputGroup>
        <InputGroupAddon align="inline-start">
          {node.currency === "USD" || !node.currency ? "$" : node.currency}
        </InputGroupAddon>
        <InputGroupInput
          id={inputId}
          type="number"
          inputMode="decimal"
          min={min}
          max={max}
          step="any"
          value={displayed}
          aria-label={label}
          className="text-base tabular-nums sm:text-sm"
          onChange={(event) => {
            const raw = event.target.value;
            setDraft(raw);
            if (raw.trim() === "") {
              ctx.setFieldValue(node.fieldName, min);
              return;
            }
            const parsed = Number(raw);
            if (Number.isFinite(parsed)) {
              const clamped = Math.max(min, Math.min(max, parsed));
              ctx.setFieldValue(node.fieldName, clamped);
            }
          }}
          onBlur={() => setDraft(null)}
        />
        <InputGroupAddon align="inline-end">{node.currency ?? "USD"}</InputGroupAddon>
      </InputGroup>
      {description ? <FieldDescription>{description}</FieldDescription> : null}
    </Field>
  );
}

export function renderA2uiInputPrimitive(
  node: A2uiComponent,
  ctx: A2uiInputContext,
): React.ReactNode | undefined {
  switch (node.component) {
    case "ActionRow": {
      const isPair = node.actions.length === 2;
      const bothFitSideBySide =
        isPair && node.actions.every((action) => action.label.trim().length <= 15);
      return (
        <div
          data-slot="a2ui-action-row"
          data-symmetric-pair={isPair ? "true" : undefined}
          data-pair-layout={isPair ? (bothFitSideBySide ? "inline" : "responsive-stack") : undefined}
          className={cn(
            "flex w-full flex-wrap items-center gap-2 pt-1",
            node.align === "start"
              ? "justify-start"
              : node.align === "between"
                ? "justify-between"
                : "justify-end",
          )}
        >
          {node.actions.map((action, index) =>
            renderActionButton(
              action,
              ctx.triggerAction,
              action.id ?? `${action.intent}-${index}`,
              {
                uniformSize: resolveStockButtonSize(action.density),
                fullWidth: false,
                pendingIntent: ctx.pendingIntent,
                calendarBlocked: ctx.calendarBlocked,
                calendarConfirmBlocked: ctx.calendarConfirmBlocked,
                hostControls: ctx.hostControls,
              },
            ),
          )}
        </div>
      );
    }
    case "ButtonGroupRow":
      return (
        <div data-slot="a2ui-button-group-row" className="flex flex-wrap items-center gap-2">
          {node.actions.map((action, index) =>
            renderActionButton(
              action,
              ctx.triggerAction,
              action.id ?? `${action.intent}-${index}`,
              { pendingIntent: ctx.pendingIntent },
            ),
          )}
        </div>
      );
    case "FollowUpChips":
      // A retired message's chips can never run again, so none are drawn. The
      // latest message keeps them, disabled only while a turn is in flight.
      if (ctx.followUpsRetired) return null;
      return (
        <FilterChipRow data-slot="a2ui-follow-up-chips" className="gap-2 pt-0.5">
          {node.chips.map((chip, index) => (
            <FilterChip
              key={`${chip.label}-${index}`}
              active={false}
              disabled={!ctx.triggerFollowUp}
              className="border-[color:var(--app-accent-border)]/55 bg-[color:var(--app-accent-tint)]/45 text-foreground transition-[background-color,border-color,color] duration-[140ms] [@media(hover:hover)]:hover:border-[color:var(--app-accent)] [@media(hover:hover)]:hover:bg-[color:var(--app-accent-tint)]"
              onClick={() => ctx.triggerFollowUp?.(chip.prompt)}
            >
              {chip.label}
            </FilterChip>
          ))}
        </FilterChipRow>
      );
    case "SegmentedFilter": {
      const label = readA2uiString(ctx.surface, node.label);
      const current =
        typeof ctx.fieldValues[node.fieldName] === "string"
          ? (ctx.fieldValues[node.fieldName] as string)
          : (node.defaultValue ?? node.options[0]?.value ?? "");
      return (
        <div data-slot="a2ui-segmented-filter" className="space-y-1.5">
          {label ? <RowLabel>{label}</RowLabel> : null}
          <SegmentedTabs
            value={current}
            ariaLabel={label ?? node.fieldName}
            options={node.options.map((opt) => ({ value: opt.value, label: opt.label }))}
            onValueChange={(next) => ctx.setFieldValue(node.fieldName, next)}
          />
        </div>
      );
    }
    case "TextField": {
      const label = readA2uiString(ctx.surface, node.label) ?? node.fieldName;
      const description = readA2uiString(ctx.surface, node.description);
      const current =
        typeof ctx.fieldValues[node.fieldName] === "string"
          ? (ctx.fieldValues[node.fieldName] as string)
          : (node.defaultValue ?? "");
      return (
        <Field data-slot="a2ui-text-field">
          <FieldLabel>{label}</FieldLabel>
          {node.multiline ? (
            <Textarea
              value={current}
              placeholder={node.placeholder}
              required={node.required}
              onChange={(event) => ctx.setFieldValue(node.fieldName, event.target.value)}
            />
          ) : (
            <Input
              value={current}
              placeholder={node.placeholder}
              required={node.required}
              className="border-foreground/[0.1] bg-foreground/[0.035] dark:border-white/[0.12] dark:bg-white/[0.05]"
              onChange={(event) => ctx.setFieldValue(node.fieldName, event.target.value)}
            />
          )}
          {description ? <FieldDescription>{description}</FieldDescription> : null}
        </Field>
      );
    }
    case "SelectField": {
      const label = readA2uiString(ctx.surface, node.label) ?? node.fieldName;
      const current =
        typeof ctx.fieldValues[node.fieldName] === "string"
          ? (ctx.fieldValues[node.fieldName] as string)
          : (node.defaultValue ?? "");
      return (
        <Field data-slot="a2ui-select-field">
          <FieldLabel>{label}</FieldLabel>
          <Select
            value={current}
            onValueChange={(next) => ctx.setFieldValue(node.fieldName, next)}
          >
            <SelectTrigger className="w-full">
              <SelectValue placeholder={node.placeholder ?? "Select option"} />
            </SelectTrigger>
            <SelectContent>
              {node.options.map((opt) => (
                <SelectItem key={opt.value} value={opt.value} disabled={opt.disabled}>
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      );
    }
    case "ComboboxField":
      return <ComboboxFieldView node={node} ctx={ctx} />;
    case "DateRangeField":
      return <DateRangeFieldView node={node} ctx={ctx} />;
    case "CurrencyField":
      return <CurrencyFieldView node={node} ctx={ctx} />;
    case "SliderField": {
      const label = readA2uiString(ctx.surface, node.label) ?? node.fieldName;
      const current =
        typeof ctx.fieldValues[node.fieldName] === "number"
          ? (ctx.fieldValues[node.fieldName] as number)
          : (node.defaultValue ?? node.min);
      return (
        <Field data-slot="a2ui-slider-field">
          <div className="flex items-center justify-between gap-2">
            <FieldLabel>{label}</FieldLabel>
            <span className="text-xs font-medium text-foreground tabular-nums">
              {current}
              {node.unit ? ` ${node.unit}` : ""}
            </span>
          </div>
          <Slider
            min={node.min}
            max={node.max}
            step={node.step ?? 1}
            value={[current]}
            onValueChange={(next) => {
              if (typeof next[0] === "number") ctx.setFieldValue(node.fieldName, next[0]);
            }}
          />
        </Field>
      );
    }
    case "SwitchRow": {
      const label = readA2uiString(ctx.surface, node.label) ?? node.fieldName;
      const description = readA2uiString(ctx.surface, node.description);
      const checked =
        typeof ctx.fieldValues[node.fieldName] === "boolean"
          ? (ctx.fieldValues[node.fieldName] as boolean)
          : Boolean(node.defaultChecked);
      return (
        <div
          data-slot="a2ui-switch-row"
          className="flex items-center justify-between gap-3 rounded-[var(--app-card-radius-compact)] border border-foreground/[0.08] bg-foreground/[0.04] px-3 py-2.5 dark:border-white/[0.1] dark:bg-white/[0.05]"
        >
          <div className="min-w-0 space-y-0.5">
            <RowLabel>{label}</RowLabel>
            {description ? <RowDescription>{description}</RowDescription> : null}
          </div>
          <Switch
            checked={checked}
            aria-label={label}
            onCheckedChange={(next) => ctx.setFieldValue(node.fieldName, next)}
          />
        </div>
      );
    }
    case "CheckboxGroup": {
      const label = readA2uiString(ctx.surface, node.label) ?? node.fieldName;
      const selected = Array.isArray(ctx.fieldValues[node.fieldName])
        ? (ctx.fieldValues[node.fieldName] as string[])
        : (node.defaultValues ?? []);
      return (
        <Field data-slot="a2ui-checkbox-group">
          <FieldLabel>{label}</FieldLabel>
          <div className="space-y-2">
            {node.options.map((opt) => {
              const isChecked = selected.includes(opt.value);
              const itemId = `${ctx.surfaceId}-${node.id}-${opt.value}`;
              return (
                <div key={opt.value} className="flex items-start gap-2.5">
                  <Checkbox
                    id={itemId}
                    checked={isChecked}
                    disabled={opt.disabled}
                    className="mt-0.5 shrink-0 border-foreground/35 bg-background/70 dark:border-white/35 dark:bg-white/[0.06]"
                    onCheckedChange={(next) => {
                      const updated = next
                        ? [...selected, opt.value]
                        : selected.filter((v) => v !== opt.value);
                      ctx.setFieldValue(node.fieldName, updated);
                    }}
                  />
                  <div className="min-w-0 space-y-0.5">
                    <Label htmlFor={itemId} className="block cursor-pointer text-sm font-medium leading-5 text-foreground">
                      {opt.label}
                    </Label>
                    {opt.description ? <RowDescription>{opt.description}</RowDescription> : null}
                  </div>
                </div>
              );
            })}
          </div>
        </Field>
      );
    }
    case "RadioChoice": {
      const label = readA2uiString(ctx.surface, node.label) ?? node.fieldName;
      const current =
        typeof ctx.fieldValues[node.fieldName] === "string"
          ? (ctx.fieldValues[node.fieldName] as string)
          : (node.defaultValue ?? node.options[0]?.value ?? "");
      return (
        <Field data-slot="a2ui-radio-choice">
          <FieldLabel>{label}</FieldLabel>
          <RadioGroup
            value={current}
            onValueChange={(next) => ctx.setFieldValue(node.fieldName, next)}
            className="space-y-2.5"
          >
            {node.options.map((opt) => {
              const itemId = `${ctx.surfaceId}-${node.id}-${opt.value}`;
              return (
                <div key={opt.value} className="flex items-start gap-2.5">
                  <RadioGroupItem
                    id={itemId}
                    value={opt.value}
                    disabled={opt.disabled}
                    className="mt-0.5 shrink-0 border-foreground/40 bg-background/70 text-[color:var(--app-accent)] data-[state=checked]:border-[color:var(--app-accent)] dark:border-white/40 dark:bg-white/[0.06]"
                  />
                  <div className="min-w-0 space-y-0.5">
                    <Label htmlFor={itemId} className="block cursor-pointer text-sm font-medium leading-5 text-foreground">
                      {opt.label}
                    </Label>
                    {opt.description ? <RowDescription>{opt.description}</RowDescription> : null}
                  </div>
                </div>
              );
            })}
          </RadioGroup>
        </Field>
      );
    }
    case "OtpField":
      return <OtpSecretFieldView node={node} ctx={ctx} />;
    case "PasswordField":
      return <PasswordSecretFieldView node={node} ctx={ctx} />;
    default:
      return undefined;
  }
}
