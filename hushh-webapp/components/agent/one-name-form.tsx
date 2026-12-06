"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DEFAULT_ONE_NAME, normalizeOneName, ONE_NAME_MAX_LENGTH } from "@/lib/agent/one-name-preference";

export function OneNameForm({
  initialName = "",
  onSave,
  busy,
  allowReset = false,
  focusOnMount = false,
}: {
  initialName?: string;
  onSave: (name: string) => void;
  busy: boolean;
  allowReset?: boolean;
  focusOnMount?: boolean;
}) {
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(initialName);
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    if (focusOnMount) input.current?.focus();
  }, [focusOnMount]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const normalized = normalizeOneName(name);
    setInvalid(!normalized);
    if (normalized) onSave(normalized);
  }

  return (
    <form className="grid gap-2" onSubmit={submit}>
      <label className="text-sm font-medium" htmlFor={inputId}>Name for your private agent</label>
      <Input
        ref={input}
        id={inputId}
        value={name}
        onChange={(event) => {
          setName(event.target.value);
          setInvalid(false);
        }}
        maxLength={ONE_NAME_MAX_LENGTH}
        autoComplete="off"
        aria-invalid={invalid}
        aria-describedby={invalid ? `${inputId}-error` : undefined}
        disabled={busy}
      />
      {invalid ? <p id={`${inputId}-error`} role="alert" className="text-sm text-destructive">Use letters, numbers, spaces, apostrophes, periods, or hyphens.</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || !name.trim()}>{busy ? "Saving…" : "Save name"}</Button>
        {allowReset && initialName !== DEFAULT_ONE_NAME ? (
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onSave(DEFAULT_ONE_NAME)}>
            Reset to One
          </Button>
        ) : null}
      </div>
    </form>
  );
}
