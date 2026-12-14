"use client";

import { createContext, lazy, Suspense, useCallback, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { PhoneCall } from "@/components/icons";
import { useAuth } from "@/hooks/use-auth";
import { getAuthSessionGeneration, snapshotValidatedAuthSessionPrincipal, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { DIRECT_MESSAGES_PATH, isPublicRoute, normalizeStaticExportPathname, ROUTES } from "@/lib/navigation/routes";

const DirectCallControl = lazy(() => import("./direct-call-control").then(module => ({ default: module.DirectCallControl })));

type Destination = {
  conversationId: string | null;
  personRef?: string | null;
  peerName: string;
  canCall: boolean;
  className: string;
};
type Registration = Destination & { target: HTMLElement; ownerId: string; generation: number; token: symbol };
type Register = (destination: Registration) => () => void;
const CallingContext = createContext<Register | null>(null);

/** One owner-bound transport and verifier, independent of retained route lifetimes. */
export function DirectCallingProvider({ children }: { children: ReactNode }) {
  const { user, userId, loading, sessionVerificationRequired } = useAuth();
  const generation = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  const pathname = normalizeStaticExportPathname(usePathname() || ROUTES.HOME);
  const principal = snapshotValidatedAuthSessionPrincipal();
  const admitted = !loading && !sessionVerificationRequired && user && userId
    && principal?.ownerId === userId && principal.firebaseUid === user.uid
    && principal.generation === generation;
  const signedInSurface = !isPublicRoute(pathname) || pathname === ROUTES.HOME;
  const [registration, setRegistration] = useState<Registration | null>(null);
  const register = useCallback<Register>(destination => {
    const owner = snapshotValidatedAuthSessionPrincipal();
    if (owner?.ownerId !== destination.ownerId || owner.generation !== destination.generation) return () => undefined;
    setRegistration(destination);
    // A departing retained screen must never clear a newer screen's trigger.
    return () => setRegistration(current => current?.token === destination.token ? null : current);
  }, []);
  useLayoutEffect(() => {
    setRegistration(current => current && (current.ownerId !== userId || current.generation !== generation) ? null : current);
  }, [userId, generation]);
  const destination = registration?.ownerId === userId && registration.generation === generation
    && pathname === DIRECT_MESSAGES_PATH && registration.target.isConnected ? registration : null;
  return <CallingContext.Provider value={register}>
    {children}
    {admitted && signedInSurface ? <Suspense fallback={null}><DirectCallControl key={`${userId}:${generation}`}
      ownerId={userId} getIdToken={() => user.getIdToken()} backOwner={pathname}
      conversationId={destination?.conversationId ?? null} personRef={destination?.personRef}
      peerName={destination?.peerName ?? "Voice call"} canCall={destination?.canCall ?? false}
      className={destination?.className ?? ""} buttonTarget={destination?.target ?? null} /></Suspense> : null}
  </CallingContext.Provider>;
}

/** Registers presentation only. It never owns another calling engine. */
export function DirectCallTrigger(props: Destination) {
  const register = useContext(CallingContext);
  const { userId } = useAuth();
  const generation = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  const [target, setTarget] = useState<HTMLSpanElement | null>(null);
  const { conversationId, personRef, peerName, canCall, className } = props;
  useLayoutEffect(() => {
    if (!register || !target || !userId || generation === null) return;
    return register({ target, ownerId: userId, generation, token: Symbol("call-trigger"),
      conversationId, personRef, peerName, canCall, className });
  }, [register, target, userId, generation, conversationId, personRef, peerName, canCall, className]);
  return <span ref={setTarget}>{register ? null : <button type="button" className={className}
    aria-label="Start voice call" title="Calls are not available yet" disabled>
    <PhoneCall className="h-4 w-4" aria-hidden="true" />
  </button>}</span>;
}
