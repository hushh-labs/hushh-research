"use client";

import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { HelperText } from "@/components/app-ui/typography";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { TaskSurfaceBody, TaskSurfaceFooter } from "@hushh/morphy/ui/task-surfaces";
import { Bell, Calendar, Check, Pencil, Plus, Trash2 } from "@/components/icons";
import { MAX_GOAL_STEPS, type GoalCheckinConfig, type GoalStatus } from "@/lib/goals/goal-model";
import {
  GOAL_DATE_PRESETS,
  GOAL_VISUAL_TYPES,
  GOAL_VISUAL_TYPE_META,
  SUPPORTED_CURRENCIES,
  addDaysIso,
  formatGoalCurrency,
  formatGoalDayMonth,
  formatGoalValue,
  isSupportedCurrency,
  resolveGoalVisualType,
  type GoalVisualType,
  type SupportedCurrency,
} from "@/lib/goals/goal-presentation";
import { GOAL_ZONES } from "@/lib/goals/goal-playbooks";
import type { GoalPlanInput } from "@/lib/services/goals-pkm-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { cn } from "@/lib/utils";
import { GoalTypeGlyph } from "./goal-type-icon";

export interface ManualGoalLinkedTaskEdit {
  taskIds: string[];
  renamed: Record<string, string>;
  addedSteps: string[];
}

const CURRENCY_OPTIONS = SUPPORTED_CURRENCIES.map((code) => ({
  value: code,
  label: code,
}));

const FREQUENCY_OPTIONS = [
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
  { value: "monthly", label: "Monthly" },
] as const;

type ReminderCadence = "daily" | "weekly" | "monthly";

function initialReminderCadence(checkin: GoalCheckinConfig | null | undefined): ReminderCadence {
  if (checkin?.cadence === "daily") return "daily";
  if (checkin?.cadence === "monthly") return "monthly";
  return "weekly";
}

function parsePositiveNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

export function ManualGoalEditor({
  initial,
  isEditing: isEditingProp,
  goalStatus = "active",
  linkedTasks,
  saving,
  error,
  onDirtyChange,
  onSave,
}: {
  initial: GoalPlanInput & { currentProgress?: number | null };
  isEditing?: boolean;
  goalStatus?: GoalStatus;
  linkedTasks?: ReadonlyArray<TodoItem>;
  saving: boolean;
  error: string | null;
  onDirtyChange?: (dirty: boolean) => void;
  onSave: (plan: GoalPlanInput, linkedTaskEdit?: ManualGoalLinkedTaskEdit) => void;
  onCancel?: () => void;
}) {
  const id = useId();
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const dateTriggerRef = useRef<HTMLButtonElement | null>(null);
  const typeButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isEditing = isEditingProp ?? Boolean(initial.title);

  const initialVisualType = useMemo<GoalVisualType>(() => {
    if (initial.category || initial.goalKind || initial.zoneId) {
      return resolveGoalVisualType({
        category: initial.category ?? null,
        goalKind: initial.goalKind,
        zoneId: initial.zoneId,
      });
    }
    if (typeof initial.targetValue === "number" && initial.targetValue > 0) {
      return isSupportedCurrency(initial.measureUnit) ? "save" : "custom";
    }
    return "custom";
  }, [initial.category, initial.goalKind, initial.measureUnit, initial.targetValue, initial.zoneId]);

  const initialCurrency: SupportedCurrency = isSupportedCurrency(initial.measureUnit)
    ? (initial.measureUnit.toUpperCase() as SupportedCurrency)
    : "INR";
  const initialMeasureUnit = isSupportedCurrency(initial.measureUnit)
    ? ""
    : (initial.measureUnit ?? GOAL_VISUAL_TYPE_META[initialVisualType].defaultUnit);

  const initialOutcome =
    initial.outcome.trim() && initial.outcome !== initial.title ? initial.outcome : "";
  const initialBaseline =
    typeof initial.currentProgress === "number"
      ? initial.currentProgress
      : typeof initial.baselineValue === "number"
        ? initial.baselineValue
        : null;

  const [title, setTitle] = useState(initial.title);
  const [selectedType, setSelectedType] = useState<GoalVisualType>(initialVisualType);
  const [typeExplicitlySelected, setTypeExplicitlySelected] = useState(false);
  const [date, setDate] = useState(initial.targetDate ?? "");
  const [showNativeDateInput, setShowNativeDateInput] = useState(false);
  const [currency, setCurrency] = useState<SupportedCurrency>(initialCurrency);
  const [currencyNeedsReplacement, setCurrencyNeedsReplacement] = useState(false);
  const [measureUnit, setMeasureUnit] = useState(initialMeasureUnit);
  const [targetRaw, setTargetRaw] = useState(() =>
    typeof initial.targetValue === "number" && initial.targetValue > 0
      ? String(initial.targetValue)
      : "",
  );
  const [savedRaw, setSavedRaw] = useState(() =>
    initialBaseline !== null && initialBaseline > 0 ? String(initialBaseline) : "",
  );
  const [outcome, setOutcome] = useState(initialOutcome);
  const [showNote, setShowNote] = useState(Boolean(initialOutcome));
  const [reminderEnabled, setReminderEnabled] = useState(Boolean(initial.checkin?.enabled));
  const [reminderCadence, setReminderCadence] = useState<ReminderCadence>(() =>
    initialReminderCadence(initial.checkin),
  );
  const [invalidTitle, setInvalidTitle] = useState(false);

  const [draftSteps, setDraftSteps] = useState<string[]>(() => initial.steps ?? []);
  const [newStep, setNewStep] = useState("");

  const [editingPlan, setEditingPlan] = useState(false);
  const [planTaskIds, setPlanTaskIds] = useState<string[]>(() =>
    linkedTasks ? linkedTasks.map((t) => t.id) : initial.taskIds,
  );
  const [renamedTasks, setRenamedTasks] = useState<Record<string, string>>({});
  const [addedPlanSteps, setAddedPlanSteps] = useState<string[]>([]);
  const [newPlanStep, setNewPlanStep] = useState("");

  const activeTypeMeta = selectedType ? GOAL_VISUAL_TYPE_META[selectedType] : null;
  const isCurrencyPanel = Boolean(activeTypeMeta?.isCurrency);
  const showMetricPanel = Boolean(selectedType);
  const parsedTarget = parsePositiveNumber(targetRaw);
  const parsedSaved = parsePositiveNumber(savedRaw) ?? 0;
  const invalidSaved =
    savedRaw.trim().length > 0 &&
    (!Number.isFinite(Number(savedRaw.trim())) || Number(savedRaw.trim()) < 0);
  const invalidTarget =
    targetRaw.trim().length > 0 &&
    (!Number.isFinite(Number(targetRaw.trim())) || Number(targetRaw.trim()) <= 0);

  const requiresTarget =
    showMetricPanel &&
    ((isCurrencyPanel && !isEditing) ||
      (isCurrencyPanel && typeof initial.targetValue === "number" && initial.targetValue > 0) ||
      savedRaw.trim().length > 0);
  const missingTarget = requiresTarget && (parsedTarget === null || parsedTarget <= 0);

  const dirty = useMemo(() => {
    if (title !== initial.title) return true;
    if (date !== (initial.targetDate ?? "")) return true;
    if (outcome !== initialOutcome) return true;
    if (selectedType !== initialVisualType) return true;
    if (currency !== initialCurrency) return true;
    if (measureUnit.trim() !== initialMeasureUnit.trim()) return true;
    const initTarget =
      typeof initial.targetValue === "number" && initial.targetValue > 0
        ? String(initial.targetValue)
        : "";
    if (targetRaw !== initTarget) return true;
    const initSaved =
      initialBaseline !== null && initialBaseline > 0 ? String(initialBaseline) : "";
    if (savedRaw !== initSaved) return true;
    if (reminderEnabled !== Boolean(initial.checkin?.enabled)) return true;
    if (reminderEnabled && reminderCadence !== initialReminderCadence(initial.checkin)) return true;
    if (!isEditing && JSON.stringify(draftSteps) !== JSON.stringify(initial.steps ?? [])) return true;
    if (isEditing && (Object.keys(renamedTasks).length > 0 || addedPlanSteps.length > 0)) return true;
    if (
      isEditing &&
      linkedTasks &&
      JSON.stringify(planTaskIds) !== JSON.stringify(linkedTasks.map((t) => t.id))
    ) {
      return true;
    }
    return false;
  }, [
    addedPlanSteps.length,
    currency,
    date,
    draftSteps,
    initial.checkin,
    initial.steps,
    initial.targetDate,
    initial.targetValue,
    initial.title,
    initialBaseline,
    initialCurrency,
    initialMeasureUnit,
    initialOutcome,
    initialVisualType,
    isEditing,
    linkedTasks,
    measureUnit,
    outcome,
    planTaskIds,
    reminderCadence,
    reminderEnabled,
    renamedTasks,
    savedRaw,
    selectedType,
    targetRaw,
    title,
  ]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const linkedTasksById = useMemo(
    () => new Map((linkedTasks ?? []).map((task) => [task.id, task])),
    [linkedTasks],
  );

  function selectType(nextType: GoalVisualType) {
    setSelectedType(nextType);
    setTypeExplicitlySelected(true);
    const meta = GOAL_VISUAL_TYPE_META[nextType];
    if (!meta.isCurrency && (!measureUnit.trim() || selectedType === null || GOAL_VISUAL_TYPE_META[selectedType].isCurrency)) {
      setMeasureUnit(meta.defaultUnit);
    }
  }

  function addDraftStep() {
    const clean = newStep.trim();
    if (!clean || draftSteps.length >= MAX_GOAL_STEPS) return;
    setDraftSteps((prev) => [...prev, clean]);
    setNewStep("");
  }

  function addPlanStep() {
    const clean = newPlanStep.trim();
    if (!clean) return;
    if (planTaskIds.length + addedPlanSteps.length >= MAX_GOAL_STEPS) return;
    setAddedPlanSteps((prev) => [...prev, clean]);
    setNewPlanStep("");
  }

  const remainingValue =
    parsedTarget !== null && parsedTarget > 0 ? Math.max(0, parsedTarget - parsedSaved) : null;
  const previewPct =
    parsedTarget !== null && parsedTarget > 0
      ? Math.min(100, Math.max(0, Math.round((parsedSaved / parsedTarget) * 100)))
      : 0;

  const canSubmit =
    !saving &&
    Boolean(title.trim()) &&
    !missingTarget &&
    !invalidSaved &&
    !invalidTarget &&
    !currencyNeedsReplacement;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    if (!title.trim()) {
      setInvalidTitle(true);
      return;
    }
    if (missingTarget || invalidSaved || invalidTarget || currencyNeedsReplacement) return;

    const cleanTitle = title.trim();
    const meta = selectedType ? GOAL_VISUAL_TYPE_META[selectedType] : null;
    const explicitCustom = typeExplicitlySelected && meta?.id === "custom";
    const category = !typeExplicitlySelected
      ? (initial.category?.trim() || null)
      : meta && meta.id !== "custom"
        ? meta.label
        : "Custom";
    const matchedZone = !typeExplicitlySelected
      ? initial.zoneId
      : explicitCustom
        ? null
        : (meta?.zoneId ??
          GOAL_ZONES.find((z) => z.label.toLowerCase() === (category ?? "").toLowerCase())?.id ??
          initial.zoneId);
    const resolvedGoalKind = !typeExplicitlySelected
      ? initial.goalKind
      : meta?.goalKind;

    const effectiveUnit = isCurrencyPanel
      ? currency
      : measureUnit.trim() || null;

    const hasTarget = parsedTarget !== null && parsedTarget > 0;
    const baselineChanged = savedRaw.trim().length > 0 && parsedSaved !== (initialBaseline ?? 0);

    const checkin: GoalCheckinConfig | null = reminderEnabled
      ? {
          enabled: true,
          channel: initial.checkin?.channel ?? "feed",
          cadence: reminderCadence,
          ...(initial.checkin?.dayOfWeek !== undefined ? { dayOfWeek: initial.checkin.dayOfWeek } : {}),
          ...(initial.checkin?.hourLocal !== undefined ? { hourLocal: initial.checkin.hourLocal } : {}),
          ...(initial.checkin?.unansweredCount !== undefined
            ? { unansweredCount: initial.checkin.unansweredCount }
            : {}),
        }
      : initial.checkin?.enabled
        ? { ...initial.checkin, enabled: false }
        : (initial.checkin ?? null);

    const pendingDraftSteps = newStep.trim() ? [...draftSteps, newStep.trim()] : draftSteps;
    const cleanDraftSteps = pendingDraftSteps.map((s) => s.trim()).filter(Boolean);

    const pendingPlanSteps = newPlanStep.trim()
      ? [...addedPlanSteps, newPlanStep.trim()]
      : addedPlanSteps;

    const plan: GoalPlanInput = {
      ...initial,
      title: cleanTitle,
      outcome: outcome.trim() || cleanTitle,
      category,
      ...(matchedZone !== undefined ? { zoneId: matchedZone } : {}),
      ...(resolvedGoalKind !== undefined ? { goalKind: resolvedGoalKind } : {}),
      targetDate: date || null,
      ...(hasTarget
        ? {
            targetValue: parsedTarget,
            measureUnit: effectiveUnit,
            baselineValue: parsedSaved,
            ...(baselineChanged || !initial.baselineAt
              ? { baselineAt: new Date().toISOString(), baselineSource: "user" as const }
              : {}),
          }
        : initial.targetValue !== undefined
          ? { targetValue: null, measureUnit: effectiveUnit }
          : {}),
      checkin,
      taskIds: isEditing ? planTaskIds : initial.taskIds,
      ...(!isEditing && cleanDraftSteps.length > 0 ? { steps: cleanDraftSteps } : {}),
    };

    if (isEditing && linkedTasks) {
      onSave(plan, {
        taskIds: planTaskIds,
        renamed: renamedTasks,
        addedSteps: pendingPlanSteps.map((s) => s.trim()).filter(Boolean),
      });
      return;
    }

    onSave(plan);
  }

  return (
    <form
      noValidate
      onSubmit={submit}
      data-one-type-scale="16-14-12"
      className="contents"
      aria-label={isEditing ? "Edit goal" : "New goal"}
    >
      <TaskSurfaceBody>
        <fieldset disabled={saving} className="space-y-3.5">
          <div className="space-y-0.5">
            <Input
              className="h-11 rounded-none border-0 border-b border-border bg-transparent px-0 text-lg font-medium shadow-none focus-visible:border-[color:var(--app-accent)] focus-visible:ring-0"
              id={`${id}-name`}
              aria-label="Goal name"
              autoFocus
              required
              maxLength={240}
              placeholder="Goal name"
              value={title}
              aria-invalid={invalidTitle}
              aria-describedby={invalidTitle ? `${id}-name-error` : undefined}
              onChange={(event) => {
                setTitle(event.target.value);
                setInvalidTitle(false);
              }}
            />
            <div className="flex items-center justify-between gap-2 pt-0.5">
              {!title.trim() ? (
                <HelperText
                  id={`${id}-name-error`}
                  role={invalidTitle ? "alert" : undefined}
                  className={cn(
                    "text-xs",
                    invalidTitle
                      ? "text-destructive"
                      : "text-[color:var(--app-secondary-label)]",
                  )}
                >
                  Enter a goal name.
                </HelperText>
              ) : (
                <span />
              )}
              {title.length > 0 ? (
                <p className="text-right text-xs tabular-nums text-[color:var(--app-secondary-label)]">
                  {title.length} / 240
                </p>
              ) : null}
            </div>
          </div>

          <div className="space-y-2.5">
            <Label className="text-sm font-semibold text-foreground">
              Type
            </Label>
            <div role="radiogroup" aria-label="Goal type" className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
              {GOAL_VISUAL_TYPES.map((typeMeta, index) => {
                const active = selectedType === typeMeta.id;
                const tabStop = active || (selectedType === null && index === 0);
                return (
                  <button
                    key={typeMeta.id}
                    ref={(node) => {
                      typeButtonRefs.current[index] = node;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    tabIndex={tabStop ? 0 : -1}
                    onClick={() => selectType(typeMeta.id)}
                    onKeyDown={(event) => {
                      let nextIndex: number | null = null;
                      if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                        nextIndex = (index + 1) % GOAL_VISUAL_TYPES.length;
                      } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                        nextIndex = (index - 1 + GOAL_VISUAL_TYPES.length) % GOAL_VISUAL_TYPES.length;
                      }
                      if (nextIndex !== null) {
                        event.preventDefault();
                        const nextMeta = GOAL_VISUAL_TYPES[nextIndex];
                        if (nextMeta) {
                          selectType(nextMeta.id);
                          typeButtonRefs.current[nextIndex]?.focus();
                        }
                      }
                    }}
                    className={cn(
                      "flex min-h-11 items-center gap-2 rounded-[12px] border px-3 py-2 text-left text-sm font-medium",
                      active
                        ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)] text-foreground"
                        : "border-border/80 bg-[color:var(--app-card-surface-default-solid)] text-foreground hover:bg-[color:var(--app-neutral-fill)]/45",
                    )}
                  >
                    <GoalTypeGlyph
                      type={typeMeta.id}
                      className={cn(
                        "size-4 shrink-0",
                        active
                          ? "text-foreground"
                          : "text-[color:var(--app-secondary-label)]",
                      )}
                    />
                    <span className="min-w-0 break-words leading-snug">{typeMeta.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2.5">
            <Label className="text-sm font-semibold text-foreground">
              Target date
            </Label>
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              {GOAL_DATE_PRESETS.map((preset) => {
                const presetIso = addDaysIso(preset.days);
                const active = date === presetIso;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setDate(active ? "" : presetIso)}
                    className={cn(
                      "inline-flex min-h-11 w-full items-center justify-center rounded-[10px] border px-2.5 py-2 text-center text-xs font-medium leading-snug",
                      active
                        ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)] text-foreground"
                        : "border-border/80 bg-[color:var(--app-card-surface-default-solid)] text-foreground hover:bg-[color:var(--app-neutral-fill)]/45",
                    )}
                  >
                    {preset.label}
                  </button>
                );
              })}
              <button
                ref={dateTriggerRef}
                type="button"
                aria-pressed={Boolean(date && !GOAL_DATE_PRESETS.some((p) => addDaysIso(p.days) === date))}
                aria-expanded={showNativeDateInput || undefined}
                onClick={() => {
                  const input = dateInputRef.current;
                  if (input && !showNativeDateInput && typeof input.showPicker === "function") {
                    try {
                      input.showPicker();
                      return;
                    } catch {
                      // Fall through to expose the visible editable native date input.
                    }
                  }
                  setShowNativeDateInput(true);
                  requestAnimationFrame(() => dateInputRef.current?.focus());
                }}
                className={cn(
                  "inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-[10px] border px-2.5 py-2 text-center text-xs font-medium leading-snug",
                  date && !GOAL_DATE_PRESETS.some((p) => addDaysIso(p.days) === date)
                    ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent-tint)] text-foreground"
                    : "border-border/80 bg-[color:var(--app-card-surface-default-solid)] text-foreground hover:bg-[color:var(--app-neutral-fill)]/45",
                )}
              >
                <Calendar className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="break-words">{date ? formatGoalDayMonth(date) : "Date"}</span>
              </button>
              <Input
                ref={dateInputRef}
                id={`${id}-date`}
                aria-label="Target date"
                type="date"
                value={date}
                tabIndex={showNativeDateInput ? 0 : -1}
                aria-hidden={!showNativeDateInput}
                onChange={(event) => {
                  setDate(event.target.value);
                  setShowNativeDateInput(false);
                  requestAnimationFrame(() => dateTriggerRef.current?.focus());
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setShowNativeDateInput(false);
                    requestAnimationFrame(() => dateTriggerRef.current?.focus());
                  }
                }}
                onBlur={() => {
                  if (showNativeDateInput) {
                    setShowNativeDateInput(false);
                  } else {
                    dateTriggerRef.current?.focus();
                  }
                }}
                className={showNativeDateInput ? "col-span-2 h-10 rounded-[10px] sm:col-span-4" : "sr-only"}
              />
            </div>
          </div>

          {showMetricPanel && activeTypeMeta ? (
            <div className={cn("space-y-3 rounded-[16px] border p-3.5", activeTypeMeta.panelClass)}>
              {isCurrencyPanel ? (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-sm font-semibold text-foreground">Amount</span>
                  <MorphyCombobox
                    value={currency}
                    onValueChange={(next) => {
                      const nextCurrency = next as SupportedCurrency;
                      setCurrency(nextCurrency);
                      if (
                        isEditing &&
                        isSupportedCurrency(initial.measureUnit) &&
                        initialBaseline !== null &&
                        initialBaseline > 0
                      ) {
                        if (nextCurrency !== initialCurrency) {
                          setCurrencyNeedsReplacement(true);
                          setSavedRaw("");
                        } else {
                          setCurrencyNeedsReplacement(false);
                          setSavedRaw(String(initialBaseline));
                        }
                      }
                    }}
                    options={CURRENCY_OPTIONS}
                    aria-label="Currency"
                    size="sm"
                    align="end"
                    searchable="auto"
                    className="h-8 w-auto min-w-[84px] shrink-0 rounded-[6px] bg-[color:var(--app-card-surface-default-solid)]"
                  />
                </div>
              ) : (
                <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3">
                  <Label htmlFor={`${id}-measure`} className="text-sm font-semibold text-foreground">
                    Measure
                  </Label>
                  <Input
                    id={`${id}-measure`}
                    aria-label="Measure unit"
                    maxLength={32}
                    placeholder="e.g. lessons, km, pages"
                    value={measureUnit}
                    onChange={(event) => setMeasureUnit(event.target.value)}
                    className="h-10 rounded-[6px] bg-[color:var(--app-card-surface-default-solid)]"
                  />
                </div>
              )}

              <div className="grid grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <Label htmlFor={`${id}-target`} className="text-xs font-medium text-foreground">
                    Target{requiresTarget ? <span className="text-destructive" aria-hidden="true"> *</span> : null}
                  </Label>
                  <Input
                    id={`${id}-target`}
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="any"
                    placeholder="0"
                    value={targetRaw}
                    onChange={(event) => setTargetRaw(event.target.value)}
                    className="h-10 rounded-[6px] bg-[color:var(--app-card-surface-default-solid)] tabular-nums"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${id}-saved`} className="text-xs font-medium text-foreground">
                    {isCurrencyPanel ? "Saved" : "Done so far"}
                  </Label>
                  <Input
                    id={`${id}-saved`}
                    type="number"
                    inputMode="decimal"
                    min="0"
                    step="any"
                    placeholder="0"
                    value={savedRaw}
                    onChange={(event) => {
                      setSavedRaw(event.target.value);
                      if (currencyNeedsReplacement && event.target.value.trim().length > 0) {
                        setCurrencyNeedsReplacement(false);
                      }
                    }}
                    className="h-10 rounded-[6px] bg-[color:var(--app-card-surface-default-solid)] tabular-nums"
                  />
                </div>
              </div>

              {remainingValue !== null ? (
                <div className="space-y-1.5 pt-0.5">
                  <div className="flex items-baseline justify-between gap-2">
                    <div>
                      <span className="block text-[11px] font-medium text-[color:var(--app-secondary-label)]">
                        Remaining
                      </span>
                      <span className={cn("text-sm font-semibold tabular-nums", activeTypeMeta.textClass)}>
                        {isCurrencyPanel
                          ? formatGoalCurrency(remainingValue, currency)
                          : formatGoalValue(remainingValue, measureUnit)}
                      </span>
                    </div>
                    <span className={cn("text-xs font-semibold tabular-nums", activeTypeMeta.textClass)}>
                      {previewPct}%
                    </span>
                  </div>
                  <Progress
                    value={previewPct}
                    aria-label="Target progress preview"
                    className="h-1.5 bg-[color:var(--app-card-surface-default-solid)]/80"
                    indicatorClassName={activeTypeMeta.barClass}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="space-y-3 border-t border-border/70 pt-3">
            <div className="flex items-center justify-between gap-3">
              {showNote ? (
                <div className="flex-1 space-y-1">
                  <Label htmlFor={`${id}-outcome`} className="sr-only">
                    Why this goal?
                  </Label>
                  <Input
                    id={`${id}-outcome`}
                    aria-label="Why this goal?"
                    maxLength={240}
                    placeholder="Why this goal?"
                    value={outcome}
                    onChange={(event) => setOutcome(event.target.value)}
                    className="h-10 rounded-[10px]"
                  />
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowNote(true)}
                  className="inline-flex min-h-9 items-center gap-2 text-sm font-medium text-[color:var(--app-accent-deep)] hover:opacity-80 dark:text-[color:var(--app-accent)]"
                >
                  <Pencil className="size-4 shrink-0" aria-hidden="true" />
                  Add note
                </button>
              )}

              <div className="flex shrink-0 items-center gap-2.5">
                <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
                  <Bell className="size-4 shrink-0 text-[color:var(--app-secondary-label)]" aria-hidden="true" />
                  Reminder
                </span>
                <Switch
                  aria-label="Reminder"
                  checked={reminderEnabled}
                  onCheckedChange={setReminderEnabled}
                />
              </div>
            </div>

            {reminderEnabled ? (
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm font-medium text-foreground">Frequency</span>
                <MorphyCombobox
                  value={reminderCadence}
                  onValueChange={(next) => setReminderCadence(next as ReminderCadence)}
                  options={FREQUENCY_OPTIONS}
                  aria-label="Frequency"
                  align="end"
                  searchable={false}
                  className="h-9 w-auto min-w-[132px] shrink-0 rounded-[10px]"
                />
              </div>
            ) : null}
          </div>

          {isEditing && linkedTasks && (planTaskIds.length > 0 || addedPlanSteps.length > 0 || editingPlan) ? (
            <div className="space-y-2.5 rounded-[16px] border border-border/70 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-baseline gap-2">
                  <span className="text-sm font-semibold text-foreground">Plan</span>
                  <span className="text-xs text-[color:var(--app-secondary-label)]">
                    {planTaskIds.length + addedPlanSteps.length} tasks
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setEditingPlan((prev) => !prev)}
                  className="text-xs font-semibold text-[color:var(--app-accent-deep)] hover:opacity-80 dark:text-[color:var(--app-accent)]"
                >
                  {editingPlan ? "Done" : "Edit plan"}
                </button>
              </div>

              <ul className="divide-y divide-border/60">
                {planTaskIds.map((taskId) => {
                  const task = linkedTasksById.get(taskId);
                  if (!task) return null;
                  const displayTitle = renamedTasks[taskId] ?? task.title;
                  const isDone = task.status === "done";
                  return (
                    <li key={taskId} className="flex items-center gap-2 py-2">
                      {editingPlan ? (
                        <>
                          <Input
                            aria-label={`Edit task ${task.title}`}
                            value={displayTitle}
                            maxLength={240}
                            className="h-9 min-w-0 flex-1 rounded-[8px] text-sm"
                            onChange={(event) =>
                              setRenamedTasks((prev) => ({
                                ...prev,
                                [taskId]: event.target.value,
                              }))
                            }
                          />
                          {isDone ? (
                            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                              <Check className="size-3" aria-hidden="true" />
                              Done
                            </span>
                          ) : null}
                          <button
                            type="button"
                            aria-label={`Remove ${task.title}`}
                            onClick={() =>
                              setPlanTaskIds((prev) => prev.filter((idValue) => idValue !== taskId))
                            }
                            className="inline-flex size-8 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] hover:text-destructive"
                          >
                            <Trash2 className="size-4" aria-hidden="true" />
                          </button>
                        </>
                      ) : (
                        <>
                          <span className="min-w-0 flex-1 break-words text-sm text-foreground">
                            {displayTitle}
                          </span>
                          <span className="shrink-0 text-xs text-[color:var(--app-secondary-label)]">
                            {isDone ? "Done" : task.date ? formatGoalDayMonth(task.date) : ""}
                          </span>
                        </>
                      )}
                    </li>
                  );
                })}

                {addedPlanSteps.map((step, index) => (
                  <li key={`new-${index}`} className="flex items-center gap-2 py-2">
                    <span className="min-w-0 flex-1 break-words text-sm text-foreground">{step}</span>
                    <button
                      type="button"
                      aria-label={`Remove new step ${index + 1}`}
                      onClick={() => setAddedPlanSteps((prev) => prev.filter((_, i) => i !== index))}
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] hover:text-destructive"
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>

              {editingPlan && goalStatus === "active" && planTaskIds.length + addedPlanSteps.length < MAX_GOAL_STEPS ? (
                <div className="flex items-center gap-2 pt-1">
                  <Input
                    aria-label="Add step"
                    placeholder="Add a step..."
                    value={newPlanStep}
                    maxLength={240}
                    className="h-9 min-w-0 flex-1 rounded-[8px] text-sm"
                    onChange={(event) => setNewPlanStep(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && newPlanStep.trim()) {
                        event.preventDefault();
                        addPlanStep();
                      }
                    }}
                  />
                  <Button
                    type="button"
                    size="compact"
                    variant="secondary"
                    disabled={!newPlanStep.trim()}
                    onClick={addPlanStep}
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    Add step
                  </Button>
                </div>
              ) : editingPlan ? (
                <HelperText className="pt-1 text-xs">
                  {goalStatus === "active"
                    ? `You can add up to ${MAX_GOAL_STEPS} steps here (existing steps remain editable). Add more steps from the Goal detail page.`
                    : "Existing steps can be renamed or removed here. Resume or reopen this goal to add new steps."}
                </HelperText>
              ) : null}
            </div>
          ) : null}

          {!isEditing && draftSteps.length > 0 ? (
            <div className="space-y-2 rounded-[16px] border border-border/70 p-3.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm font-semibold text-foreground">Plan</span>
                <span className="text-xs text-[color:var(--app-secondary-label)]">
                  {draftSteps.length} tasks
                </span>
              </div>
              <ul className="divide-y divide-border/60">
                {draftSteps.map((step, index) => (
                  <li key={`${step}-${index}`} className="flex items-center justify-between gap-2 py-1.5 text-sm">
                    <span className="min-w-0 flex-1 break-words text-foreground">{step}</span>
                    <button
                      type="button"
                      aria-label={`Remove step ${index + 1}`}
                      onClick={() => setDraftSteps((prev) => prev.filter((_, i) => i !== index))}
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-full text-[color:var(--app-secondary-label)] hover:text-destructive"
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
              {draftSteps.length < MAX_GOAL_STEPS ? (
                <div className="flex items-center gap-2 pt-1">
                  <Input
                    id={`${id}-new-step`}
                    aria-label="Add a first step (optional)"
                    placeholder="Add a step..."
                    value={newStep}
                    maxLength={240}
                    className="h-9 min-w-0 flex-1 rounded-[8px] text-sm"
                    onChange={(event) => setNewStep(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && newStep.trim()) {
                        event.preventDefault();
                        addDraftStep();
                      }
                    }}
                  />
                  <Button
                    type="button"
                    size="compact"
                    variant="secondary"
                    disabled={!newStep.trim()}
                    onClick={addDraftStep}
                  >
                    <Plus className="size-3.5" aria-hidden="true" />
                    Add
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
        </fieldset>
      </TaskSurfaceBody>

      <TaskSurfaceFooter>
        {error ? (
          <HelperText role="alert" className="w-full text-center text-destructive">
            {error}
          </HelperText>
        ) : null}
        {title.trim() && invalidTarget ? (
          <HelperText role="alert" className="w-full text-center text-destructive">
            Enter a target greater than 0.
          </HelperText>
        ) : title.trim() && invalidSaved ? (
          <HelperText role="alert" className="w-full text-center text-destructive">
            Enter 0 or a positive number for progress.
          </HelperText>
        ) : title.trim() && currencyNeedsReplacement ? (
          <HelperText role="alert" className="w-full text-center text-destructive">
            Enter your saved amount in {currency} (or 0) to replace prior {initialCurrency} progress.
          </HelperText>
        ) : title.trim() && missingTarget ? (
          <HelperText role="alert" className="w-full text-center text-destructive">
            Enter a target amount.
          </HelperText>
        ) : null}
        <Button
          type="submit"
          size="prominent"
          disabled={!canSubmit}
          className="w-full justify-center"
        >
          {saving ? "Saving" : isEditing ? "Save changes" : "Save goal"}
        </Button>
      </TaskSurfaceFooter>
    </form>
  );
}
