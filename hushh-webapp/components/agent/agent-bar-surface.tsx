"use client";

import { Children, createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ComponentPropsWithRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { BOTTOM_CHROME_COLUMN_CLASSNAME } from "@/components/app-ui/bottom-chrome-column";
import { cn } from "@/lib/utils";
import { useAgentDockSurface } from "./agent-dock";
import { useNativeDockPorts } from "./native-dock-port";

/**
 * Shared 3-slot Agent Dock geometry used by Chat composer, OneVoiceControl,
 * and CommandAgentBar so the leading left wave orb never shifts pixels when
 * switching tabs (`Chat` / `One` / `Connect` / `Feed`) or hosting modes.
 * Full 44x44px hit targets paint a crisp 36x36px (r=18px) inner circle.
 */
export const AGENT_DOCK_ROW_CLASSNAME =
  "flex min-h-[calc(var(--agent-dock-resting-height,3rem)-2px)] w-full min-w-0 items-center gap-2 py-px px-[var(--agent-dock-inline-padding,0.25rem)]";
export const AGENT_DOCK_TARGET_CLASSNAME =
  "group flex h-11 w-11 shrink-0 touch-manipulation items-center justify-center rounded-full transition-colors duration-[var(--motion-popover-enter-duration,150ms)] ease-[var(--motion-curve-enter,cubic-bezier(0.19,1,0.22,1))] motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-focus-ring)]";
export const AGENT_DOCK_ORB_BASE_CLASSNAME =
  "pointer-events-none flex size-9 items-center justify-center rounded-full transition-[background-color,color,opacity] duration-[var(--motion-popover-enter-duration,150ms)] ease-[var(--motion-curve-enter,cubic-bezier(0.19,1,0.22,1))] group-active:opacity-85 motion-reduce:transition-none";
export const AGENT_DOCK_ORB_ACCENT_CLASSNAME = cn(
  AGENT_DOCK_ORB_BASE_CLASSNAME,
  "bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] shadow-[inset_0_1px_0_rgba(255,255,255,0.28),0_3px_10px_-3px_color-mix(in_srgb,var(--app-accent)_44%,transparent)]",
);
export const AGENT_DOCK_ORB_NEUTRAL_CLASSNAME = cn(
  AGENT_DOCK_ORB_BASE_CLASSNAME,
  "border border-foreground/[0.06] bg-foreground/[0.055] group-hover:bg-foreground/[0.09] dark:border-white/[0.08] dark:bg-white/[0.08] dark:group-hover:bg-white/[0.13]",
);
export const AGENT_DOCK_ORB_MUTED_CLASSNAME = cn(
  AGENT_DOCK_ORB_BASE_CLASSNAME,
  "bg-foreground/[0.055] text-[color:var(--app-tertiary-label)] opacity-65 dark:bg-white/[0.08]",
);

type BarPress = ComponentPropsWithRef<"div">["onPointerDown"];
type VoiceSeat = {
  host: HTMLDivElement | null;
  hasVoiceOccupant: boolean;
  setVoiceOccupant: (occupied: boolean) => void;
  registerPress: (handler: BarPress) => () => void;
};
const VoiceSeatContext = createContext<VoiceSeat | undefined>(undefined);

/** Voice adapters retain their layout wrapper, but the persistent shell alone
 * owns the measured dock frame while they render into its authored seat. */
export function useRetainedAgentBarFrame(): boolean {
  return useContext(VoiceSeatContext) !== undefined;
}

/** The shell owns the presentation lifetime; changing the voice backend must
 * not replace Chat's portal target, textarea, selection or undo history. Voice
 * owners project only their controls here, and retain their own panels/actions. */
export function RetainedAgentBar({ children }: { children: ReactNode }) {
  const [seat, setSeat] = useState<HTMLDivElement | null>(null);
  const [voiceOccupants, setVoiceOccupants] = useState(0);
  const dock = useAgentDockSurface();
  const press = useRef<BarPress>(undefined);
  const registerPress = useCallback((handler: BarPress) => {
    press.current = handler;
    return () => { if (press.current === handler) press.current = undefined; };
  }, []);
  const setVoiceOccupant = useCallback((occupied: boolean) => {
    setVoiceOccupants((count) => Math.max(0, count + (occupied ? 1 : -1)));
  }, []);
  const voiceSeat = useMemo(
    () => ({ host: seat, hasVoiceOccupant: voiceOccupants > 0, setVoiceOccupant, registerPress }),
    [seat, voiceOccupants, setVoiceOccupant, registerPress],
  );
  return <VoiceSeatContext.Provider value={voiceSeat}>
    <div data-agent-bar-shell data-agent-bar-retained className="relative flex w-full min-w-0 flex-col">
      {children}
      <div
        ref={dock?.setExtrasHost}
        data-agent-bar-composer-extras
        className={cn("pointer-events-auto min-w-0 empty:hidden", BOTTOM_CHROME_COLUMN_CLASSNAME)}
      />
      <AgentBarSurface retained data-testid="one-voice-agent-bar" data-agent-dock="one-agent-dock" role="group" aria-label="Agent One"
        onPointerDown={event => press.current?.(event)}>
        <div ref={setSeat} className="flex w-full min-w-0 items-center" />
      </AgentBarSurface>
    </div>
  </VoiceSeatContext.Provider>;
}

/** One presentation for voice capture and Chat input; no routing or microphone authority. */
export function AgentBarSurface({ className, children, embedded = false, retained = false, ...props }: ComponentPropsWithRef<"div"> & { embedded?: boolean; retained?: boolean }) {
  const voiceSeat = useContext(VoiceSeatContext);
  const dock = useAgentDockSurface();
  const composerVisible = dock?.composerVisible ?? false;
  const suppressed = dock?.suppressed ?? false;
  const attachHost = dock?.setHost;
  const native = useNativeDockPorts();
  const nativeOwned = native?.owned === true;
  useLayoutEffect(() => {
    if (!voiceSeat || embedded || retained) return;
    voiceSeat.setVoiceOccupant(true);
    return () => {
      voiceSeat.setVoiceOccupant(false);
    };
  }, [voiceSeat, embedded, retained]);
  useLayoutEffect(() => {
    if (!voiceSeat || embedded || retained) return;
    return voiceSeat.registerPress(props.onPointerDown);
  }, [voiceSeat, embedded, retained, props.onPointerDown]);
  // This is an explicitly authored presentation slot, not DOM-derived action
  // mapping. Embedded Chat always renders into the retained composer seat.
  if (!embedded && !retained && voiceSeat !== undefined) {
    return voiceSeat.host ? createPortal(<div {...props} data-testid={undefined} data-agent-dock={undefined} role={undefined} aria-label={undefined} onPointerDown={undefined}
      className={cn("flex w-full min-w-0 items-center", className)}>{children}</div>, voiceSeat.host) : null;
  }
  const hasVoiceSlotContent = retained
    ? Boolean(voiceSeat?.hasVoiceOccupant)
    : Children.count(children) > 0;
  const hasComposerSlotContent = Boolean(
    dock?.hasClaim || dock?.host?.querySelector("[data-agent-dock-owner]:not([hidden]):not([inert])"),
  );
  // Never paint an empty floating capsule when both voice and composer slots are empty/hidden.
  const emptyDockShell = Boolean(
    dock &&
      !embedded &&
      !nativeOwned &&
      !suppressed &&
      !(composerVisible ? hasComposerSlotContent : hasVoiceSlotContent),
  );
  const shellHidden = Boolean(suppressed || emptyDockShell || props.hidden);
  return (
    <div
      {...props}
      onClick={(event) => {
        props.onClick?.(event);
        if (event.defaultPrevented) return;
        if (!(composerVisible || embedded)) return;
        const target = event.target;
        // Ignore React synthetic clicks bubbling from portaled sheets/popovers/dialogs
        // (e.g. tapping the attachment sheet overlay or body must never focus textarea).
        if (!(target instanceof Node) || !event.currentTarget.contains(target)) {
          return;
        }
        if (
          target instanceof Element &&
          target.closest(
            'button, a, input, select, textarea, [role="button"], [role="menuitem"], [data-slot="popover-trigger"], [data-slot="dialog-trigger"], [data-slot="sheet-trigger"], .agent-chat-composer-actions',
          )
        ) {
          return;
        }
        const textarea = event.currentTarget.querySelector<HTMLTextAreaElement>(
          "textarea:not(:disabled)",
        );
        textarea?.focus({ preventScroll: true });
      }}
      data-agent-dock-surface={dock ? (composerVisible ? "text" : "voice") : undefined}
      data-agent-dock-empty={emptyDockShell || undefined}
      data-native-dock-owned={nativeOwned || undefined}
      data-agent-dock-embedded={embedded || undefined}
      hidden={shellHidden}
      inert={suppressed || emptyDockShell || props.inert || nativeOwned}
      aria-hidden={nativeOwned ? true : props["aria-hidden"]}
      style={embedded && nativeOwned ? { ...props.style, visibility: "hidden", height: native?.height } : props.style}
      className={cn(
        !embedded && !nativeOwned && "bottom-chrome-surface",
        !embedded && "min-h-12",
        "pointer-events-auto relative flex items-center overflow-hidden rounded-full transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none",
        dock && "min-h-[var(--agent-dock-resting-height)] rounded-[1.875rem]",
        BOTTOM_CHROME_COLUMN_CLASSNAME,
        className,
        shellHidden && "hidden",
        dock && nativeOwned && "!bg-transparent !shadow-none !ring-0",
      )}
    >
      {dock ? <>
        <div
          data-agent-dock-voice
          hidden={composerVisible || nativeOwned}
          inert={composerVisible || nativeOwned}
          className={cn(
            "flex w-full min-w-0 items-center",
            (composerVisible || nativeOwned) && "hidden",
          )}
        >
          {children}
        </div>
        {nativeOwned && !composerVisible ? <div aria-hidden style={{ height: native?.height }} className="w-full" /> : null}
        <div
          ref={attachHost}
          data-agent-dock-composer
          hidden={!composerVisible}
          inert={!composerVisible}
          className={cn("w-full min-w-0", !composerVisible && "hidden")}
        />
      </> : children}
    </div>
  );
}
