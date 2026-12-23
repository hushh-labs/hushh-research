"use client";

import { useId, useRef, useState, type KeyboardEvent } from "react";
import { useMediaQuery } from "@hushh/morphy/ui/use-media-query";
import { CheckIcon, ChevronDown, Cloud, Laptop } from "@/components/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { CHAT_MODEL_PICKER_CLASSNAME } from "@/components/agent/chat-message-styles";
import { formatOwnerModelDisplayLabel, OneModelProviderIcon } from "@/components/agent/one-model-connection";
import type { ModelPreference } from "@/lib/services/model-preference-service";
import type { PuppyLinkState } from "@/lib/services/puppy-link-store";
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
  onOpenChange?: (open: boolean) => void;
};

const linkLabels = {
  live: "Ready", quiet: "Paired", unlinked: "Pair device",
  revoked: "Pair device", unavailable: "Unavailable",
} satisfies Record<PuppyLinkState, string>;

const row = "flex w-full min-h-11 items-center gap-2.5 rounded-[14px] px-3 py-2 text-left text-sm font-medium hover:bg-foreground/5 aria-selected:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary active:scale-[0.98] active:duration-0 disabled:opacity-50";
const heading = "px-3 py-2 text-xs font-medium text-muted-foreground";
const pill = "shrink-0 rounded-full bg-foreground/[0.06] px-2 py-1 text-xs font-medium text-muted-foreground";

export function ModelRuntimeCombobox({
  surface, preference, saving, disabled, puppyLive, puppyState,
  onSurfaceChange, onModelChange, onPuppyHost, onOpenChange,
}: Props) {
  const popupId = useId();
  const [open, setOpen] = useState(false);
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
  const status = !puppyLive ? "Coming soon" : puppyState ? linkLabels[puppyState] : "Checking…";

  function changeOpen(next: boolean) {
    setOpen(next);
    onOpenChange?.(next);
  }

  function select(next: Surface, model?: string) {
    changeOpen(false);
    if (surface !== next) onSurfaceChange(next);
    if (model && model !== effective && !saving) onModelChange(model);
  }

  function focusSelection(event: Event) {
    const target = list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    if (target) {
      event.preventDefault();
      target.focus({ preventScroll: true });
    }
  }

  // Puppy's controls are React portals from the retained transcript. Radix sees
  // them as outside this layer even when their trigger sits inside the list.
  function keepPuppyControls(event: Event) {
    if (puppy && event.target instanceof Element &&
      event.target.closest("[data-puppy-inline-picker], [data-puppy-model-menu]")) {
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
      className={cn(CHAT_MODEL_PICKER_CLASSNAME, "inline-flex items-center justify-center active:scale-[0.97] w-[96px] max-sm:gap-1 max-sm:px-2 max-[380px]:w-11 sm:w-[120px] lg:w-[168px] xl:w-[192px]")}>
      {puppy ? <Laptop aria-hidden className="size-4 shrink-0" /> :
        effective ? <OneModelProviderIcon providerKey={preference?.effective_provider} modelId={effective} /> :
        <Cloud aria-hidden className="size-4 shrink-0" />}
      <span className="hidden truncate lg:block">{label}</span>
      <span className="truncate max-[380px]:hidden lg:hidden">{puppy ? "Puppy" : label.replace(/^Gemini (?:4 )?/, "")}</span>
      <ChevronDown aria-hidden className="size-3 shrink-0 max-[380px]:hidden" />
    </button>
  );

  // Preserve a return to the running cloud connection even with no writable catalog.
  const content = (
    <>
      <div ref={list} role="listbox" aria-label="Model and runtime" onKeyDown={navigate}>
        <div role="group" aria-label="Cloud">
          <div className={heading}>Cloud</div>
          {!current && (
            <button type="button" role="option" aria-selected={!puppy} tabIndex={puppy ? -1 : 0} className={row} onClick={() => select("one")}>
              <Cloud aria-hidden className="size-4" />
              <span className="flex-1 truncate">{cloudLabel}</span>
              {!puppy && <CheckIcon aria-hidden className="size-4" />}
            </button>
          )}
          {choices.map(choice => {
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
        </div>
        <div role="group" aria-label="On-device" className="mt-1.5 border-t border-border/60 pt-1.5">
          <div className={heading}>On-device</div>
          <button type="button" role="option" aria-selected={puppy} tabIndex={puppy ? 0 : -1} className={row} onClick={() => select("puppy")}>
            <Laptop aria-hidden className="size-4 shrink-0" />
            <span className="flex-1">Puppy One</span>
            <span className={cn(pill, puppyLive && puppyState === "live" && "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300")}>{status}</span>
            {puppy && <CheckIcon aria-hidden className="size-4 shrink-0" />}
          </button>
        </div>
      </div>
      {puppy && puppyLive && <div data-puppy-inline-picker ref={onPuppyHost} className="min-w-0 empty:hidden" />}
    </>
  );

  return mobile ? (
    <Sheet open={open} onOpenChange={changeOpen}>
      <SheetTrigger asChild>{trigger}</SheetTrigger>
      <SheetContent id={popupId} side="bottom" aria-describedby={undefined} showCloseButton={false}
        onInteractOutside={keepPuppyControls} onOpenAutoFocus={focusSelection} className="gap-0 overflow-y-auto rounded-t-[20px] p-1.5 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        <SheetTitle className="sr-only">Model and runtime</SheetTitle>
        {content}
      </SheetContent>
    </Sheet>
  ) : (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent id={popupId} align="end" sideOffset={8} onInteractOutside={keepPuppyControls} onOpenAutoFocus={focusSelection}
        aria-label="Model and runtime" className="max-h-[var(--radix-popover-content-available-height)] w-80 overflow-y-auto rounded-[20px] p-1.5">
        {content}
      </PopoverContent>
    </Popover>
  );
}
