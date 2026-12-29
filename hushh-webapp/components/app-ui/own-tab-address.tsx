"use client";

import { useContext, useState, type ReactNode } from "react";
import { LayoutRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { NavigationPromisesContext, PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";

import { normalizeStaticExportPathname } from "@/lib/navigation/routes";

const NO_QUERY = new URLSearchParams();

/**
 * A tab only ever sees its own address. With the live one, every tab ever
 * opened redraws for each move elsewhere, and an arriving tab draws twice:
 * once with the address of the tab being left, then again with its own.
 * Leaving drops the query, so coming back never reopens an old link.
 */
export function OwnTabAddress({ pathname: home, children }: { pathname: string; children: ReactNode }) {
  const layout = useContext(LayoutRouterContext);
  const promises = useContext(NavigationPromisesContext);
  const pathname = useContext(PathnameContext);
  const search = useContext(SearchParamsContext);
  const own = normalizeStaticExportPathname(pathname ?? "") === home;
  const address = own
    ? { layout, promises, pathname, search }
    : { layout, promises: null, pathname: home, search: NO_QUERY };
  const [held, setHeld] = useState(address);
  if (String(held.search ?? "") !== String(address.search ?? "")) setHeld(address);
  return (
    <LayoutRouterContext.Provider value={held.layout}>
      <NavigationPromisesContext.Provider value={held.promises}>
        <PathnameContext.Provider value={held.pathname}>
          <SearchParamsContext.Provider value={held.search}>
            {children}
          </SearchParamsContext.Provider>
        </PathnameContext.Provider>
      </NavigationPromisesContext.Provider>
    </LayoutRouterContext.Provider>
  );
}
