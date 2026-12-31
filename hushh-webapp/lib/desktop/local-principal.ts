// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useSyncExternalStore } from "react";

import { isDesktopRuntime, type DesktopLocalPrincipalState } from "./runtime";

/**
 * The person using One on this computer without an account.
 *
 * This is never a signed-in user: `useAuth()` stays signed out, so nothing that needs an account
 * can mistake one for the other. Outside the desktop app the answer is always "none".
 */
export type LocalPrincipal =
  | { status: "loading" | "none" | "failed"; profileId: null }
  | { status: "local"; profileId: string };

const LOADING = { status: "loading", profileId: null } as const;
const NONE = { status: "none", profileId: null } as const;
const FAILED = { status: "failed", profileId: null } as const;

let current: LocalPrincipal = LOADING;
let reading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function publish(next: LocalPrincipal) {
  current = next;
  listeners.forEach((listener) => listener());
}

const fromState = ({ localProfileId }: DesktopLocalPrincipalState): LocalPrincipal =>
  localProfileId ? { status: "local", profileId: localProfileId } : NONE;

export function getLocalPrincipal(): LocalPrincipal {
  return isDesktopRuntime() ? current : NONE;
}

/** Reads the profile once. Call it again after "failed" to retry. */
export function readLocalPrincipal(): Promise<void> {
  if (!isDesktopRuntime()) return Promise.resolve();
  reading ??= (async () => {
    try {
      const state = await window.__HUSHH_DESKTOP__?.getLocalPrincipalState?.();
      publish(state ? fromState(state) : NONE);
    } catch {
      publish(FAILED);
      reading = null;
    }
  })();
  return reading;
}

/** Start Local: from here on this computer opens One without an account. */
export async function startLocal(): Promise<void> {
  const state = await window.__HUSHH_DESKTOP__?.startLocal?.();
  if (!state?.localProfileId) throw new Error("The local profile could not be made.");
  publish(fromState(state));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const onServer = () => (isDesktopRuntime() ? LOADING : NONE);

export function useLocalPrincipal(): LocalPrincipal {
  useEffect(() => void readLocalPrincipal(), []);
  return useSyncExternalStore(subscribe, getLocalPrincipal, onServer);
}
