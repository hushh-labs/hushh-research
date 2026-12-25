"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useMediaQuery } from "@hushh/morphy/ui/use-media-query";
import { CheckIcon, ChevronDown, Cloud, Laptop } from "@/components/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { CHAT_MODEL_PICKER_CLASSNAME } from "@/components/agent/chat-message-styles";
import { formatOwnerModelDisplayLabel, OneModelProviderIcon } from "@/components/agent/one-model-connection";
import { focusModelSearch, matchesModel, MODEL_SEARCH_MIN, ModelSearchField, noModelMatch } from "@/components/agent/model-search-field";
import { usePuppyModelMenu, type PuppyModelMenu } from "@/lib/agent/puppy-model-menu";
import type { ModelPreference } from "@/lib/services/model-preference-service";
import { watchPuppyPairing, type PuppyLinkState } from "@/lib/services/puppy-link-store";
import { cn } from "@/lib/utils";

type Surface = "one" | "puppy";

type Props = {
  surface: Surface;
  preference: ModelPreference | null;
  saving: boolean;
  disabled?: boolean;
  puppyLive: boolean;
  puppyState: PuppyLinkState | null;
  onSurfaceChange: (surface: Surface) => void;
  onModelChange: (model: string) => void;
  onPuppyHost?: (host: HTMLDivElement | null) => void;
  /** The linked computer's models, listed beside the cloud ones. */
  puppyModels?: PuppyModelMenu;
  onOpenChange?: (open: boolean) => void;
};

const linkLabels = {
  live: "Ready", quiet: "Paired", unlinked: "Not paired",
  revoked: "Not paired", unavailable: "Unavailable",
} satisfies Record<PuppyLinkState, string>;

const row = "flex w-full min-h-11 items-center gap-2.5 rounded-[14px] px-3 py-2 text-left text-sm font-medium hover:bg-foreground/5 aria-selected:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary disabled:opacity-50";
const heading = "px-3 py-2 text-xs font-medium text-muted-foreground";
const pill = "shrink-0 rounded-full bg-foreground/[0.06] px-2 py-1 text-xs font-medium text-muted-foreground";

export function ModelRuntimeCombobox({
  surface, preference, saving, disabled, puppyLive, puppyState,
  onSurfaceChange, onModelChange, onPuppyHost, puppyModels, onOpenChange,
}: Props) {
  const popupId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const mobile = useMediaQuery("(max-width: 639px)");
  const list = useRef<HTMLDivElement>(null);
  const puppy = surface === "puppy";
  const choices = preference?.choices ?? [];
  const effective = preference?.effective_model;
  const current = choices.find(choice => choice.model_id === effective);
  const cloudLabel = current?.label || (effective
    ? formatOwnerModelDisplayLabel(preference?.effective_provider, effective)
    : "One");
  const label = puppy ? "Puppy One" : cloudLabel;
  const status = !puppyLive ? "Coming soon" : puppyState ? linkLabels[puppyState] : "Checking...";

  const unpaired = puppyLive && (puppyState === "unlinked" || puppyState === "revoked");
  const offered = usePuppyModelMenu(puppyLive ? puppyModels : undefined).offer;
  const offer = unpaired ? null : offered;
  const local = offer?.models ?? [];
  const puppyName = unpaired ? "Connect your Puppy" : "Puppy One";
  const searchable = choices.length + (current ? 0 : 1) + (local.length || 1) >= MODEL_SEARCH_MIN;
  const shown = choices.filter(choice => matchesModel(query, choice.label, choice.model_id));
  const cloudShown = !current && matchesModel(query, cloudLabel);
  const localShown = local.filter(id => matchesModel(query, id));
  const puppyShown = local.length ? localShown.length > 0 : matchesModel(query, puppyName, "Puppy One", "On-device");

  function changeOpen(next: boolean) {
    setOpen(next);
    if (next) setQuery("");
    puppyModels?.setOpen(next);
    onOpenChange?.(next);
  }

  function select(next: Surface, model?: string) {
    changeOpen(false);
    if (next === "one") puppyModels?.pick(null);
    if (surface !== next) onSurfaceChange(next);
    if (model && model !== effective && !saving) onModelChange(model);
  }

  // The Puppy chat settles the pick: it confirms a change of model first.
  function selectLocal(id: string) {
    if (!puppy || id !== offer?.selected) puppyModels?.pick(id);
    select("puppy");
  }

  function firstOption() {
    return list.current?.querySelector<HTMLButtonElement>('[role="option"]:enabled');
  }

  function focusSelected() {
    const target = list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]') ?? firstOption();
    target?.focus({ preventScroll: true });
    return Boolean(target);
  }

  function focusOnOpen(event: Event) {
    if (focusModelSearch(event, list.current?.parentElement ?? null, focusSelected)) return;
    if (focusSelected()) event.preventDefault();
  }

  // The workspace subscribes on open, so the closed picker can have no state
  // even when the store has a cached unpaired result.
  const pairingOpen = open && puppyLive && (puppyState === null || unpaired);
  useEffect(() => (pairingOpen ? watchPuppyPairing() : undefined), [pairingOpen]);

  useEffect(() => () => puppyModels?.setOpen(false), [puppyModels]);

  // Models can arrive after the menu opened and replace the row that held the
  // focus. Put it back, unless the person has moved on in the menu.
  const listFocus = useRef(focusOnOpen);
  useEffect(() => { listFocus.current = focusOnOpen; });
  useEffect(() => {
    const held = document.activeElement;
    if (open && local.length && (held === document.body || held?.matches('[role="option"][aria-selected="true"]')))
      listFocus.current(new Event("focus"));
  }, [open, local.length]);

  // Puppy's controls are React portals from the retained transcript. Radix sees
  // them as outside this layer even when their trigger sits inside the list.
  function keepPuppyControls(event: Event) {
    if (puppy && event.target instanceof Element &&
      event.target.closest("[data-puppy-inline-picker]")) {
      event.preventDefault();
    }
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]:enabled'));
    const index = options.indexOf(event.target as HTMLButtonElement);
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const next = event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 :
      step ? (index + step + options.length) % options.length : -1;
    if (next >= 0) {
      event.preventDefault();
      options[next]?.focus();
    }
  }

  const trigger = (
    <button type="button" role="combobox" aria-expanded={open} aria-controls={popupId} aria-haspopup="dialog"
      disabled={disabled} aria-busy={saving || undefined} aria-label={"Model and runtime, " + label}
      data-testid="agent-chat-model-picker" title={label}
      onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          changeOpen(true);
        }
      }}
      className={cn(CHAT_MODEL_PICKER_CLASSNAME, "inline-flex min-w-11 w-fit max-w-[min(30vw,12rem)] items-center justify-center gap-[clamp(0.25rem,0.7vw,0.375rem)] px-[clamp(0.5rem,2vw,0.75rem)] max-[380px]:w-11 max-[380px]:px-0")}>
      {puppy ? <Laptop aria-hidden className="size-4 shrink-0" /> :
        effective ? <OneModelProviderIcon providerKey={preference?.effective_provider} modelId={effective} /> :
        <Cloud aria-hidden className="size-4 shrink-0" />}
      <span className="hidden truncate lg:block">{label}</span>
      <span className="truncate max-[380px]:hidden lg:hidden">{puppy ? "Puppy" : label.replace(/^Gemini (?:4 )?/, "")}</span>
      <ChevronDown aria-hidden className="size-3 shrink-0 max-[380px]:hidden" />
    </button>
  );

  const statusPill = <span className={cn(pill, puppyLive && puppyState === "live" && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300")}>{status}</span>;

  // Preserve a return to the running cloud connection even with no writable catalog.
  const content = (
    <>
      {searchable && <ModelSearchField value={query} onChange={setQuery} className="rounded-[14px]"
        onEnterList={() => firstOption()?.focus()} onPickFirst={() => firstOption()?.click()} />}
      <div ref={list} role="listbox" aria-label="Model and runtime" onKeyDown={navigate}
        className={cn(searchable && "max-h-[min(50dvh,24rem)] overflow-y-auto overscroll-contain")}>
        {(cloudShown || shown.length > 0) && <div role="group" aria-label="Cloud">
          <div className={heading}>Cloud</div>
          {cloudShown && (
            <button type="button" role="option" aria-selected={!puppy} tabIndex={puppy ? -1 : 0} className={row} onClick={() => select("one")}>
              <Cloud aria-hidden className="size-4" />
              <span className="flex-1 truncate">{cloudLabel}</span>
              {!puppy && <CheckIcon aria-hidden className="size-4" />}
            </button>
          )}
          {shown.map(choice => {
            const active = !puppy && choice === current;
            return (
              <button key={choice.model_id} type="button" role="option" aria-selected={active} tabIndex={active ? 0 : -1}
                disabled={choice !== current && (saving || preference?.verification === "unverified")} className={row}
                onClick={() => select("one", choice.model_id)}>
                <OneModelProviderIcon modelId={choice.model_id} providerKey={choice === current ? preference?.effective_provider : undefined} />
                <span className="min-w-0 flex-1 break-words">{choice.label}</span>
                {active && choice.is_default && preference?.verification !== "unverified" &&
                  <span className={pill}>Default</span>}
                {active && <CheckIcon aria-hidden className="size-4 shrink-0" />}
              </button>
            );
          })}
        </div>}
        {puppyShown && <div role="group" aria-label="On-device" className="mt-1.5 border-t border-border/60 pt-1.5 first:mt-0 first:border-t-0 first:pt-0">
          <div className={cn(heading, "flex items-center justify-between gap-2", local.length > 0 && "py-1")}>
            On-device{local.length > 0 && statusPill}
          </div>
          {local.length ? localShown.map(id => {
            const active = puppy && id === offer?.selected;
            return (
              <button key={id} type="button" role="option" data-local-model aria-selected={active} tabIndex={active ? 0 : -1}
                disabled={puppy && offer?.locked} className={row} onClick={() => selectLocal(id)}>
                <Laptop aria-hidden className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{id}</span>
                {active && <CheckIcon aria-hidden className="size-4 shrink-0" />}
              </button>
            );
          }) : (
            <button type="button" role="option" aria-selected={puppy} tabIndex={puppy ? 0 : -1} className={row} onClick={() => select("puppy")}>
              <Laptop aria-hidden className="size-4 shrink-0" />
              <span className="min-w-0 flex-1">
                {puppyName}
                {offer?.selected && <span className="block truncate text-xs font-normal text-muted-foreground">{offer.selected}</span>}
              </span>
              {statusPill}
              {puppy && <CheckIcon aria-hidden className="size-4 shrink-0" />}
            </button>
          )}
        </div>}
      </div>
      {!cloudShown && !puppyShown && shown.length === 0 && noModelMatch}
      {offer && (offer.note || offer.loading) && (
        <div className="px-3 py-2 text-xs leading-5 text-muted-foreground">
          <p role="status">{offer.note || "Checking your computer for models."}</p>
          {offer.retry && <button type="button" className="min-h-11 font-medium text-primary" onClick={offer.retry}>Try again</button>}
        </div>
      )}
      {puppy && puppyLive && <div data-puppy-inline-picker ref={onPuppyHost} className="min-w-0 empty:hidden" />}
    </>
  );

  return mobile ? (
    <Sheet open={open} onOpenChange={changeOpen}>
      <SheetTrigger asChild>{trigger}</SheetTrigger>
      <SheetContent id={popupId} side="bottom" aria-describedby={undefined} showCloseButton={false}
        onInteractOutside={keepPuppyControls} onOpenAutoFocus={focusOnOpen} className="gap-0 overflow-y-auto rounded-t-[20px] p-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        <SheetTitle className="sr-only">Model and runtime</SheetTitle>
        {content}
      </SheetContent>
    </Sheet>
  ) : (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent id={popupId} align="end" sideOffset={8} onInteractOutside={keepPuppyControls} onOpenAutoFocus={focusOnOpen}
        aria-label="Model and runtime" className="max-h-[var(--radix-popover-content-available-height)] w-80 overflow-y-auto rounded-[20px] p-1.5">
        {content}
      </PopoverContent>
    </Popover>
  );
}
