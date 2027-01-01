"use client";

// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useSyncExternalStore } from "react";

import {
  getInitialLocalPrincipal,
  getLocalPrincipal,
  readLocalPrincipal,
  subscribeLocalPrincipal,
  type LocalPrincipal,
} from "./local-principal";

export function useLocalPrincipal(): LocalPrincipal {
  useEffect(() => void readLocalPrincipal(), []);
  return useSyncExternalStore(
    subscribeLocalPrincipal,
    getLocalPrincipal,
    getInitialLocalPrincipal
  );
}
