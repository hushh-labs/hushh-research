"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Check, Globe, Plus, X } from "@/components/icons";
import { manualBrowserInputAllowed, type BrowserTabInfo } from "@/lib/computer-use/contracts";
import type { ComputerUseTaskController } from "@/lib/computer-use/task-controller";
import { useWorkspaceBrowsers } from "./workspace-split-pane";

function siteName(tab: BrowserTabInfo) {
  if (!URL.canParse(tab.url)) return "";
  const site = new URL(tab.url);
  return site.protocol === "https:" || site.protocol === "http:" ? site.hostname : "";
}

function TaskTabs({ controller, showPreview }: {
  controller: ComputerUseTaskController;
  showPreview: () => void;
}) {
  const { snapshot, verified, pending } = useSyncExternalStore(
    controller.subscribe, controller.getSnapshot, controller.getSnapshot,
  );
  const [status, setStatus] = useState<"loading" | "ready" | "changing" | "failed">("loading");
  const lifetime = useRef<AbortController | null>(null);
  const epoch = snapshot?.controlEpoch;
  useEffect(() => {
    const read = new AbortController();
    lifetime.current = read;
    setStatus("loading");
    void controller.refreshTabs(read.signal).then(
      () => { if (!read.signal.aborted) setStatus("ready"); },
      () => { if (!read.signal.aborted) setStatus("failed"); },
    );
    return () => read.abort();
  }, [controller, epoch]);

  if (!verified || !snapshot || snapshot.review || snapshot.credentialEntryActive) return null;
  const tabs = snapshot.tabs ?? [];
  const canEdit = manualBrowserInputAllowed(snapshot);
  const busy = pending || status !== "ready" || snapshot.inputPending;
  async function change(operation: "switch_tab" | "close_tab" | "new_tab", tabId?: string) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || busy || !canEdit) return;
    setStatus("changing");
    try {
      if (operation === "new_tab") await controller.input({ operation });
      else if (tabId) await controller.input({ operation, tab_id: tabId });
      const actual = await controller.refreshTabs(signal);
      if (signal.aborted) return;
      const confirmed = operation === "switch_tab" ? actual.some((tab) => tab.active && tab.tabId === tabId)
        : operation === "close_tab" ? actual.length > 0 && actual.every((tab) => tab.tabId !== tabId)
        : actual.some((tab) => tab.active && !tabs.some((prior) => prior.tabId === tab.tabId));
      setStatus(confirmed ? "ready" : "failed");
      if (confirmed && operation !== "close_tab") showPreview();
    } catch {
      if (!signal.aborted) setStatus("failed");
    }
  }

  return (
    <div className="border-b border-[color:var(--app-separator)] pb-2">
      <div className="flex min-h-11 items-center justify-between gap-2">
        <button type="button" className="min-h-11 text-sm font-medium" onClick={showPreview}>Open browser</button>
        {canEdit && tabs.length < 6 && tabs.length > 0 ? (
          <button type="button" className="inline-flex min-h-11 items-center gap-1 text-sm disabled:opacity-50"
            disabled={busy} onClick={() => void change("new_tab")}>
            <Plus className="size-4" aria-hidden /> New tab
          </button>
        ) : null}
      </div>
      {tabs.map((tab) => {
        const site = siteName(tab);
        const title = tab.title.trim();
        const label = title && title !== "about:blank" && !URL.canParse(title) ? title : site || "New tab";
        return (
          <div key={tab.tabId} className="flex min-w-0 items-center gap-1 rounded-xl aria-current:bg-foreground/5" aria-current={tab.active}>
            <button type="button" className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-2 py-1 text-left disabled:opacity-60"
              aria-current={tab.active ? "page" : undefined}
              disabled={!tab.active && (busy || !canEdit)}
              onClick={() => tab.active ? showPreview() : void change("switch_tab", tab.tabId)}>
              <Globe aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block break-words text-sm" dir="auto">{label}</span>
                {site && site !== label ? <span className="block break-words text-xs text-muted-foreground">{site}</span> : null}
              </span>
              {tab.active ? <Check className="size-4 shrink-0" aria-hidden /> : null}
            </button>
            {canEdit && tabs.length > 1 ? (
              <button type="button" aria-label={`Close ${label}`} disabled={busy}
                className="grid size-11 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-foreground/5"
                onClick={() => void change("close_tab", tab.tabId)}>
                <X className="size-4" aria-hidden />
              </button>
            ) : null}
          </div>
        );
      })}
      {status === "failed" ? (
        <p role="status" className="text-sm text-muted-foreground">Open the browser to check which tabs are active.</p>
      ) : !canEdit && tabs.length > 1 ? (
        <p className="text-sm text-muted-foreground">Take control in the browser to switch tabs.</p>
      ) : null}
    </div>
  );
}

export function BrowserTabManager({ ownerId, onOpenPreview }: {
  ownerId: string;
  onOpenPreview: () => void;
}) {
  const sessions = useWorkspaceBrowsers().filter(({ controller }) => controller.binding.ownerId === ownerId);
  if (!sessions.length) return null;
  return (
    <section aria-label="Browser tabs" className="mb-3">
      <h3 className="text-base font-semibold">Browser tabs</h3>
      {sessions.map((session) => (
        <TaskTabs key={session.controller.binding.taskId} controller={session.controller} showPreview={() => {
          for (const item of sessions) item.setOpen(item === session);
          onOpenPreview();
        }} />
      ))}
    </section>
  );
}
