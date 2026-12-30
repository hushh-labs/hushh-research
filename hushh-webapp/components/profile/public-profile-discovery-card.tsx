"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { Input } from "@/components/ui/input";
import { getAuthSessionGeneration } from "@/lib/auth/session-owner";
import { useAuth } from "@/lib/firebase/auth-context";
import { ROUTES } from "@/lib/navigation/routes";
import { PROFILE_CLAIM_ENTRY_SHOWN } from "@/lib/profile/profile-claim-entry";
import {
  PROFILE_DISCOVERY_DECLINED_ID,
  PreVaultUserStateService,
} from "@/lib/services/pre-vault-user-state-service";
import { PublicProfileDiscoveryService, type PublicProfileDiscoveryJob } from "@/lib/services/public-profile-discovery-service";
import { Button } from "@hushh/morphy/ui/button";
import { AdaptiveDetailSurface, SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";

const discoveryObservationCache = new Map<string, PublicProfileDiscoveryJob | null>();
const sessionDismissedOwners = new Set<string>();
const pendingDismissRetries = new Map<
  string,
  { ownerId: string; generation: number | null; attempts: number; timer: ReturnType<typeof setTimeout> | null }
>();
const pendingDismissInflight = new Map<string, Promise<boolean>>();
const dismissalListeners = new Set<() => void>();
let retryListenersInstalled = false;

const DISMISS_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;

function dismissalSessionKey(ownerId: string, generation: number | null = getAuthSessionGeneration()): string {
  return `${generation ?? "ssr"}:${ownerId}`;
}

function notifyDismissalListeners(): void {
  for (const listener of dismissalListeners) {
    listener();
  }
}

function handleRetrySignal(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  for (const [key, entry] of [...pendingDismissRetries.entries()]) {
    if (getAuthSessionGeneration() !== entry.generation) {
      clearPendingRetry(key);
      continue;
    }
    void attemptPersistProfileDiscoveryDismissal(entry.ownerId, entry.generation, false);
  }
}

function ensureRetryListeners(): void {
  if (retryListenersInstalled || typeof window === "undefined") return;
  retryListenersInstalled = true;
  window.addEventListener("online", handleRetrySignal);
  window.addEventListener("focus", handleRetrySignal);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleRetrySignal);
  }
}

function teardownRetryListenersIfIdle(): void {
  if (!retryListenersInstalled || pendingDismissRetries.size > 0 || typeof window === "undefined") return;
  retryListenersInstalled = false;
  window.removeEventListener("online", handleRetrySignal);
  window.removeEventListener("focus", handleRetrySignal);
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handleRetrySignal);
  }
}

function clearPendingRetry(key: string): void {
  const entry = pendingDismissRetries.get(key);
  if (entry?.timer) {
    clearTimeout(entry.timer);
  }
  pendingDismissRetries.delete(key);
  teardownRetryListenersIfIdle();
}

function scheduleQuietRetry(ownerId: string, generation: number | null): void {
  const key = dismissalSessionKey(ownerId, generation);
  if (!sessionDismissedOwners.has(key) || getAuthSessionGeneration() !== generation) {
    clearPendingRetry(key);
    return;
  }
  const existing = pendingDismissRetries.get(key);
  if (existing?.timer) {
    clearTimeout(existing.timer);
  }
  const attempts = (existing?.attempts ?? 0) + 1;
  const delay = DISMISS_RETRY_DELAYS_MS[attempts - 1];
  const timer =
    delay !== undefined
      ? setTimeout(() => {
          const current = pendingDismissRetries.get(key);
          if (current) current.timer = null;
          if (getAuthSessionGeneration() !== generation) {
            clearPendingRetry(key);
            return;
          }
          void attemptPersistProfileDiscoveryDismissal(ownerId, generation, true);
        }, delay)
      : null;
  pendingDismissRetries.set(key, { ownerId, generation, attempts, timer });
  ensureRetryListeners();
}

async function attemptPersistProfileDiscoveryDismissal(
  ownerId: string,
  generation: number | null,
  fromTimer: boolean,
): Promise<boolean> {
  const key = dismissalSessionKey(ownerId, generation);
  if (getAuthSessionGeneration() !== generation) {
    clearPendingRetry(key);
    return false;
  }
  const inflight = pendingDismissInflight.get(key);
  if (inflight) return inflight;

  let task: Promise<boolean> | null = null;
  task = (async () => {
    try {
      await PreVaultUserStateService.declineCapability(
        ownerId,
        PROFILE_DISCOVERY_DECLINED_ID,
      );
      clearPendingRetry(key);
      return true;
    } catch {
      // Stay hidden for this visit and retry quietly with zero error notice.
      if (fromTimer || !pendingDismissRetries.has(key)) {
        scheduleQuietRetry(ownerId, generation);
      } else {
        ensureRetryListeners();
      }
      return false;
    } finally {
      if (pendingDismissInflight.get(key) === task) {
        pendingDismissInflight.delete(key);
      }
    }
  })();

  pendingDismissInflight.set(key, task);
  return task;
}

/** Test-only reset for module-level discovery observation and dismissal caches. */
export function resetPublicProfileDiscoveryEntryStateForTests(): void {
  discoveryObservationCache.clear();
  sessionDismissedOwners.clear();
  for (const key of [...pendingDismissRetries.keys()]) {
    clearPendingRetry(key);
  }
  pendingDismissInflight.clear();
}

export type PublicProfileDiscoveryEntryOptions = {
  ignoreDismissed?: boolean;
  enabled?: boolean;
};

type DismissalResolution = {
  ownerId: string;
  resolved: boolean;
  dismissed: boolean;
};

function readSyncDismissalResolution(
  ownerId: string | null | undefined,
  ignoreDismissed: boolean,
): DismissalResolution | null {
  if (!ownerId) return null;
  if (ignoreDismissed) {
    return { ownerId, resolved: true, dismissed: false };
  }
  if (sessionDismissedOwners.has(dismissalSessionKey(ownerId))) {
    return { ownerId, resolved: true, dismissed: true };
  }
  const cached = PreVaultUserStateService.getCachedBootstrapState(ownerId);
  if (cached) {
    return {
      ownerId,
      resolved: true,
      dismissed: PreVaultUserStateService.hasDeclinedCapability(
        cached,
        PROFILE_DISCOVERY_DECLINED_ID,
      ),
    };
  }
  return { ownerId, resolved: false, dismissed: false };
}

/** The launcher stays compact; disclosure and consent belong to the opened flow. */
export function usePublicProfileDiscoveryEntry(
  userId?: string | null,
  options?: PublicProfileDiscoveryEntryOptions,
) {
  const ignoreDismissed = options?.ignoreDismissed === true;
  const enabled = PROFILE_CLAIM_ENTRY_SHOWN && options?.enabled !== false;
  const { user, userId: ownerId } = useAuth();
  const [open, setOpen] = useState(false);
  const [, setDismissTick] = useState(0);
  const [observation, setObservation] = useState<{ ownerId: string; job: PublicProfileDiscoveryJob | null } | null>(() => {
    if (!ownerId || !discoveryObservationCache.has(ownerId)) return null;
    return { ownerId, job: discoveryObservationCache.get(ownerId) ?? null };
  });
  const [dismissalState, setDismissalState] = useState<DismissalResolution | null>(() =>
    readSyncDismissalResolution(ownerId, ignoreDismissed),
  );

  useEffect(() => {
    if (ignoreDismissed) return;
    const onDismissChanged = () => setDismissTick((tick) => tick + 1);
    dismissalListeners.add(onDismissChanged);
    return () => {
      dismissalListeners.delete(onDismissChanged);
    };
  }, [ignoreDismissed]);

  useEffect(() => {
    let current = true;
    if (!enabled || !user || !ownerId || (userId && ownerId !== userId)) return;
    if (discoveryObservationCache.has(ownerId)) {
      setObservation({ ownerId, job: discoveryObservationCache.get(ownerId) ?? null });
    }
    void (async () => {
      try {
        const job = await PublicProfileDiscoveryService.getStatus(await user.getIdToken());
        discoveryObservationCache.set(ownerId, job);
        if (current) setObservation({ ownerId, job });
      } catch {
        // Optional discovery does not place an outage banner above the agents.
        if (current && !discoveryObservationCache.has(ownerId)) setObservation(null);
      }
    })();
    return () => { current = false; };
  }, [enabled, user, ownerId, userId, open]);

  useEffect(() => {
    let current = true;
    if (!enabled || ignoreDismissed || !user || !ownerId || (userId && ownerId !== userId)) {
      return;
    }
    const syncResolution = readSyncDismissalResolution(ownerId, false);
    if (syncResolution?.resolved) {
      setDismissalState(syncResolution);
      return;
    }
    setDismissalState({ ownerId, resolved: false, dismissed: false });
    void PreVaultUserStateService.bootstrapState(ownerId)
      .then((state) => {
        if (!current) return;
        const dismissed =
          sessionDismissedOwners.has(dismissalSessionKey(ownerId)) ||
          PreVaultUserStateService.hasDeclinedCapability(
            state,
            PROFILE_DISCOVERY_DECLINED_ID,
          );
        setDismissalState({ ownerId, resolved: true, dismissed });
      })
      .catch(() => {
        // Stay hidden rather than flashing if pre-vault dismissal state fails to load.
        if (!current) return;
        setDismissalState((prev) =>
          prev?.ownerId === ownerId && prev.dismissed
            ? prev
            : { ownerId, resolved: false, dismissed: false },
        );
      });
    return () => { current = false; };
  }, [enabled, ignoreDismissed, user, ownerId, userId]);

  const effectiveDismissal: DismissalResolution | null = (() => {
    if (!ownerId) return null;
    if (ignoreDismissed) return { ownerId, resolved: true, dismissed: false };
    if (sessionDismissedOwners.has(dismissalSessionKey(ownerId))) {
      return { ownerId, resolved: true, dismissed: true };
    }
    if (dismissalState?.ownerId === ownerId && dismissalState.resolved) {
      return dismissalState;
    }
    return readSyncDismissalResolution(ownerId, false);
  })();

  const dismiss = useCallback(() => {
    if (!ownerId) return;
    const generation = getAuthSessionGeneration();
    sessionDismissedOwners.add(dismissalSessionKey(ownerId, generation));
    setOpen(false);
    setDismissalState({ ownerId, resolved: true, dismissed: true });
    notifyDismissalListeners();
    void attemptPersistProfileDiscoveryDismissal(ownerId, generation, false);
  }, [ownerId]);

  const activeObservation =
    ownerId && observation?.ownerId === ownerId
      ? observation
      : ownerId && discoveryObservationCache.has(ownerId)
        ? { ownerId, job: discoveryObservationCache.get(ownerId) ?? null }
        : null;

  const visible = Boolean(
    enabled &&
      user &&
      ownerId &&
      (!userId || ownerId === userId) &&
      activeObservation !== null &&
      !["claimed", "cancelled"].includes(activeObservation.job?.status || "") &&
      effectiveDismissal?.resolved === true &&
      !effectiveDismissal.dismissed,
  );
  const ready = activeObservation?.job?.status === "ready";
  return { visible, ready, open, setOpen, ownerId, dismiss };
}

export function PublicProfileDiscoveryEntry({
  userId,
  dismissible = true,
}: {
  userId?: string | null;
  dismissible?: boolean;
}) {
  return (
    <PublicProfileDiscoveryEntryBody
      model={usePublicProfileDiscoveryEntry(userId, { ignoreDismissed: !dismissible })}
      dismissible={dismissible}
    />
  );
}

export function PublicProfileDiscoveryEntryBody({
  model,
  dismissible = true,
  className = "mb-5",
}: {
  model: ReturnType<typeof usePublicProfileDiscoveryEntry>;
  dismissible?: boolean;
  className?: string;
}) {
  const router = useRouter();
  const { visible, ready, open, setOpen, ownerId, dismiss } = model;
  if (!visible) return null;
  return <>
    <SettingsGroup className={className}>
      <SettingsRow
        title={ready ? "Review your profile" : "Claim your profile"}
        chevron
        onClick={() => (ready ? router.push(ROUTES.ONE_PROFILE_DISCOVERY) : setOpen(true))}
        trailing={
          dismissible ? (
            <button
              type="button"
              onClick={dismiss}
              className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md px-3 text-sm font-medium text-muted-foreground hover:text-foreground"
            >
              Dismiss
            </button>
          ) : undefined
        }
        trailingInteractive={dismissible}
      />
    </SettingsGroup>
    <AdaptiveDetailSurface open={open} onOpenChange={setOpen} title="Claim your profile"
      mobilePresentation="sheet" bodyClassName="[&>section]:border-0 [&>section]:bg-transparent [&>section]:p-0 [&_h2]:sr-only">
      {open ? <PublicProfileDiscoveryCard key={ownerId} userId={ownerId} /> : null}
    </AdaptiveDetailSurface>
  </>;
}

function statusCopy(job: PublicProfileDiscoveryJob): string {
  switch (job.status) {
    case "queued":
    case "scanning":
      return "Still building your profile. We’ll notify you here.";
    case "ready":
      return "Your profile is ready to review.";
    case "needs_details":
      if (job.last_error_code === "no_reviewable_findings") return "We couldn’t prepare source-linked details to review. Add a public profile link or another search detail to try again.";
      return "We need one more detail to distinguish your public profile.";
    case "failed":
      if (job.last_error_code === "daily_budget_exhausted") return "Today’s search limit is reached. Your profile search will resume automatically when capacity is available.";
      if (job.last_error_code === "scan_retry_limit") return "We reached the retry limit for this one-time search. You can continue using One.";
      return "We couldn’t finish this search. You can retry with an extra detail.";
    case "claimed":
      return job.claim_decision === "rejected_all"
        ? "Your review is complete. Nothing was added to your private knowledge model."
        : "Your selected information was handed off to your private knowledge model.";
    case "cancelled":
      return "This profile search was cancelled.";
  }
}

export function PublicProfileDiscoveryCard({ userId, onboarding = false }: { userId?: string | null; onboarding?: boolean }) {
  const { user, userId: ownerId } = useAuth();
  const [job, setJob] = useState<PublicProfileDiscoveryJob | null>(null);
  const [available, setAvailable] = useState(true);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [consent, setConsent] = useState(false);
  const [phoneConsent, setPhoneConsent] = useState(false);
  const [profileUrl, setProfileUrl] = useState("");
  const [nameHint, setNameHint] = useState("");
  const [emailHint, setEmailHint] = useState("");
  const [employer, setEmployer] = useState("");
  const [city, setCity] = useState("");
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!user || !ownerId || (userId && ownerId !== userId)) return;
    try {
      const next = await PublicProfileDiscoveryService.getStatus(await user.getIdToken());
      setJob(next);
      setAvailable(true);
    } catch (cause) {
      if (cause instanceof Error && cause.message === "profile_discovery_unavailable") {
        setAvailable(false);
      } else {
        setError("Profile discovery status is temporarily unavailable.");
      }
    } finally {
      setLoading(false);
    }
  }, [user, ownerId, userId]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (job?.status !== "queued" && job?.status !== "scanning") return;
    const timer = window.setInterval(() => { void refresh(); }, 12_000);
    return () => window.clearInterval(timer);
  }, [job?.status, refresh]);

  const start = async () => {
    if (!user || !consent || starting) return;
    setStarting(true);
    setError(null);
    try {
      const next = await PublicProfileDiscoveryService.start(await user.getIdToken(), {
        consent: true,
        consentVersion: "public_profile_discovery_v3",
        externalPhoneConsent: phoneConsent,
        ...(nameHint.trim() ? { name: nameHint.trim() } : {}),
        ...(emailHint.trim() ? { email: emailHint.trim() } : {}),
        ...(profileUrl.trim() ? { profileUrl: profileUrl.trim() } : {}),
        ...(employer.trim() ? { employer: employer.trim() } : {}),
        ...(city.trim() ? { city: city.trim() } : {}),
      });
      setJob(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "We couldn’t start the search. Please try again.");
    } finally {
      setStarting(false);
    }
  };

  if (!available || loading || job?.status === "claimed" || job?.status === "cancelled") return null;
  if (onboarding && job) return (
    <p className="mb-3 text-sm text-muted-foreground" role="status" aria-live="polite">
      {job.status === "ready" ? "Your profile is ready. You can review it after setting up your vault."
        : job.status === "needs_details" || job.status === "failed" ? "Your profile search needs attention. You can return to it after setup."
        : "Building your profile in the background. Continue setting up One."}
    </p>
  );

  return (
    <section className="mb-5 rounded-[var(--app-card-radius)] border border-border/70 bg-card p-4 sm:p-5" aria-labelledby="public-profile-discovery-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-2xl break-words">
          <h2 id="public-profile-discovery-title" className="text-base font-semibold">Claim your public profile</h2>
          <p className="mt-1 text-sm leading-6 text-muted-foreground">
            Review the results and choose what to save privately.
          </p>
        </div>
        {job ? <span className="shrink-0 whitespace-nowrap rounded-full bg-muted px-3 py-1 text-xs font-medium">{job.status === "ready" ? "Ready" : job.status === "failed" ? "Needs attention" : job.status === "needs_details" ? "Needs details" : "In progress"}</span> : null}
      </div>

      {job ? (
        <div className="mt-4" role="status" aria-live="polite">
          <p className="text-sm">{statusCopy(job)}</p>
          {job.status === "ready" ? <Link className="mt-3 inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4" href={ROUTES.ONE_PROFILE_DISCOVERY}>Review your profile</Link> : null}
          {(job.status === "needs_details" || job.status === "failed") ? (
            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              {!user?.displayName || job.status === "needs_details" ? <Input aria-label="Name to search" placeholder="Name to search (optional)" value={nameHint} onChange={(event) => setNameHint(event.target.value)} /> : null}
              {!user?.email || job.status === "needs_details" ? <Input aria-label="Email to search" type="email" placeholder="Email to search (optional)" value={emailHint} onChange={(event) => setEmailHint(event.target.value)} /> : null}
              <Input aria-label="Public profile URL" type="url" placeholder="Public profile URL (optional)" value={profileUrl} onChange={(event) => setProfileUrl(event.target.value)} />
              <Input aria-label="Employer" placeholder="Employer (optional)" value={employer} onChange={(event) => setEmployer(event.target.value)} />
              <Input aria-label="City" placeholder="City (optional)" value={city} onChange={(event) => setCity(event.target.value)} />
              <Button type="button" variant="blue" effect="fill" className="h-auto min-w-0 whitespace-normal" loading={starting} disabled={job.last_error_code === "scan_retry_limit"} onClick={() => void (async () => {
                if (!user) return;
                setStarting(true);
                setError(null);
                try {
                  setJob(await PublicProfileDiscoveryService.submitAnchors(await user.getIdToken(), {
                    ...(nameHint.trim() ? { name: nameHint.trim() } : {}),
                    ...(emailHint.trim() ? { email: emailHint.trim() } : {}),
                    ...(profileUrl.trim() ? { profileUrl: profileUrl.trim() } : {}),
                    ...(employer.trim() ? { employer: employer.trim() } : {}),
                    ...(city.trim() ? { city: city.trim() } : {}),
                  }));
                } catch (cause) {
                  setError(cause instanceof Error ? cause.message : "We couldn’t resume the search. Please try again.");
                } finally {
                  setStarting(false);
                }
              })()}>{starting ? "Resuming" : "Continue search"}</Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          <div className="grid gap-3 sm:grid-cols-3">
            {!user?.displayName ? <Input aria-label="Name to search" placeholder="Name to search (optional)" value={nameHint} onChange={(event) => setNameHint(event.target.value)} /> : null}
            {!user?.email ? <Input aria-label="Email to search" type="email" placeholder="Email to search (optional)" value={emailHint} onChange={(event) => setEmailHint(event.target.value)} /> : null}
            <Input aria-label="Public profile URL" type="url" placeholder="Public profile URL (optional)" value={profileUrl} onChange={(event) => setProfileUrl(event.target.value)} />
            <Input aria-label="Employer" placeholder="Employer (optional)" value={employer} onChange={(event) => setEmployer(event.target.value)} />
            <Input aria-label="City" placeholder="City (optional)" value={city} onChange={(event) => setCity(event.target.value)} />
          </div>
          <label className="flex min-h-11 items-start gap-3 py-2 text-sm leading-5">
            <input className="mt-1 size-4 accent-primary" type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
            <span>
              I agree to a one-time public web search using my name, account email, and any details I add.
              Hussh may keep my profile name, public link, and findings with sources in a restricted pool to match the same profile later.
              <span className="mt-2 block">
                My edits and choices stay private and won’t start another search.
                Deleting my account won’t remove the public record. There’s no self-serve or scheduled removal.
              </span>
            </span>
          </label>
          <label className="flex min-h-11 items-start gap-3 py-2 text-sm leading-5">
            <input className="mt-1 size-4 accent-primary" type="checkbox" checked={phoneConsent} onChange={(event) => setPhoneConsent(event.target.checked)} />
            <span>Send my verified phone number to the search provider to help match my profile (optional).</span>
          </label>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="blue" effect="fill" className="h-auto min-w-0 whitespace-normal" loading={starting} aria-live="polite" disabled={!consent} onClick={() => void start()}>{starting ? "Starting" : "Start search"}</Button>
            {onboarding ? <span className="text-xs text-muted-foreground">Setup can continue.</span> : null}
          </div>
        </div>
      )}
      {error ? <p className="mt-3 break-words text-sm text-destructive" role="alert">{error}</p> : null}
    </section>
  );
}
