"use client";

import { useEffect, useRef, useState } from "react";
import { snapshotValidatedAuthSessionPrincipal, isValidatedAuthSessionOwnerCurrent } from "@/lib/auth/session-owner";
import { onGeminiRuntimeConfigurationChanged } from "@/lib/connections/gemini-runtime-configuration";
import { ModelPreferenceService, type ModelPreference } from "@/lib/services/model-preference-service";

type Owner = { uid: string; getIdToken: () => Promise<string> };
type Observed = { value: ModelPreference; current: () => boolean };
type CachedOwnerPreference = {
  value: ModelPreference;
  firebaseUid: string;
  ownerId: string | null;
  accountGeneration: number;
};

/**
 * Owner-scoped in-memory cache so same-owner route/tab switches and foreground
 * resumes keep the verified model badge painted on Frame 0 instead of flashing
 * blank while silently revalidating. Explicitly retired on runtime config
 * changes or owner/generation changes.
 */
const cachedModelPreferenceByUid = new Map<string, CachedOwnerPreference>();
const SESSION_CACHE_PREFIX = "hushh:one-model-pref:";

function sessionCacheKey(firebaseUid: string, ownerId: string | null, accountGeneration: number): string {
  return `${SESSION_CACHE_PREFIX}${firebaseUid}:${ownerId ?? ""}:${accountGeneration}`;
}

function readCachedOwnerPreference(user: Owner | null): ModelPreference | null {
  if (!user) return null;
  const principal = snapshotValidatedAuthSessionPrincipal();
  if (!principal || principal.firebaseUid !== user.uid || !isValidatedAuthSessionOwnerCurrent(principal)) {
    return null;
  }
  const cached = cachedModelPreferenceByUid.get(user.uid);
  if (
    cached &&
    cached.firebaseUid === principal.firebaseUid &&
    cached.ownerId === (principal.ownerId ?? null) &&
    cached.accountGeneration === principal.accountGeneration
  ) {
    return cached.value;
  }
  if (typeof window !== "undefined") {
    try {
      const raw = window.sessionStorage.getItem(
        sessionCacheKey(principal.firebaseUid, principal.ownerId ?? null, principal.accountGeneration),
      );
      if (raw) {
        const parsed = JSON.parse(raw) as ModelPreference;
        if (parsed && typeof parsed.effective_model === "string") {
          cachedModelPreferenceByUid.set(user.uid, {
            value: parsed,
            firebaseUid: principal.firebaseUid,
            ownerId: principal.ownerId ?? null,
            accountGeneration: principal.accountGeneration,
          });
          return parsed;
        }
      }
    } catch {
      // Ignore storage access/parse errors in restricted contexts.
    }
  }
  return null;
}

function writeCachedOwnerPreference(user: Owner, value: ModelPreference): void {
  const principal = snapshotValidatedAuthSessionPrincipal();
  if (!principal || principal.firebaseUid !== user.uid || !isValidatedAuthSessionOwnerCurrent(principal)) {
    return;
  }
  cachedModelPreferenceByUid.set(user.uid, {
    value,
    firebaseUid: principal.firebaseUid,
    ownerId: principal.ownerId ?? null,
    accountGeneration: principal.accountGeneration,
  });
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.setItem(
        sessionCacheKey(principal.firebaseUid, principal.ownerId ?? null, principal.accountGeneration),
        JSON.stringify(value),
      );
    } catch {
      // Best-effort session display cache only.
    }
  }
}

function clearCachedOwnerPreference(uid: string): void {
  cachedModelPreferenceByUid.delete(uid);
  if (typeof window !== "undefined") {
    try {
      const prefix = `${SESSION_CACHE_PREFIX}${uid}:`;
      for (let i = window.sessionStorage.length - 1; i >= 0; i -= 1) {
        const key = window.sessionStorage.key(i);
        if (key && key.startsWith(prefix)) {
          window.sessionStorage.removeItem(key);
        }
      }
    } catch {
      // Ignore storage errors.
    }
  }
}

/** Test-only helper for resetting the module and session cache between isolated test runs. */
export function resetOneModelPreferenceCacheForTests(): void {
  cachedModelPreferenceByUid.clear();
  if (typeof window !== "undefined") {
    try {
      for (let i = window.sessionStorage.length - 1; i >= 0; i -= 1) {
        const key = window.sessionStorage.key(i);
        if (key && key.startsWith(SESSION_CACHE_PREFIX)) {
          window.sessionStorage.removeItem(key);
        }
      }
    } catch {
      // Ignore storage errors.
    }
  }
}

/** Retire stale catalogs on owner and connection changes; preserve verified badge across same-owner route switches. */
export function useOneModelPreference(user: Owner | null, active: boolean) {
  const [observed, setObserved] = useState<Observed | null>(() => {
    const cached = readCachedOwnerPreference(user);
    if (!cached || !user) return null;
    const owner = snapshotValidatedAuthSessionPrincipal();
    if (!owner) return null;
    return {
      value: cached,
      current: () => user.uid === owner.firebaseUid && isValidatedAuthSessionOwnerCurrent(owner),
    };
  });
  const [saving, setSaving] = useState(false);
  const sequence = useRef(0);
  const savingRequest = useRef<{ id: number; current: () => boolean; done: Promise<void> } | null>(null);
  useEffect(() => {
    let alive = true;
    let waitingForSave = false;
    const refresh = (options: { retireExisting: boolean }) => {
      const request = ++sequence.current;
      if (options.retireExisting) {
        if (user) clearCachedOwnerPreference(user.uid);
        setObserved(null);
      }
      const pending = savingRequest.current;
      if (pending?.current()) {
        // Discovery cannot race a dispatched mutation or release its single-flight
        // guard. Read once after settlement; never replay the model change.
        if (!waitingForSave) {
          waitingForSave = true;
          void pending.done.then(() => { waitingForSave = false; if (alive) refresh({ retireExisting: options.retireExisting }); });
        }
        return;
      }
      savingRequest.current = null;
      setSaving(false);
      const owner = snapshotValidatedAuthSessionPrincipal();
      const ownerCurrent = () => alive && !!owner && user?.uid === owner.firebaseUid && isValidatedAuthSessionOwnerCurrent(owner);
      const current = () => ownerCurrent() && sequence.current === request;
      if (!active || !user || !current()) {
        if (!user || !ownerCurrent()) setObserved(null);
        return;
      }
      if (!options.retireExisting) {
        const cached = readCachedOwnerPreference(user);
        if (cached) {
          setObserved((prev) => (prev?.current() ? prev : { value: cached, current: ownerCurrent }));
        } else {
          setObserved((prev) => (prev?.current() ? prev : null));
        }
      }
      if (document.visibilityState === "hidden") return;
      void (async () => {
        try {
          const token = await user.getIdToken();
          if (!current()) return;
          const value = await ModelPreferenceService.get(token, current);
          if (!current()) return;
          if (value) {
            writeCachedOwnerPreference(user, value);
            setObserved({ value, current: ownerCurrent });
          } else {
            clearCachedOwnerPreference(user.uid);
            setObserved(null);
          }
        } catch {
          // An unavailable connection has no catalog. Chat retains its own authority.
        }
      })();
    };
    const visible = () => { if (document.visibilityState === "visible") refresh({ retireExisting: false }); };
    const configChanged = () => refresh({ retireExisting: true });
    refresh({ retireExisting: false });
    const unsubscribe = onGeminiRuntimeConfigurationChanged(configChanged);
    document.addEventListener("visibilitychange", visible);
    return () => { alive = false; unsubscribe(); document.removeEventListener("visibilitychange", visible); };
  }, [user, active]);

  const change = (model: string, onConfirmed?: () => void) => {
    if (!active || !user || !observed?.current() || savingRequest.current !== null) return;
    const request = ++sequence.current;
    const current = () => observed.current() && sequence.current === request;
    setSaving(true);
    const done = (async () => {
      try {
        const token = await user.getIdToken();
        if (!current()) return;
        const value = await ModelPreferenceService.set(token, model, current);
        if (current()) {
          writeCachedOwnerPreference(user, value);
          setObserved({ value, current: observed.current });
          if (value.effective_model === model && model !== observed.value.effective_model) onConfirmed?.();
        }
      } catch {
        // Keep the last verified value; an unconfirmed choice is never displayed.
      } finally {
        if (savingRequest.current?.id === request) { savingRequest.current = null; setSaving(false); }
      }
    })();
    savingRequest.current = { id: request, current: observed.current, done };
  };
  return { modelPreference: active && observed?.current() ? observed.value : null,
    modelPreferenceSaving: saving, handleOneModelChange: change };
}
