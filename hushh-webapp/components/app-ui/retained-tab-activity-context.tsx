"use client";

import { createContext, useContext, type ComponentPropsWithoutRef } from "react";

const RetainedTabActiveContext = createContext<boolean>(true);

export function RetainedTabActiveProvider({
  active,
  children,
}: {
  active: boolean;
  children: React.ReactNode;
}) {
  return (
    <RetainedTabActiveContext.Provider value={active}>
      {children}
    </RetainedTabActiveContext.Provider>
  );
}

export function useRetainedTabActive(): boolean {
  return useContext(RetainedTabActiveContext);
}

/**
 * Keeps at most one `<main>` landmark in the DOM while `RetainedPrimaryTabDeck`
 * retains inactive primary tabs mounted via `<Activity mode="hidden">`.
 */
export function RetainedMainElement(props: ComponentPropsWithoutRef<"main">) {
  const active = useRetainedTabActive();
  return active ? <main {...props} /> : <div {...props} />;
}
