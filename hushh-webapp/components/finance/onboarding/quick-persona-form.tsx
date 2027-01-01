"use client";

import { useRef, useState, type FormEvent } from "react";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { Check } from "@/components/icons";
import type { DashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import {
  inferPortfolioBehaviorPersona,
  portfolioPlanningSignals,
  type IncomePreference,
  type LossCapacity,
  type PersonaPreferences,
  type PrimaryGoal,
} from "@/lib/finance/investing-persona";
import type {
  DrawdownResponse,
  InvestmentHorizon,
  VolatilityPreference,
} from "@/lib/services/finance-profile-service";
import { FinancePersonaReveal } from "./finance-persona-form";
import styles from "./finance-persona.module.css";

export type QuickPersonaUpdates = {
  investment_horizon: InvestmentHorizon | null;
  drawdown_response: DrawdownResponse | null;
  volatility_preference: VolatilityPreference | null;
  loss_capacity: LossCapacity | null;
  primary_goal?: PrimaryGoal | null;
  income_preference?: IncomePreference | null;
  detailed_assessment_v1: null;
};

const GOAL_OPTIONS: ReadonlyArray<{ value: PrimaryGoal; label: string }> = [
  { value: "grow_wealth", label: "Grow wealth" },
  { value: "retirement", label: "Retirement" },
  { value: "steady_income", label: "Steady income" },
  { value: "major_purchase", label: "Major purchase" },
  { value: "preserve_capital", label: "Preserve capital" },
];

const INCOME_OPTIONS: ReadonlyArray<{ value: IncomePreference; label: string }> = [
  { value: "reinvest_growth", label: "Reinvest for growth" },
  { value: "balanced_income", label: "Mix of growth & income" },
  { value: "regular_income", label: "Regular cash income" },
];

const QUICK_PERSONA_QUESTIONS = [
  {
    id: "investment_horizon",
    prompt: "When might you withdraw this money?",
    options: [
      { value: "short_term", label: "Less than 3 years" },
      { value: "medium_term", label: "3–7 years" },
      { value: "long_term", label: "More than 7 years" },
    ],
  },
  {
    id: "drawdown_response",
    prompt: "If your portfolio dropped 20% tomorrow?",
    options: [
      { value: "reduce", label: "Protect & trim to limit further losses" },
      { value: "stay", label: "Stay invested and review my plan" },
      { value: "buy_more", label: "Invest more at lower prices" },
    ],
  },
  {
    id: "loss_capacity",
    prompt: "If investments stayed down for a year?",
    options: [
      { value: "essentials", label: "I’d need to sell some to cover bills" },
      { value: "delay_goal", label: "I could cover bills, but delay a goal" },
      { value: "flexible", label: "I can wait without changing my plans" },
    ],
  },
] as const;

function initialDrawdown(preferences: PersonaPreferences): DrawdownResponse | null {
  return preferences.drawdown_response ?? null;
}

export function QuickPersonaForm({
  initial,
  model,
  onSave,
  onDone,
  onSavingChange,
}: {
  initial: PersonaPreferences;
  model?: DashboardViewModel;
  onSave: (updates: QuickPersonaUpdates) => Promise<PersonaPreferences>;
  onDone: () => void;
  onSavingChange?: (saving: boolean) => void;
}) {
  const signals = portfolioPlanningSignals(initial);
  const inferred = inferPortfolioBehaviorPersona(model);

  const initialHorizon = signals.horizon ?? null;
  const initialDrawdownVal = initialDrawdown(initial);
  const initialLossCapacity = signals.lossCapacity ?? null;

  const [horizon, setHorizon] = useState<InvestmentHorizon | null>(initialHorizon);
  const [drawdown, setDrawdown] = useState<DrawdownResponse | null>(initialDrawdownVal);
  const [lossCapacity, setLossCapacity] = useState<LossCapacity | null>(
    initialLossCapacity,
  );
  const [primaryGoal, setPrimaryGoal] = useState<PrimaryGoal | null>(
    initial.primary_goal ?? null,
  );
  const [incomePreference, setIncomePreference] = useState<IncomePreference | null>(
    initial.income_preference ?? null,
  );
  const [saved, setSaved] = useState<PersonaPreferences | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const saving = useRef(false);

  const answeredCount = [horizon, drawdown, lossCapacity].filter(Boolean).length;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving.current || answeredCount === 0) return;
    const updates: QuickPersonaUpdates = {
      investment_horizon: horizon,
      drawdown_response: drawdown,
      volatility_preference: null,
      loss_capacity: lossCapacity,
      ...(primaryGoal !== null || initial.primary_goal ? { primary_goal: primaryGoal } : {}),
      ...(incomePreference !== null || initial.income_preference
        ? { income_preference: incomePreference }
        : {}),
      detailed_assessment_v1: null,
    };
    saving.current = true;
    setBusy(true);
    onSavingChange?.(true);
    setError(false);
    try {
      setSaved(await onSave(updates));
    } catch {
      setError(true);
    } finally {
      saving.current = false;
      setBusy(false);
      onSavingChange?.(false);
    }
  };

  if (saved) {
    return (
      <FinancePersonaReveal
        preferences={saved}
        model={model}
        actionLabel="Back to analysis"
        onDone={onDone}
      />
    );
  }

  return (
    <form
      className={`${styles.form} ${styles.assessmentForm}`}
      onSubmit={(event) => void submit(event)}
      aria-busy={busy}
    >
      {inferred ? (
        <div
          className="mt-1 rounded-2xl border border-border/80 bg-muted/45 px-3.5 py-3 pr-9 text-left sm:pr-3.5"
          data-testid="portfolio-inferred-persona-banner"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-foreground">
              Observed from your portfolio
            </span>
            <span className={styles.badge} data-persona={inferred.kind}>
              {inferred.label}
            </span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{inferred.summary}</p>
          <p className="mt-1.5 text-xs text-muted-foreground">
            We already read risk posture from your holdings. Confirm 3 quick personal signals your holdings can’t show:
          </p>
        </div>
      ) : (
        <p className="ui-text-helper-text">
          3 quick questions to tailor your portfolio score and recommendations.
        </p>
      )}

      <div className="flex items-center justify-between gap-2 ui-text-helper-text">
        <span>Quick profile</span>
        <div className="flex items-center gap-3">
          <span className="tabular-nums text-muted-foreground">{answeredCount} of 3 answered</span>
          {answeredCount > 0 ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setHorizon(null);
                setDrawdown(null);
                setLossCapacity(null);
                setPrimaryGoal(null);
                setIncomePreference(null);
              }}
              className="text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              Clear answers
            </button>
          ) : null}
        </div>
      </div>

      <div className="space-y-4">
        {QUICK_PERSONA_QUESTIONS.map((question, index) => {
          const selected =
            question.id === "investment_horizon"
              ? horizon
              : question.id === "drawdown_response"
                ? drawdown
                : lossCapacity;
          return (
            <div key={question.id} className={styles.detailedQuestion}>
              <fieldset disabled={busy}>
                <legend className="!min-h-0 !pb-2">
                  <span aria-hidden="true">{index + 1}.</span>
                  {question.prompt}
                </legend>
                {question.options.map(({ value, label }) => {
                  const pressed = selected === value;
                  const matchesPortfolio =
                    question.id === "drawdown_response" &&
                    inferred?.suggestedDrawdown === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      className={styles.choice}
                      aria-pressed={pressed}
                      onClick={() => {
                        if (question.id === "investment_horizon") {
                          setHorizon((current) =>
                            current === value ? null : (value as InvestmentHorizon),
                          );
                        } else if (question.id === "drawdown_response") {
                          setDrawdown((current) =>
                            current === value ? null : (value as DrawdownResponse),
                          );
                        } else {
                          setLossCapacity((current) =>
                            current === value ? null : (value as LossCapacity),
                          );
                        }
                      }}
                    >
                      <span className={styles.box} aria-hidden="true">
                        <Check size={14} />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-2">
                        <span>{label}</span>
                        {matchesPortfolio ? (
                          <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
                            Matches holdings
                          </span>
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </fieldset>
            </div>
          );
        })}

        <div className={styles.detailedQuestion}>
          <fieldset disabled={busy}>
            <legend className="!min-h-0 !pb-2">
              Optional · Primary investing goal
            </legend>
            <div className="clear-both flex flex-wrap gap-2 pt-0.5">
              {GOAL_OPTIONS.map(({ value, label }) => {
                const pressed = primaryGoal === value;
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={pressed}
                    onClick={() =>
                      setPrimaryGoal((current) => (current === value ? null : value))
                    }
                    className={`whitespace-nowrap rounded-full border px-3.5 py-2 text-xs font-medium transition-colors ${
                      pressed
                        ? "border-primary bg-primary/12 text-primary"
                        : "border-border/80 bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </fieldset>
        </div>

        <div className={styles.detailedQuestion}>
          <fieldset disabled={busy}>
            <legend className="!min-h-0 !pb-2">
              Optional · Income preference
            </legend>
            <div className="clear-both flex flex-wrap gap-2 pt-0.5">
              {INCOME_OPTIONS.map(({ value, label }) => {
                const pressed = incomePreference === value;
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={pressed}
                    onClick={() =>
                      setIncomePreference((current) => (current === value ? null : value))
                    }
                    className={`whitespace-nowrap rounded-full border px-3.5 py-2 text-xs font-medium transition-colors ${
                      pressed
                        ? "border-primary bg-primary/12 text-primary"
                        : "border-border/80 bg-background text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </fieldset>
        </div>
      </div>

      {error ? (
        <p role="alert" className={styles.error}>
          Couldn’t save your profile. Try again.
        </p>
      ) : null}

      <footer className={`${styles.actions} ${styles.assessmentActions}`}>
        <ShellActionSurface
          variant="pill"
          className={`${styles.assessmentAction} ui-text-compact-button-label`}
          disabled={busy}
          onClick={onDone}
        >
          Close
        </ShellActionSurface>
        <ShellActionSurface
          type="submit"
          variant="pill"
          className={`${styles.assessmentAction} ${styles.primary} ui-text-compact-button-label`}
          rippleEffect="fill"
          disabled={busy || answeredCount === 0}
        >
          {busy ? "Saving" : "Save profile"}
        </ShellActionSurface>
      </footer>
    </form>
  );
}
