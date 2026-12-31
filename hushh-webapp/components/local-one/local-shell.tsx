// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { PanelLeftCloseIcon, PanelLeftOpenIcon } from "@/components/icons";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { Button } from "@hushh/morphy/ui/morphy";

const CLOSED_KEY = "hushh:local-sidebar-closed";

/** The sidebar beside the page. It opens and closes, and slides over the page in a narrow window. */
export function LocalShell({
  sidebar,
  children,
}: {
  /** Drawn again in the narrow window's menu, which passes a way to close it. */
  sidebar: (close?: () => void) => ReactNode;
  children: ReactNode;
}) {
  const [closed, setClosed] = useState(() => {
    try {
      return window.localStorage.getItem(CLOSED_KEY) === "true";
    } catch {
      return false;
    }
  });
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(CLOSED_KEY, String(closed));
    } catch {
      // It still opens and closes, only not remembered.
    }
  }, [closed]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "b") return;
      event.preventDefault();
      if (window.matchMedia("(min-width: 768px)").matches) setClosed((now) => !now);
      else setMenuOpen((now) => !now);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="flex h-dvh min-h-0 bg-background text-foreground">
      <div
        id="local-sidebar"
        inert={closed}
        className={cn(
          "hidden shrink-0 overflow-hidden transition-[width] duration-[180ms] ease-[var(--ease-out)] motion-reduce:transition-none md:block",
          closed ? "w-0" : "w-64",
        )}
      >
        <div className="flex h-full w-64 flex-col border-r border-border/60">
          <div className="shrink-0 px-2.5 pt-2">
            <Button
              variant="muted"
              size="icon"
              aria-label="Close sidebar"
              aria-expanded
              aria-controls="local-sidebar"
              onClick={() => setClosed(true)}
            >
              <PanelLeftCloseIcon aria-hidden className="size-5" />
            </Button>
          </div>
          <div className="min-h-0 flex-1">{sidebar()}</div>
        </div>
      </div>
      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent
          side="left"
          data-one-chat-surface
          className="w-72 bg-[color:var(--one-chat-sidebar)] p-0 pt-10 md:hidden"
        >
          <SheetTitle className="sr-only">Menu</SheetTitle>
          <SheetDescription className="sr-only">Pages, chats and files</SheetDescription>
          {sidebar(() => setMenuOpen(false))}
        </SheetContent>
      </Sheet>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="shrink-0 px-2.5 pt-2 md:hidden">
          <Button variant="muted" size="icon" aria-label="Menu" onClick={() => setMenuOpen(true)}>
            <PanelLeftOpenIcon aria-hidden className="size-5" />
          </Button>
        </div>
        {closed ? (
          <div className="hidden shrink-0 px-2.5 pt-2 md:block">
            <Button
              variant="muted"
              size="icon"
              aria-label="Open sidebar"
              aria-expanded={false}
              aria-controls="local-sidebar"
              onClick={() => setClosed(false)}
            >
              <PanelLeftOpenIcon aria-hidden className="size-5" />
            </Button>
          </div>
        ) : null}
        {children}
      </div>
    </div>
  );
}
