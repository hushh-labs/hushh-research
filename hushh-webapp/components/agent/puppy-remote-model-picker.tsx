"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Laptop, Loader2 } from "@/components/icons";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@hushh/morphy/ui/morphy";
import { usePuppyCatalog, type PuppyCatalog } from "@/lib/agent/use-puppy-catalog";
import { cn } from "@/lib/utils";
import { focusModelSearch, matchesModel, MODEL_SEARCH_MIN, ModelSearchField, noModelMatch } from "@/components/agent/model-search-field";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";

export type ModelScope = "chat" | "global";
export type PuppyMachineState = "live" | "quiet" | "unavailable";

const STATE_DOT: Record<PuppyMachineState, string> = {
  live: "bg-[color:var(--app-success)]",
  quiet: "bg-[color:var(--app-warning)]",
  unavailable: "bg-muted-foreground/40",
};

export function machineStateSentence(state: PuppyMachineState, machine: string): string {
  const Machine = machine.charAt(0).toUpperCase() + machine.slice(1);
  if (state === "live") return `${Machine} is online.`;
  if (state === "quiet") return `${Machine} hasn't checked in recently. Open Puppy on it to reconnect.`;
  return `${Machine} isn't reachable right now. Open Puppy on it to reconnect.`;
}

/** Use a model for this chat, or make it the machine's default. */
export function ModelScopeDialog({ choice, hasTurns, pending, onCancel, onConfirm }: {
  choice: string | null;
  hasTurns: boolean;
  pending: boolean;
  onCancel: () => void;
  onConfirm: (scope: ModelScope) => void;
}) {
  const [scope, setScope] = useState<ModelScope>("chat");
  useEffect(() => { if (choice) setScope("chat"); }, [choice]);
  return (
    <Dialog modal open={Boolean(choice)} onOpenChange={(value) => { if (!value) onCancel(); }}>
      <DialogContent data-puppy-model-scope className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Use {choice}?</DialogTitle>
          <DialogDescription>Pick where this model applies. An answer already running keeps its model.</DialogDescription>
        </DialogHeader>
        <fieldset className="space-y-2" aria-label="Model change scope">
          {([["chat", "This chat", "Use it for the next message here."], ["global", "Every new chat", "Make it the default on this machine."]] as const).map(([value, title, detail]) => (
            <label key={value} className="flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border px-3 text-sm">
              <input type="radio" name="puppy-model-scope" checked={scope === value} onChange={() => setScope(value)} />
              <span><strong>{title}</strong><span className="block text-xs text-muted-foreground">{detail}</span></span>
            </label>
          ))}
        </fieldset>
        {hasTurns && scope === "global" ? <p className="text-xs text-muted-foreground">This chat keeps its current model.</p> : null}
        <DialogFooter>
          <Button variant="muted" onClick={onCancel}>Cancel</Button>
          <Button disabled={pending} onClick={() => onConfirm(scope)}>Use this model</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The model list, which keeps showing the last list it had while it checks again. */
function ModelList({ catalog, selected, loading, locked, machine, onPick }: {
  catalog: PuppyCatalog | null;
  selected: string | null;
  loading: boolean;
  /** An answer is running; its model is fixed until it ends. */
  locked: boolean;
  machine: string;
  onPick: (model: string) => void;
}) {
  const [query, setQuery] = useState("");
  const list = useRef<HTMLDivElement>(null);
  if (!catalog?.models.length) {
    return loading ? (
      <p className="flex min-h-10 items-center gap-2 px-2 text-xs text-muted-foreground" role="status">
        <Loader2 className="size-3.5 animate-spin" aria-hidden />Checking the models on {machine}…
      </p>
    ) : null;
  }
  const searchable = catalog.models.length >= MODEL_SEARCH_MIN;
  const shown = searchable ? catalog.models.filter(({ id }) => matchesModel(query, id)) : catalog.models;
  const first = () => list.current?.querySelector<HTMLButtonElement>("[data-model]:enabled");
  return (
    <>
    {searchable ? <ModelSearchField value={query} onChange={setQuery} className="rounded-xl"
      onEnterList={() => first()?.focus()} onPickFirst={() => first()?.click()} /> : null}
    <div ref={list} className="max-h-60 overflow-y-auto" aria-busy={loading || undefined}
      onKeyDown={(event) => {
        const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
        if (!step) return;
        const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-model]:enabled"));
        const at = rows.indexOf(event.target as HTMLButtonElement);
        if (at < 0) return;
        event.preventDefault();
        rows[(at + step + rows.length) % rows.length]?.focus();
      }}>
      {locked ? <p className="px-2 pb-1 text-xs text-muted-foreground">You can switch models after this answer.</p> : null}
      {shown.map(({ id }) => (
        <button key={id} type="button" data-model aria-current={selected === id ? "true" : undefined} disabled={locked}
          className="flex min-h-10 w-full items-center gap-2 rounded-xl px-2 text-left text-sm hover:bg-muted disabled:opacity-60 disabled:hover:bg-transparent"
          onClick={() => onPick(id)}>
          <span className="min-w-0 flex-1 truncate">{id}</span>
          {selected === id ? <Check className="size-4 shrink-0 text-[color:var(--app-accent)]" aria-label="Current" /> : null}
        </button>
      ))}
      {shown.length ? null : noModelMatch}
    </div>
    </>
  );
}

/** The linked machine's models, with the read's own plain-words status and retry. */
function ModelSection({ error, connectionMessage, onRetry, ...list }: Parameters<typeof ModelList>[0] & {
  error: string;
  connectionMessage: string;
  onRetry: () => void;
}) {
  return (
    <>
      <div className="flex min-h-8 items-center justify-between px-2">
        <p className="text-xs font-medium">Models on {list.machine}</p>
        {list.loading && list.catalog?.models.length ? <Loader2 className="size-3 animate-spin text-muted-foreground" aria-label="Checking for changes" /> : null}
      </div>
      <ModelList {...list} />
      {connectionMessage ? <p className="px-2 py-2 text-xs leading-5 text-muted-foreground" role="status">{connectionMessage}</p> : null}
      {error ? <p className="px-2 py-2 text-xs leading-5 text-muted-foreground" role="status">{error}</p> : null}
      {error && !list.loading ? (
        <button type="button" className="min-h-8 px-2 text-xs font-medium text-[color:var(--app-accent)]" onClick={onRetry}>Try again</button>
      ) : null}
    </>
  );
}

/**
 * The Puppy header chip: which machine, whether it is ready, and which local
 * model answers. Opening it shows the machine's reported local models (never a
 * cloud model) and any chat details passed as `footer`.
 */
export function PuppyRemoteModelPicker({
  hushhId, deviceId, vaultOwnerToken, chatModel, busy, hasTurns, onChatModel, onGlobalModel,
  active = true, machineState = "unavailable", machine = "your computer", lastKnownModel = null, footer, memoryPhrase, onOpenChange,
}: {
  hushhId: string | null;
  deviceId: string | null;
  vaultOwnerToken: string | null;
  chatModel: string | null;
  busy: boolean;
  hasTurns: boolean;
  onChatModel: (model: string, catalogVersion: string) => void;
  onGlobalModel: (previousDefault: string, catalog: PuppyCatalog) => void;
  active?: boolean;
  machineState?: PuppyMachineState;
  machine?: string;
  /** The model the machine last reported running, shown until a list arrives. */
  lastKnownModel?: string | null;
  footer?: ReactNode;
  /** The provider memory grant in words, read into the chip's accessible name. */
  memoryPhrase?: string;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpenState] = useState(false);
  const setOpen = (next: boolean) => { setOpenState(next); onOpenChange?.(next); };
  const [choice, setChoice] = useState<string | null>(null);
  const choiceAfterClose = useRef<string | null>(null);
  const { catalog, loading, error, noLocalModel, connectionMessage, pending, load, applyGlobal } = usePuppyCatalog({ hushhId, deviceId, vaultOwnerToken, machine, enabled: active,
    prefetch: active && (machineState === "live" || machineState === "quiet") });

  useEffect(() => {
    if (active) return;
    choiceAfterClose.current = null;
    setOpenState(false);
    setChoice(null);
  }, [active]);
  useEffect(() => { if (active && open) void load(); }, [active, open, load]);

  function confirm(scope: ModelScope) {
    const model = choice;
    setChoice(null);
    if (!active || !model || !catalog || !catalog.models.some(({ id }) => id === model)) return;
    if (scope === "chat") onChatModel(model, catalog.catalogVersion);
    else void applyGlobal(model, onGlobalModel);
  }

  // The heartbeat model can be a cloud one; never show it once the machine says it has no local model.
  const selected = chatModel ?? catalog?.defaultModel ?? (noLocalModel ? null : lastKnownModel);
  const Machine = machine.charAt(0).toUpperCase() + machine.slice(1);
  const trigger = {
    type: "button" as const,
    "data-testid": "puppy-header-chip",
    "aria-label": ["Choose Puppy model", memoryPhrase].filter(Boolean).join(". "),
    "aria-busy": pending,
    title: [selected, machine, memoryPhrase].filter(Boolean).join(" · "),
    disabled: !active || !hushhId,
  };
  const label = (
    <>
      <span className={cn("size-2 shrink-0 rounded-full", STATE_DOT[machineState])} aria-hidden />
      <span className="sr-only">{Machine}. </span>
      <span className="min-w-0 truncate font-medium" title={selected ?? undefined}>{selected ? selected.slice(selected.lastIndexOf("/") + 1) : "Choose model"}</span>
      {pending ? <Loader2 className="size-3 shrink-0 animate-spin text-muted-foreground" aria-label="Model change pending" /> : null}
      <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
    </>
  );
  return (
    <>
      <Popover open={active && open} onOpenChange={setOpen}>
        {/* Enabled whenever the agent is known: the memory grant inside is the
            agent's, so it must stay reachable mid-answer and with no device. */}
        <PopoverTrigger asChild>
          <ShellActionSurface {...trigger} variant="pill" wrapperClassName="min-w-0 max-w-full" contentClassName="justify-start"
            className="h-11 min-w-0 max-w-full px-3 text-xs font-normal sm:px-3 sm:text-sm">
            {label}
          </ShellActionSurface>
        </PopoverTrigger>
        <PopoverContent data-puppy-model-menu align="start" className="max-h-[var(--radix-popover-content-available-height)] w-[min(20rem,calc(100vw-2rem))] overflow-y-auto overscroll-contain p-2" aria-label="Available local models"
          onOpenAutoFocus={(event) => { focusModelSearch(event, event.currentTarget as HTMLElement | null); }}
          onCloseAutoFocus={(event) => {
            const picked = choiceAfterClose.current;
            if (!active || !picked) return;
            event.preventDefault();
            choiceAfterClose.current = null;
            setChoice(picked);
          }}>
          <div className="flex items-start gap-2 px-2 pb-2 pt-1">
            <Laptop className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
            <p className="text-xs leading-5 text-muted-foreground">{machineStateSentence(machineState, machine)}</p>
          </div>
          {deviceId && vaultOwnerToken ? (
            <ModelSection catalog={catalog} selected={selected} loading={loading} locked={busy} machine={machine}
              error={error} connectionMessage={connectionMessage} onRetry={() => void load()}
              onPick={(id) => { choiceAfterClose.current = id; setOpen(false); }} />
          ) : null}
          {footer ? <div className="mt-2 border-t border-border/60 pt-2">{footer}</div> : null}
        </PopoverContent>
      </Popover>
      <ModelScopeDialog choice={active ? choice : null} hasTurns={hasTurns} pending={pending}
        onCancel={() => setChoice(null)} onConfirm={confirm} />
    </>
  );
}
