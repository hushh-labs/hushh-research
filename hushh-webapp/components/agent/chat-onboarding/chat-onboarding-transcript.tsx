"use client";

import { cx } from "@/components/one-ui/onboarding/cx";
import { Headline } from "@/components/one-ui/onboarding/Headline";
import onboarding from "@/components/one-ui/onboarding/onboarding.module.css";
import s from "@/components/one-ui/account-setup/account-setup.module.css";
import { useState } from "react";
import { X } from "@/components/icons";
import { OneNameForm } from "@/components/agent/one-name-form";
import type { ChatOnboardingController } from "@/lib/agent/chat-onboarding/use-chat-onboarding";

export const FIRST_CHAT_QUESTION = "Hi, I'm One. What would you like to call me?";

export function FirstChatGreeting({ controller }: { controller: ChatOnboardingController }) {
  const [custom, setCustom] = useState(false);
  return (
    <section aria-label="Name your private agent" className={cx(s.screen, onboarding.screen, s.greeting)}>
      <div className={cx(s.head, onboarding.head)}>
        <Headline first="Set up" word="One" />
        <div className={s.sub}><p className={s.s}>{FIRST_CHAT_QUESTION}</p></div>
      </div>
      <div className={s.form}>
        <div className={cx(s.field, s.tabs)} role="group" aria-label="Quick picks">
        {(["One", "Jack", "Sam", "Custom"] as const).map((name) => (
          <button key={name} type="button" disabled={controller.busy}
            aria-expanded={name === "Custom" ? custom : undefined}
            onClick={() => name === "Custom" ? setCustom(!custom) : controller.choose(name)}
            className={(custom ? name === "Custom" : name === "One") ? s.sel : undefined}>
            {name}
          </button>
        ))}
      </div>
      {custom && <div className={s.nameField}>
        <OneNameForm setup focusOnMount busy={controller.busy} onSave={controller.choose} />
      </div>}
      {controller.error && <p role="alert" className="mt-2 text-sm text-destructive">Couldn’t save the name. Try again.</p>}
      </div>
    </section>
  );
}

/** A light, dismissible tip for the first few days. Tapping it fills the composer. */
export function ChatOnboardingDailyTip({
  tip,
  onUse,
  onDismiss,
}: {
  tip: string;
  onUse: (prompt: string) => void;
  onDismiss: () => void;
}) {
  return (
    <div
      data-testid="chat-onboarding-daily-tip"
      className="mx-auto flex w-full max-w-2xl items-start gap-1 rounded-2xl border border-[color:var(--profile-pane-hair)] bg-[color:var(--app-card-surface-default)] p-2 text-muted-foreground shadow-[0_2px_10px_rgba(0,0,0,0.04)]"
    >
      <button
        type="button"
        onClick={() => onUse(tip)}
        className="min-h-11 min-w-0 flex-1 rounded-xl px-2 py-1.5 text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60"
      >
        <span data-profile-role="group-label" className="block text-foreground">
          Tip of the day
        </span>
        <span data-profile-role="description" className="mt-1 block break-words">
          Try asking “{tip}”
        </span>
      </button>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss tip"
        className="grid size-11 shrink-0 place-items-center rounded-xl transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent)]/60"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
