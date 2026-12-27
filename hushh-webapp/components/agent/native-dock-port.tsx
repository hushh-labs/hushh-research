"use client";

import { createContext, useContext, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { DockEvent, DockProjection, DockLayout } from "@/lib/capacitor/native-dock";

export type NativeDockPort = {
  projection: DockProjection;
  onEdit?: (text: string) => void;
  onPaste?: (text: string, start: number, end: number) => void;
  onAction: (event: DockEvent) => void | Promise<void>;
};
type Family = "text" | "voice";
// Voice creates an inline projection on every render. Compare its values
// without serializing the private draft or allocating two JSON strings.
function sameProjection(a: DockProjection, b: DockProjection): boolean {
  if (a === b) return true;
  for (const field in a) {
    const key = field as keyof DockProjection;
    if (key !== "attachments" && a[key] !== b[key]) return false;
  }
  for (const field in b) {
    if (!(field in a)) return false;
  }
  return a.attachments === b.attachments || (
    a.attachments.length === b.attachments.length &&
    a.attachments.every((item, i) => {
      const next = b.attachments[i]!;
      return item.id === next.id && item.label === next.label && item.editable === next.editable;
    })
  );
}

class DockPorts {
  private ports = new Map<Family, { id: symbol; port: NativeDockPort }>();
  private listeners = new Set<() => void>();
  private snapshot = 0;
  owned = false;
  height = 60;
  layout: DockLayout | null = null;
  private layoutListeners = new Set<() => void>();
  subscribeLayout = (listener: () => void) => { this.layoutListeners.add(listener); return () => { this.layoutListeners.delete(listener); }; };
  setLayout(layout: DockLayout | null) {
    this.layout = layout;
    this.layoutListeners.forEach(listener => listener());
    if (layout) this.present(true, layout.frame.height);
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.snapshot;
  getFrame = () => `${this.owned}:${this.height}`;
  get(family: Family) { return this.ports.get(family)?.port; }
  publish(family: Family, id: symbol, port: NativeDockPort) {
    const previous = this.ports.get(family);
    if (previous?.id === id) {
      const changed = !sameProjection(previous.port.projection, port.projection);
      // Event delivery reads the latest committed callbacks even without a repaint.
      previous.port = port;
      if (!changed) return;
    } else {
      this.ports.set(family, { id, port });
    }
    this.emit();
  }
  release(family: Family, id: symbol) {
    if (this.ports.get(family)?.id !== id) return;
    this.ports.delete(family); this.emit();
  }
  present(owned: boolean, height = this.height) {
    if (!owned && this.layout) this.setLayout(null);
    if (this.owned === owned && this.height === height) return;
    this.owned = owned; this.height = height; this.emit();
  }
  private emit() { this.snapshot++; this.listeners.forEach(listener => listener()); }
}
const Context = createContext<DockPorts | null>(null);
export function NativeDockPortProvider({ children }: { children: ReactNode }) {
  const ports = useMemo(() => new DockPorts(), []);
  return <Context.Provider value={ports}>{children}</Context.Provider>;
}
export function useNativeDockPorts() {
  const ports = useContext(Context);
  useSyncExternalStore(ports?.subscribe ?? (() => () => {}), ports?.getSnapshot ?? (() => 0), () => 0);
  return ports;
}
/** For surfaces that only make room for the native bar. They re-render when it
 * takes over or changes height, not when the draft inside it changes. */
export function useNativeDockFrame() {
  const ports = useContext(Context);
  useSyncExternalStore(ports?.subscribe ?? (() => () => {}), ports?.getFrame ?? (() => ""), () => "");
  return ports;
}
/** Publishes current feature callbacks, not a second draft or operation store. */
export function useNativeDockPort(family: Family, port: NativeDockPort | null) {
  const ports = useContext(Context);
  const id = useMemo(() => Symbol(family), [family]);
  const projection = port?.projection;
  const onAction = port?.onAction;
  const onEdit = port?.onEdit;
  const onPaste = port?.onPaste;
  useLayoutEffect(() => {
    if (!ports) return;
    if (projection && onAction) ports.publish(family, id, { projection, onAction, onEdit, onPaste });
    else ports.release(family, id);
  }, [ports, family, id, projection, onAction, onEdit, onPaste]);
  useLayoutEffect(() => () => ports?.release(family, id), [ports, family, id]);
}
