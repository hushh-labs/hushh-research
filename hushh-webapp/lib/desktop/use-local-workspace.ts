"use client";

// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { useSyncExternalStore } from "react";

import {
  isLocalWorkspaceActive,
  subscribeLocalWorkspaceActive,
} from "./local-principal";

export function useLocalWorkspaceActive(): boolean {
  return useSyncExternalStore(
    subscribeLocalWorkspaceActive,
    isLocalWorkspaceActive,
    () => false,
  );
}
