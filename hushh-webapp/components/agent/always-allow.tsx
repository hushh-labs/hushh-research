"use client";

import { useRef, useState } from "react";
import { Switch } from "@/components/ui/switch";
import { ALWAYS_ALLOW_LABELS, type AlwaysAllowCategory } from "@/lib/agent/approval-policy";
import { setAlwaysAllow, useAlwaysAllow } from "@/lib/agent/confirmation-tap-policy";
import { readVoicePreferences } from "@/lib/agent/voice-preferences";

type Props = { ownerId: string | null | undefined; category: AlwaysAllowCategory };

function useChoice(ownerId: Props["ownerId"], category: AlwaysAllowCategory) {
  const on = useAlwaysAllow(ownerId).includes(category);
  const [error, setError] = useState(false);
  const latest = useRef(0);
  const save = async (next: boolean) => {
    const attempt = ++latest.current;
    setError(false);
    const saved = await setAlwaysAllow(ownerId, category, next);
    if (latest.current === attempt) setError(!saved);
  };
  return { on, save, error };
}

/** On a card that can be allowed every time. Hidden when the person asked to always tap. */
export function AlwaysAllowToggle({ ownerId, category }: Props) {
  const { on, save, error } = useChoice(ownerId, category);
  if (!ownerId || readVoicePreferences(ownerId).requireTapConfirmation) return null;
  return (
    <label className="mt-2 flex min-h-11 cursor-pointer items-center justify-between gap-3 text-xs text-foreground/70">
      <span className="min-w-0">
        Always allow {ALWAYS_ALLOW_LABELS[category]}
        {error ? <span className="block" role="alert">Couldn’t save. Try again.</span> : null}
      </span>
      <Switch checked={on} onCheckedChange={save} data-testid="always-allow-toggle" />
    </label>
  );
}

/** Under a receipt for something sent without asking, with the way to be asked again. */
export function AutoAllowedNote({ ownerId, category }: Props) {
  const { on, save, error } = useChoice(ownerId, category);
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-foreground/70" data-testid="auto-allowed-note">
      <span>Auto-allowed</span>
      <span aria-hidden="true">·</span>
      {error ? <span role="alert">Couldn’t save. Try again.</span> : null}
      {on || error ? (
        <button type="button" onClick={() => { void save(false); }}
          aria-label={`Turn off always allow for ${ALWAYS_ALLOW_LABELS[category]}`}
          className="inline-flex min-h-11 cursor-pointer items-center font-medium text-[color:var(--app-accent)] outline-none focus-visible:underline">
          Turn off
        </button>
      ) : <span role="status">Turned off. One will ask next time.</span>}
    </p>
  );
}
