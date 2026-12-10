import { useSyncExternalStore } from "react";
import { auth } from "@/lib/firebase/config";
import { getAuthSessionGeneration, snapshotValidatedAuthSessionPrincipal, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";

// Rehearsal-only shell adapters. Admission still comes from the actual Auth
// emulator and backend session-status route; the calling host is production code.
export function useAuth() {
  useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  return { user: auth.currentUser, userId: snapshotValidatedAuthSessionPrincipal()?.ownerId ?? null,
    loading: false, sessionVerificationRequired: false };
}

const subscribePath = (listener: () => void) => {
  window.addEventListener("popstate", listener);
  return () => window.removeEventListener("popstate", listener);
};
export function usePathname() {
  return useSyncExternalStore(subscribePath, () => window.location.pathname, () => "/one/messages");
}
export function navigate(path: "/one/messages" | "/profile") {
  window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}
