"use client";
import { Children, isValidElement, useId, type ComponentProps, type ReactNode } from "react";
import { OnboardingStepper } from "@/components/app-ui/onboarding-stepper";
import { SwipeViews } from "@/lib/morphy-ux/ui/swipe-views";
import { SectionLabel } from "@/components/app-ui/typography";
import { MaterialRipple } from "@/lib/morphy-ux/material-ripple";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { ChevronDown } from "@/components/icons";
import { Input, INPUT_CLASSNAME } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { financeSections } from "@/lib/finance-sharing/contract";
import { cn } from "@/lib/utils";
import {
  sharingSteps,
  type EditStep,
  type FinanceShareFlowModel,
  type FinanceShareUpdate,
} from "./use-finance-share-flow";
import { FinanceSharePeople } from "./finance-share-people";
import styles from "./finance-sharing.module.css";
const sectionLabel = {
  allocation: "Allocation",
  performance: "Performance",
  holdings: "Selected stocks",
  note: "Your note",
};

function selectedOptionLabel(children: ReactNode, value: ComponentProps<"select">["value"]): string {
  const target = value === undefined || value === null ? "" : String(value);
  let fallback = "";
  let matched = "";
  Children.forEach(children, (child) => {
    if (!isValidElement<{ value?: string | number; children?: ReactNode }>(child)) return;
    if (child.type !== "option") return;
    const label =
      typeof child.props.children === "string" || typeof child.props.children === "number"
        ? String(child.props.children)
        : "";
    if (!fallback && label) fallback = label;
    const optionValue = child.props.value !== undefined ? String(child.props.value) : label;
    if (!matched && optionValue === target) {
      matched = label;
    }
  });
  return matched || fallback;
}

function DurationSelect({ className, style, children, value, defaultValue, ...props }: ComponentProps<"select">) {
  const displayLabel = selectedOptionLabel(children, value ?? defaultValue);
  return (
    <span
      className={cn(
        INPUT_CLASSNAME,
        "relative flex items-center justify-between gap-2 pe-3",
        "has-[:focus-visible]:border-[color:var(--app-accent)] has-[:focus-visible]:ring-[color:var(--app-focus-ring)] has-[:focus-visible]:ring-[3px]",
        "has-[:disabled]:pointer-events-none has-[:disabled]:opacity-50",
        className,
      )}
      style={style}
    >
      <span aria-hidden="true" className="min-w-0 flex-1 truncate">
        {displayLabel}
      </span>
      <ChevronDown className="pointer-events-none size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <select
        {...props}
        value={value}
        defaultValue={defaultValue}
        className="absolute inset-0 z-10 h-full w-full cursor-pointer appearance-none border-0 bg-transparent opacity-0 outline-none disabled:cursor-not-allowed"
      >
        {children}
      </select>
    </span>
  );
}

export function FinanceShareEditor({
  flow,
  initialShare,
}: {
  flow: FinanceShareFlowModel;
  initialShare?: FinanceShareUpdate;
}) {
  const {
    editIndex,
    availableSteps,
    tabSetId,
    editStep,
    busy,
    ready,
    pendingConfirmation,
    inFlight,
    changeEditStep,
    optionsHeading,
    accessHeading,
    selection,
    setSelection,
    chooseSection,
    choices,
    allStocksSelected,
    mode,
    setMode,
    allAdvisors,
    duration,
    setDurationChoice,
    durationChoice,
    customUnit,
    customValue,
    durationValid,
    setCustomValue,
    setCustomUnit,
    expiryAllowed,
  } = flow;
  const accessEndsId = useId();
  const modeButtons = (
    <div className={styles.mode}>
      <button
        aria-pressed={mode === "snapshot"}
        onClick={() => {
          setMode("snapshot");
          if (!allAdvisors && duration === null) setDurationChoice("86400");
        }}
      >
        Snapshot
        <MaterialRipple variant="none" effect="fade" className="z-10" />
      </button>
      <button
        aria-pressed={mode === "ongoing"}
        onClick={() => setMode("ongoing")}
      >
        Real time
        <MaterialRipple variant="none" effect="fade" className="z-10" />
      </button>
    </div>
  );
  return (
    <div className={styles.editLayout}>
      <OnboardingStepper
        steps={sharingSteps.map((item) => ({
          id: item.value,
          label: item.label,
        }))}
        currentIndex={editIndex}
        showLabel={false}
        ariaLabel="Sharing steps"
      />
      <SwipeViews
        options={availableSteps}
        tabSetId={tabSetId}
        activeValue={editStep}
        disabled={busy || !ready || Boolean(pendingConfirmation)}
        onSelectionChange={(value) => {
          if (
            !inFlight.current &&
            availableSteps.some((item) => item.value === value)
          )
            changeEditStep(value as EditStep);
        }}
        viewportMinHeight="0px"
        className={styles.pager}
      >
        <FinanceSharePeople flow={flow} initialShare={initialShare} />
        <section className={`${styles.group} ${styles.optionGroup}`}>
          <SectionLabel
            id={`top-shell-${tabSetId}-tab-sections`}
            ref={optionsHeading}
            tabIndex={-1}
            role="heading"
            aria-level={2}
            className={styles.heading}
          >
            What do you want to share?
          </SectionLabel>
          <div className={styles.optionBody}>
            {financeSections.map((section) => (
              <label className={styles.choice} key={section}>
                <input
                  type="checkbox"
                  checked={selection.sections.includes(section)}
                  onChange={(e) => chooseSection(section, e.target.checked)}
                />
                <span>{sectionLabel[section]}</span>
              </label>
            ))}
            {selection.sections.includes("holdings") ? (
              <fieldset className="motion-step-enter mt-3 border-t border-border pt-3">
                <legend className={styles.caption}>Choose stocks</legend>
                <ShellActionSurface
                  variant="pill"
                  className="mb-2 min-h-9"
                  onClick={() =>
                    setSelection((s) => ({
                      ...s,
                      holdingSymbols: allStocksSelected
                        ? []
                        : choices.map((p) => p.tickerSymbol!),
                    }))
                  }
                >
                  {allStocksSelected ? "Clear all" : "Select all"}
                </ShellActionSurface>
                {choices.map((p) => (
                  <label key={p.id} className={styles.choice}>
                    <input
                      type="checkbox"
                      checked={selection.holdingSymbols.includes(
                        p.tickerSymbol!,
                      )}
                      onChange={(e) =>
                        setSelection((s) => ({
                          ...s,
                          holdingSymbols: e.target.checked
                            ? [...s.holdingSymbols, p.tickerSymbol!]
                            : s.holdingSymbols.filter(
                                (v) => v !== p.tickerSymbol,
                              ),
                        }))
                      }
                    />
                    <span>
                      {p.tickerSymbol}
                      <small>{p.name}</small>
                    </span>
                  </label>
                ))}
              </fieldset>
            ) : null}
            {selection.sections.includes("note") ? (
              <label className="motion-step-enter mt-3 block text-sm">
                Your note
                <Textarea
                  className="mt-2"
                  value={selection.note}
                  maxLength={1000}
                  placeholder="Add context for your connection"
                  onChange={(e) =>
                    setSelection((s) => ({ ...s, note: e.target.value }))
                  }
                />
              </label>
            ) : null}
          </div>
        </section>
        <section className={`${styles.group} ${styles.optionGroup}`}>
          <SectionLabel
            id={`top-shell-${tabSetId}-tab-access`}
            ref={accessHeading}
            tabIndex={-1}
            role="heading"
            aria-level={2}
            className={styles.heading}
          >
            Access
          </SectionLabel>
          <div className={styles.optionBody}>
            {modeButtons}
            <div className="mt-5">
              <label htmlFor={accessEndsId} className="block text-sm">
                Access ends
              </label>
              <DurationSelect
                id={accessEndsId}
                className="mt-2"
                value={durationChoice}
                onChange={(e) => setDurationChoice(e.target.value)}
              >
                <option value="3600">In 1 hour</option>
                <option value="86400">In 1 day</option>
                <option value="604800">In 7 days</option>
                <option value="custom">Custom duration</option>
                {allAdvisors ? (
                  <option value="until_stopped">Always</option>
                ) : mode === "ongoing" ? (
                  <option value="until_stopped">When I stop sharing</option>
                ) : null}
              </DurationSelect>
            </div>
            {durationChoice === "custom" ? (
              <fieldset className="mt-3">
                <legend className={styles.caption}>Custom duration</legend>
                <div className="mt-2 flex gap-2">
                  <Input
                    aria-label="Duration amount"
                    type="number"
                    min={1}
                    step={1}
                    className="min-w-0"
                    value={customValue}
                    aria-invalid={!durationValid}
                    onChange={(e) => setCustomValue(e.target.value)}
                  />
                  <DurationSelect
                    aria-label="Duration unit"
                    className="shrink-0"
                    value={customUnit}
                    onChange={(e) => setCustomUnit(Number(e.target.value))}
                  >
                    <option value={60}>Minutes</option>
                    <option value={3600}>Hours</option>
                    <option value={86400}>Days</option>
                  </DurationSelect>
                </div>
                {!durationValid ? (
                  <p role="alert" className="text-sm text-destructive">
                    Enter a valid whole-number duration.
                  </p>
                ) : null}
              </fieldset>
            ) : null}
            {!expiryAllowed ? (
              <p role="alert" className="text-sm text-destructive">
                Always is available only when everyone selected is a verified
                advisor. Choose an end time.
              </p>
            ) : null}
            <label className={styles.choice}>
              <input
                type="checkbox"
                checked={selection.showAmounts}
                onChange={(e) =>
                  setSelection((s) => ({
                    ...s,
                    showAmounts: e.target.checked,
                  }))
                }
              />
              <span>Show dollar amounts</span>
            </label>
          </div>
        </section>
      </SwipeViews>
    </div>
  );
}
