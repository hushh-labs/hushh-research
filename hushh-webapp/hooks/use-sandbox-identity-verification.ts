"use client";

import { useSyncExternalStore } from "react";

import {
  isValidatedAuthSessionOwnerCurrent,
  type AuthSessionOwnerSnapshot,
} from "@/lib/auth/session-owner";

type Owner = AuthSessionOwnerSnapshot;
type DemoResult = "processing" | "requires_input" | "verified";

const listeners = new Set<() => void>();
let demo: { owner: Owner; result: DemoResult } | null = null;

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const serverSnapshot = () => null;

export function canSimulateIdentityVerification(owner: Owner | null): owner is Owner {
  if (!owner || typeof window === "undefined" || !isValidatedAuthSessionOwnerCurrent(owner)) {
    return false;
  }
  const origin = window.location.origin;
  const environment = process.env.NEXT_PUBLIC_APP_ENV;
  return (environment === "uat" && origin === "https://uat.one.hussh.ai") ||
    (environment === "development" && origin === "https://localhost:3000" &&
      process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID === "hushh-akshat-sandbox-auth");
}

export function useSandboxIdentityVerification(owner: Owner | null) {
  return useSyncExternalStore(subscribe, () => {
    if (!canSimulateIdentityVerification(owner) || !demo) return null;
    return demo.owner.userId === owner.userId && demo.owner.generation === owner.generation
      ? demo.result : null;
  }, serverSnapshot);
}

export function setSandboxIdentityVerification(owner: Owner, result: DemoResult | null) {
  if (!canSimulateIdentityVerification(owner)) return;
  demo = result ? { owner, result } : null;
  listeners.forEach((listener) => listener());
}
