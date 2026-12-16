"use client";

import { useSyncExternalStore } from "react";

import {
  isValidatedAuthSessionOwnerCurrent,
  type AuthSessionOwnerSnapshot,
} from "@/lib/auth/session-owner";

type Owner = AuthSessionOwnerSnapshot;
type DemoResult = "not_started" | "processing" | "requires_input" | "verified" | "canceled" | "unavailable";
type DemoSnapshot = {
  result: DemoResult;
  failedAttempts: number;
  verifiedAt: string | null;
};

const listeners = new Set<() => void>();
let demo: { owner: Owner; snapshot: DemoSnapshot } | null = null;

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
      ? demo.snapshot : null;
  }, serverSnapshot);
}

export function setSandboxIdentityVerification(owner: Owner, result: DemoResult | null) {
  if (!canSimulateIdentityVerification(owner)) return;
  const previous = demo?.owner.userId === owner.userId && demo.owner.generation === owner.generation
    ? demo.snapshot : null;
  demo = result ? {
    owner,
    snapshot: {
      result,
      failedAttempts: Math.min(2, (previous?.failedAttempts ?? 0) +
        (result === "requires_input" && previous?.result === "processing" ? 1 : 0)),
      verifiedAt: result === "verified" ? previous?.verifiedAt ?? new Date().toISOString() : null,
    },
  } : null;
  listeners.forEach((listener) => listener());
}
