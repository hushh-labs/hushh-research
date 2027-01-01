// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

"use client";

import { usePathname } from "next/navigation";

import { getDesktopBridge } from "./runtime";

/**
 * One part of the page's address, such as the client in /ria/clients/<client>.
 * The desktop app has a single exported page for all of them, built with `exported`.
 */
export function useAddressPart(index: number, exported: string) {
  const part = usePathname()?.split("/")[index + 1];
  if (!part || !getDesktopBridge()) return exported;
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}
