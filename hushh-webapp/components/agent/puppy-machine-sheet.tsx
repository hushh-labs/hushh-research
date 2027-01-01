"use client";

import {
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Cpu } from "@/components/icons";
import { PuppyMachineTrigger } from "@/components/agent/puppy-chat-controls";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { formatRelativeTime } from "@/lib/format/relative-time";
import { usePuppyLink } from "@/lib/services/use-puppy-link";
import type { PuppyLinkDevice } from "@/lib/services/puppy-link-store";
import { cn } from "@/lib/utils";

export const MACHINE_PANEL_SHEET_QUERY = "(max-width: 639.98px)";

const PANEL_TITLE = "This machine";
const PANEL_DESCRIPTION = "Status reported by your linked computer.";
const MAX_REPORTED_ROWS = 10;

function subscribeSheetQuery(listener: () => void) {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const media = window.matchMedia(MACHINE_PANEL_SHEET_QUERY);
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}

function getSheetQuerySnapshot() {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia(MACHINE_PANEL_SHEET_QUERY).matches;
}

function useSheetPresentation() {
  return useSyncExternalStore(
    subscribeSheetQuery,
    getSheetQuerySnapshot,
    () => false,
  );
}

function DeviceSummary({
  device,
  live,
  checkedAt,
}: {
  device: PuppyLinkDevice;
  live: boolean;
  checkedAt: number;
}) {
  const hb = device.heartbeat;
  const scheduled = Array.isArray(hb?.scheduled)
    ? hb.scheduled.slice(0, MAX_REPORTED_ROWS)
    : [];
  const conversations = Array.isArray(hb?.conversations)
    ? hb.conversations.slice(0, MAX_REPORTED_ROWS)
    : [];

  return (
    <div className="space-y-4 px-4 py-3 text-sm">
      <div className="flex items-start gap-2.5">
        <Cpu className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium text-foreground">{device.name}</p>
          <p className="text-xs text-muted-foreground">
            {live ? "Connected" : "Offline"}
            {device.lastHeartbeatAt
              ? ` · Last seen ${formatRelativeTime(device.lastHeartbeatAt, checkedAt)}`
              : ""}
          </p>
        </div>
      </div>

      {hb?.current_model ? (
        <div className="flex items-center justify-between gap-3 text-xs">
          <span className="text-muted-foreground">Model</span>
          <span className="min-w-0 break-words text-right font-mono text-foreground">
            {hb.current_model}
          </span>
        </div>
      ) : null}

      {typeof hb?.ram_used_pct === "number" && typeof hb?.ram_total_gb === "number" ? (
        <div className="flex items-center justify-between gap-3 text-xs">
          <span className="text-muted-foreground">Memory</span>
          <span className="text-foreground">
            {Math.round(hb.ram_used_pct)}% of {hb.ram_total_gb.toFixed(1)} GB
          </span>
        </div>
      ) : null}

      {typeof hb?.battery_pct === "number" ? (
        <div className="flex items-center justify-between gap-3 text-xs">
          <span className="text-muted-foreground">Battery</span>
          <span className="text-foreground">
            {Math.round(hb.battery_pct)}%{hb.battery_charging ? " (charging)" : ""}
          </span>
        </div>
      ) : null}

      {scheduled.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-foreground">Scheduled work</p>
          <ul className="space-y-1 text-xs text-muted-foreground">
            {scheduled.map((job, idx) => (
              <li key={`${job.name}-${idx}`} className="flex items-center justify-between gap-2">
                <span className="min-w-0 break-words text-foreground">{job.name}</span>
                <span className="shrink-0">{job.paused ? "Paused" : job.when}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {conversations.length > 0 ? (
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-foreground">Recent conversations</p>
          <ul className="space-y-1 text-xs text-muted-foreground">
            {conversations.map((item, idx) => (
              <li key={`${item.title}-${idx}`} className="flex items-center justify-between gap-2">
                <span className="min-w-0 break-words text-foreground">{item.title}</span>
                <span className="shrink-0">{item.messages}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Pod-reported machine status and memory consent controls.
 * Reads only from the shared trusted-device link store (never local Hermes HTTP).
 */
export function PuppyMachineSheet({
  className,
  triggerHost,
  settings,
  ribbon = false,
  active = true,
}: {
  className?: string;
  triggerHost?: HTMLDivElement | null;
  settings?: ReactNode;
  ribbon?: boolean;
  active?: boolean;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!active) setOpen(false);
  }, [active]);

  const link = usePuppyLink(true, active);
  const device = link?.device ?? null;
  const livePresentation = useSheetPresentation();
  const [asSheet, setAsSheet] = useState(livePresentation);
  useEffect(() => {
    if (!open) setAsSheet(livePresentation);
  }, [livePresentation, open]);

  const settingsOnly = Boolean(settings) && !device;
  const title = settingsOnly ? "Machine settings" : PANEL_TITLE;
  const trigger = <PuppyMachineTrigger>{title}</PuppyMachineTrigger>;
  const placeTrigger = (node: ReactNode) =>
    triggerHost === undefined
      ? node
      : triggerHost
        ? createPortal(node, triggerHost)
        : null;

  const body = (
    <>
      {device ? (
        <DeviceSummary
          device={device}
          live={link?.state === "live"}
          checkedAt={link?.checkedAt ?? Date.now()}
        />
      ) : null}
      {settings}
    </>
  );

  if (!settingsOnly && !device) {
    return null;
  }

  return (
    <div className={cn(ribbon ? "contents" : "flex min-w-0 flex-col gap-2", className)}>
      <div
        className={cn(
          triggerHost !== undefined ? "contents" : "flex justify-end",
          ribbon && "col-start-2 row-start-1 self-start",
        )}
      >
        {asSheet ? (
          <Sheet open={active && open} onOpenChange={setOpen} modal>
            {placeTrigger(<SheetTrigger asChild>{trigger}</SheetTrigger>)}
            <SheetContent
              side="bottom"
              className="flex flex-col gap-0 overflow-hidden p-0"
            >
              <SheetHeader className="shrink-0 px-4 pb-2 pr-12 pt-3 text-left">
                <SheetTitle className="text-base">{title}</SheetTitle>
                <SheetDescription>{PANEL_DESCRIPTION}</SheetDescription>
              </SheetHeader>
              <div
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[calc(1rem+env(safe-area-inset-bottom,0px))]"
                data-testid="puppy-machine-body"
              >
                {body}
              </div>
            </SheetContent>
          </Sheet>
        ) : (
          <Dialog open={active && open} onOpenChange={setOpen} modal>
            {placeTrigger(<DialogTrigger asChild>{trigger}</DialogTrigger>)}
            <DialogContent className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-md">
              <DialogHeader className="shrink-0 px-4 pb-2 pr-12 pt-4 text-left">
                <DialogTitle>{title}</DialogTitle>
                <DialogDescription>{PANEL_DESCRIPTION}</DialogDescription>
              </DialogHeader>
              <div
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-4"
                data-testid="puppy-machine-body"
              >
                {body}
              </div>
            </DialogContent>
          </Dialog>
        )}
      </div>
    </div>
  );
}
