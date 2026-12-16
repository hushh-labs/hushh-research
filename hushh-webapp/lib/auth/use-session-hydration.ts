// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => undefined;

// A streamed route can hydrate after Firebase has settled. Match the server's
// pending session for that first render only, never for client navigation.
export function useSessionHydration() {
  return useSyncExternalStore(subscribe, () => false, () => true);
}
