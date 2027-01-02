"use client";

import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { NativeDockPortProvider } from "./native-dock-port";

type Dock = {
  chatVoiceHost: HTMLDivElement | null;
  setChatVoiceHost: (host: HTMLDivElement | null) => void;
  host: HTMLDivElement | null;
  setHost: (host: HTMLDivElement | null) => void;
  extrasHost: HTMLDivElement | null;
  setExtrasHost: (host: HTMLDivElement | null) => void;
  hasClaim: boolean;
  composerVisible: boolean;
  suppressed: boolean;
  claim: (id: symbol, visible: boolean, suppressed: boolean) => void;
  release: (id: symbol) => void;
};

const DockContext = createContext<Dock | null>(null);
const VoiceSurfaceContext = createContext<{ persistent: boolean; expectsComposer: boolean }>({
  persistent: false,
  expectsComposer: false,
});

/** Presentation only. Drafts, submission and microphone ownership stay with
 * their existing feature authorities; nothing is copied into a shell store. */
export function AgentDockProvider({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [chatVoiceHost, setChatVoiceHost] = useState<HTMLDivElement | null>(null);
  const [extrasHost, setExtrasHost] = useState<HTMLDivElement | null>(null);
  const [hasClaim, setHasClaim] = useState(false);
  const [composerVisible, setComposerVisible] = useState(false);
  const [suppressed, setSuppressed] = useState(false);
  const current = useRef<symbol | null>(null);
  const claim = useCallback((id: symbol, visible: boolean, suppress: boolean) => {
    current.current = id;
    setHasClaim(true);
    setComposerVisible(visible);
    setSuppressed(suppress);
  }, []);
  const release = useCallback((id: symbol) => {
    if (current.current !== id) return;
    current.current = null;
    setHasClaim(false);
    setComposerVisible(false);
    setSuppressed(false);
  }, []);
  const value = useMemo<Dock>(
    () => ({ host, setHost, chatVoiceHost, setChatVoiceHost, extrasHost, setExtrasHost, hasClaim, composerVisible, suppressed, claim, release }),
    [host, chatVoiceHost, extrasHost, hasClaim, composerVisible, suppressed, claim, release],
  );
  return <DockContext.Provider value={value}><NativeDockPortProvider>{children}</NativeDockPortProvider></DockContext.Provider>;
}

export function AgentDockVoiceBoundary({
  children,
  expectsComposer = false,
}: {
  children: ReactNode;
  expectsComposer?: boolean;
}) {
  const value = useMemo(
    () => ({ persistent: true, expectsComposer }),
    [expectsComposer],
  );
  return <VoiceSurfaceContext.Provider value={value}>{children}</VoiceSurfaceContext.Provider>;
}

export function useAgentDockSurface() {
  const dock = useContext(DockContext);
  const surface = useContext(VoiceSurfaceContext);
  return useMemo(() => {
    if (!surface.persistent || !dock) return null;
    // Once an active owner has claimed the dock, always respect its explicit
    // `composerVisible` flag (e.g. `false` when `showVoiceBar === true`).
    // Only fall back to inspecting mounted DOM children before a claim lands.
    if (dock.hasClaim || dock.composerVisible || !surface.expectsComposer) return dock;
    const hasMountedComposer = Boolean(
      dock.host?.querySelector("[data-agent-dock-owner]:not([hidden]):not([inert])"),
    );
    if (!hasMountedComposer) return dock;
    return { ...dock, composerVisible: true };
  }, [dock, surface.expectsComposer, surface.persistent]);
}

/** The canonical composer is projected into the same retained bar. Embedded
 * workspaces keep their local composer. A missing host is not a second input. */
export function AgentDockPortal({ enabled, active = true, routeActive = true, visible, suppressed = false, children }: {
  enabled: boolean;
  active?: boolean;
  routeActive?: boolean;
  visible: boolean;
  suppressed?: boolean;
  children: ReactNode;
}) {
  const effectiveActive = active && routeActive;
  const dock = useContext(DockContext);
  const id = useRef(Symbol("chat-composer"));
  const claim = dock?.claim;
  const release = dock?.release;
  useLayoutEffect(() => {
    if (!enabled || !effectiveActive || !claim || !release) return;
    const identity = id.current;
    claim(identity, visible, suppressed);
    return () => release(identity);
  }, [enabled, effectiveActive, visible, suppressed, claim, release]);
  if (!enabled) return children;
  // Placement belongs to the workspace lifetime, not the selected agent.
  // Keep each editor's node/selection while only the active owner claims and
  // exposes it. Moving between inline and portal children remounts the editor.
  return dock?.host ? createPortal(
    <div data-agent-dock-owner hidden={!effectiveActive} inert={!effectiveActive} className={effectiveActive ? "contents" : "hidden"}>
      {children}
    </div>, dock.host) : null;
}

/** Projects floating trays (staged attachments, queued prompts, review pills)
 * directly above the single-purpose Agent Bar pill so the pill never stretches
 * into a multi-row card while transcript clearance still measures the full stack. */
export function AgentDockExtrasPortal({
  enabled,
  active = true,
  routeActive = true,
  visible = true,
  children,
}: {
  enabled: boolean;
  active?: boolean;
  routeActive?: boolean;
  visible?: boolean;
  children: ReactNode;
}) {
  const effectiveActive = active && routeActive && visible;
  const dock = useContext(DockContext);
  if (!enabled) return children;
  const target = dock?.extrasHost ?? dock?.host ?? null;
  if (!target) return null;
  if (!effectiveActive || dock?.suppressed) return null;
  return createPortal(children, target);
}

export function useAgentDockHost() { return useContext(DockContext)?.host ?? null; }
export function useAgentDockState() { return useContext(DockContext); }

/** Retained inactive editors have no layout. Native measures the authored
 * active seat, never the first editor from another agent/conversation. */
export function activeAgentDockSeat(host: HTMLElement): HTMLElement | null {
  return host.querySelector<HTMLElement>("[data-agent-dock-owner]:not([hidden]):not([inert]) [data-agent-dock-embedded]");
}

/** Geometry only: include the retained voice panel as well as the form. The
 * hidden form's zero rectangle cannot describe the visible dock's occlusion. */
export function useAgentDockFrame() {
  const host = useAgentDockHost();
  return useMemo(() => host?.closest<HTMLDivElement>("[data-agent-bar-shell]") ?? null, [host]);
}
