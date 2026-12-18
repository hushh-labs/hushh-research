"use client";

import { useRef, useState } from "react";
import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { ChevronRight } from "@/components/icons";
import { FinancePersonaBadge } from "@/components/finance/onboarding/finance-persona-form";
import { QuickPersonaForm } from "@/components/finance/onboarding/quick-persona-form";
import type { DashboardViewModel } from "@/components/finance/views/dashboard-data-mapper";
import {
  inferPortfolioBehaviorPersona,
  portfolioPlanningSignals,
} from "@/lib/finance/investing-persona";
import { KaiProfileService, type KaiPreferences } from "@/lib/services/finance-profile-service";
import {
  requireFinanceSession,
  type FinanceShareContext,
} from "@/lib/services/finance-sharing-service";
import styles from "./advisor-review.module.css";

export function PortfolioPersona({
  context,
  preferences,
  model,
  open: controlledOpen,
  onOpenChange,
  onSaved,
}: {
  context: FinanceShareContext;
  preferences: KaiPreferences;
  model?: DashboardViewModel;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onSaved: (preferences: KaiPreferences) => void;
}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const { horizon, lossCapacity } = portfolioPlanningSignals(preferences);
  const inferred = inferPortfolioBehaviorPersona(model);
  const action = horizon && lossCapacity ? "Refine persona" : "Complete persona";

  return (
    <div className="space-y-1.5">
      <div className={styles.row}>
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="ui-text-section-label">Investing persona</h3>
          <FinancePersonaBadge preferences={preferences} model={model} />
        </div>
        <ShellActionSurface ref={trigger} variant="pill" className="min-h-11 ui-text-compact-button-label" onClick={() => setOpen(true)}>
          {action}
          <ChevronRight className="size-4" aria-hidden="true" />
        </ShellActionSurface>
      </div>
      {inferred ? (
        <p className="ui-text-helper-text text-muted-foreground" data-testid="portfolio-behavior-summary">
          Portfolio behavior: {inferred.summary}
        </p>
      ) : null}
      <AdaptiveDetailSurface
        open={open}
        onOpenChange={(next) => { if (!saving) setOpen(next); }}
        title={<span className="ui-text-section-label">{action}</span>}
        description={<span className="sr-only">3 quick questions paired with your portfolio holdings.</span>}
        surfaceClassName={styles.reviewSheet}
        bodyClassName="px-4"
        mobilePresentation="sheet"
        showMobileCloseButton
        desktopMaxWidthClassName="sm:!max-w-[34rem]"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.current?.focus();
        }}
      >
        {open ? (
          <div className="contents" data-one-type-scale="16-14-12">
          <QuickPersonaForm
            initial={preferences}
            model={model}
            onSavingChange={setSaving}
            onDone={() => setOpen(false)}
            onSave={async (updates) => {
              requireFinanceSession(context);
              const profile = await KaiProfileService.savePreferences({
                ...context,
                mode: "edit",
                updates,
                beforeEffect: async () => requireFinanceSession(context),
              });
              requireFinanceSession(context);
              onSaved(profile.preferences);
              return profile.preferences;
            }}
          />
          </div>
        ) : null}
      </AdaptiveDetailSurface>
    </div>
  );
}
