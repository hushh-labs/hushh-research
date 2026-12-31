"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { useWebsiteLogins } from "@/components/secrets/use-website-logins";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { buildOneVaultRoute } from "@/lib/navigation/routes";
import { websiteName } from "@/lib/secrets/login-share";
import {
  findLoginShareRecipients,
  loginShareErrorMessage,
  revokeLoginShare,
  sendLoginShare,
  type LoginShareRecipient,
} from "@/lib/services/login-share-service";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

import { VaultLoginShareView, type VaultLoginShareViewState } from "./login-card-views";
import { cardMemory, useLoginShareContext, useNow, useLatest } from "./use-login-share-context";

/** What this device keeps: the outcome, the share and opaque record ids — never names or credentials. */
type Remembered = {
  state: "sent" | "revoked";
  shareId: string;
  recipientId?: string;
  loginId: string;
  expiresAt: string;
  notified: boolean;
};

function matchesSite(label: string, origins: readonly string[], site: string): boolean {
  if (!site) return false;
  const wanted = site.toLowerCase();
  return label.toLowerCase().includes(wanted) || origins.some((origin) => websiteName(origin).endsWith(wanted));
}

/**
 * The chat card One offers when someone wants to send a saved login to a
 * person. The owner confirms the person, the login and the timer; the login is
 * sealed on this device for that person's device key only.
 */
export function VaultLoginShareCard({ offerId, person, website, minutes: suggestedMinutes, live, loginId: chosenLoginId }: {
  offerId: string;
  person: string;
  website: string;
  minutes: number;
  live: boolean;
  /** Set when sharing from a login in Vault: that login is already chosen. */
  loginId?: string;
}) {
  const { context, user } = useLoginShareContext();
  const logins = useWebsiteLogins();
  const ownerUserId = context?.userId ?? user?.uid ?? null;
  const memory = useMemo(() => cardMemory<Remembered>(ownerUserId, offerId), [ownerUserId, offerId]);
  const [remembered, setRemembered] = useState<Remembered | null>(null);
  const [resolvedRecipientName, setResolvedRecipientName] = useState<string | null>(null);
  const [query, setQuery] = useState(person);
  const [people, setPeople] = useState<LoginShareRecipient[]>([]);
  const [waiting, setWaiting] = useState<LoginShareRecipient[]>([]);
  const [peopleLoaded, setPeopleLoaded] = useState(false);
  const [personId, setPersonId] = useState<string | null>(null);
  const [loginId, setLoginId] = useState<string | null>(chosenLoginId ?? null);
  const [minutes, setMinutes] = useState(suggestedMinutes);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const now = useNow();
  const mounted = useRef(true);
  const contextRef = useLatest(context);

  useEffect(() => {
    mounted.current = true;
    setRemembered(memory.read());
    return () => { mounted.current = false; };
  }, [memory]);

  const hasContext = !!context;
  const unlocked = hasContext && !logins.locked;

  // Clear in-memory recipient display name as soon as Vault locks.
  useEffect(() => {
    if (!unlocked) setResolvedRecipientName(null);
  }, [unlocked]);

  // Resolve recipient display name from live unlocked connections when a sent/revoked card reloads.
  const rememberedRecipientId = remembered?.recipientId ?? null;
  useEffect(() => {
    const current = contextRef.current;
    if (!unlocked || !current || !rememberedRecipientId || resolvedRecipientName) return;
    let cancelled = false;
    findLoginShareRecipients(current, "")
      .then((result) => {
        if (cancelled || !mounted.current) return;
        const match = [...result.ready, ...result.waiting].find((item) => item.userId === rememberedRecipientId);
        if (match?.displayName) setResolvedRecipientName(match.displayName);
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [unlocked, rememberedRecipientId, resolvedRecipientName, contextRef]);

  // Search connections as the owner types; the first exact, ready match is picked for them.
  useEffect(() => {
    const current = contextRef.current;
    if (!hasContext || !current || remembered || !live) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      findLoginShareRecipients(current, query.trim())
        .then((result) => {
          if (cancelled || !mounted.current) return;
          setPeople(result.ready);
          setWaiting(result.waiting);
          setPeopleLoaded(true);
          setPersonId((selected) => {
            if (selected && result.ready.some((item) => item.userId === selected)) return selected;
            return result.ready.length === 1 ? result.ready[0]!.userId : null;
          });
        })
        .catch(() => {
          if (!cancelled && mounted.current) { setPeopleLoaded(true); setError("Couldn't load your connections. Try again."); }
        });
    }, 250);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [hasContext, query, remembered, live, contextRef]);

  // Pick the login that matches the site One heard, once the list loads.
  useEffect(() => {
    if (loginId || !logins.items.length) return;
    const match = logins.items.find((item) => matchesSite(item.label, item.boundOrigins, website));
    setLoginId((match ?? (logins.items.length === 1 ? logins.items[0] : null))?.id ?? null);
  }, [logins.items, website, loginId]);

  const remember = (value: Remembered | null) => {
    memory.write(value);
    setRemembered(value);
  };

  const send = async () => {
    const current = contextRef.current;
    const recipient = people.find((item) => item.userId === personId);
    const login = logins.items.find((item) => item.id === loginId);
    if (!current || !recipient || !login || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await sendLoginShare(current, { login, recipient, minutes });
      if (!mounted.current) return;
      setResolvedRecipientName(result.recipientName || recipient.displayName || null);
      remember({
        state: "sent",
        shareId: result.share.share_id,
        recipientId: recipient.userId,
        loginId: login.id,
        expiresAt: result.share.expires_at ?? "",
        notified: result.notified,
      });
    } catch (failure) {
      if (mounted.current) setError(loginShareErrorMessage(failure));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const revoke = async () => {
    const current = contextRef.current;
    if (!remembered) return;
    if (!current) { setUnlockOpen(true); return; }
    setBusy(true);
    setError(null);
    try {
      await revokeLoginShare(current, remembered.shareId);
      if (mounted.current) remember({ ...remembered, state: "revoked" });
    } catch (failure) {
      if (mounted.current) setError(loginShareErrorMessage(failure));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const sentLogin = unlocked && remembered ? logins.items.find((item) => item.id === remembered.loginId) : undefined;
  const loginName = sentLogin?.label ?? website;
  const displayRecipientName = unlocked ? resolvedRecipientName : null;
  let state: VaultLoginShareViewState;
  if (remembered?.state === "sent") {
    state = { kind: "sent", recipientName: displayRecipientName, loginName,
      expiresAt: remembered.expiresAt, notified: remembered.notified, busy, error };
  } else if (remembered?.state === "revoked") {
    state = { kind: "revoked", recipientName: displayRecipientName, loginName };
  } else if (!live) {
    state = { kind: "expired" };
  } else if (!context || logins.locked) {
    state = { kind: "locked" };
  } else if (logins.loading && !logins.items.length || !peopleLoaded) {
    state = { kind: "loading" };
  } else if (!logins.items.length) {
    state = { kind: "no_logins" };
  } else {
    state = { kind: "compose", busy, error };
  }

  const personOptions = [
    ...people.map((item) => ({ id: item.userId, name: item.displayName || "Connection", ready: true })),
    ...waiting.map((item) => ({ id: item.userId, name: item.displayName || "Connection", ready: false })),
  ];
  const loginOptions = logins.items.map((item) => ({ id: item.id, name: item.label, username: item.username }));

  return (
    <>
      <VaultLoginShareView
        state={state}
        query={query}
        people={personOptions}
        selectedPersonId={personId}
        logins={loginOptions}
        selectedLoginId={loginId}
        minutes={minutes}
        now={now}
        onQuery={setQuery}
        onSelectPerson={setPersonId}
        onSelectLogin={setLoginId}
        onMinutes={setMinutes}
        onSend={() => void send()}
        onRevoke={() => void revoke()}
        onUnlock={() => setUnlockOpen(true)}
        onAddLogin={() => requestInternalAppNavigation({ href: buildOneVaultRoute("logins"), source: "tap" })}
      />
      {user ? (
        <VaultUnlockDialog
          user={user}
          open={unlockOpen}
          onOpenChange={setUnlockOpen}
          onSuccess={() => setUnlockOpen(false)}
          title="Unlock your vault"
          description="Unlock to choose a login. It's encrypted on this device for one person only."
        />
      ) : null}
    </>
  );
}
