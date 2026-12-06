"use client";

import { ReactNode } from "react";
import { Providers } from "./providers";

interface RootLayoutClientProps {
  children: ReactNode;
  fontClasses: string;
}

/**
 * Client-side wrapper for body element
 * Enables client-side features in root layout
 *
 * MANDATORY: Implements seamless opacity crossfade transitions at root level.
 * All route changes go through this transition system automatically.
 *
 * Note: RootLoader and RouteProgressBar are now in providers.tsx inside
 * PageLoadingProvider so they can access the loading context.
 */
export function RootLayoutClient({
  children,
  fontClasses: _fontClasses,
}: RootLayoutClientProps) {
  return (
    <Providers enableRetainedPrimaryTabs>{children}</Providers>
  );
}
