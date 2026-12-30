"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { LOGIN_SHARE_VISIBLE_SECONDS, type SharedLoginFields } from "@/lib/secrets/login-share";
import type { SecretShareRecord } from "@/lib/services/information-exchange-service";
import {
  listReceivedLoginShares,
  listSentLoginShares,
  loginShareErrorMessage,
  openReceivedLoginShare,
  revokeLoginShare,
} from "@/lib/services/login-share-service";

import { SharedLoginOpenView, type SharedLoginOpenViewState } from "./login-card-views";
import { cardMemory, useLoginShareContext, useNow, useLatest } from "./use-login-share-context";

type SenderStatus = "active" | "opened" | "revoked" | "expired";

function deriveSenderStatus(share: SecretShareRecord): SenderStatus {
  const opened = (share.views_left ?? Math.max(0, share.max_views - share.view_count)) <= 0;
  return share.status === "revoked" || share.status === "wiped"
    ? "revoked"
    : share.status === "expired"
      ? "expired"
      : opened
        ? "opened"
        : "active";
}

/**
 * A login someone sent, as the recipient sees it (open once, then 60 seconds)
 * or as the sender sees their own message (status and Take it back). The
 * opened login lives only in this component's memory and is dropped on hide,
 * timeout, leaving the screen or locking the vault.
 */
export function SharedLoginCard({ shareId, label, expiresAt, senderIsViewer, fromName, initialShare }: {
  shareId: string;
  label: string;
  expiresAt: string;
  senderIsViewer: boolean;
  fromName?: string | null;
  /** Supplied by parent lists that already fetched the share record, avoiding N+1 list calls. */
  initialShare?: SecretShareRecord;
}) {
  const { context, user } = useLoginShareContext();
  const now = useNow(senderIsViewer ? 30_000 : 15_000);
  const memory = useMemo(() => cardMemory<{ closed: true }>(context?.userId, `received:${shareId}`), [context?.userId, shareId]);
  const [fields, setFields] = useState<SharedLoginFields | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(LOGIN_SHARE_VISIBLE_SECONDS);
  const [passwordShown, setPasswordShown] = useState(false);
  const [copied, setCopied] = useState<"username" | "password" | null>(null);
  const [opening, setOpening] = useState(false);
  const [closed, setClosed] = useState(() => {
    if (!initialShare || senderIsViewer) return false;
    return (initialShare.views_left ?? Math.max(0, initialShare.max_views - initialShare.view_count)) <= 0;
  });
  const [gone, setGone] = useState<string | null>(() => {
    if (!initialShare || senderIsViewer) return null;
    return initialShare.status === "revoked" || initialShare.status === "wiped" ? "They took this login back." : null;
  });
  const [senderStatus, setSenderStatus] = useState<SenderStatus>(() =>
    initialShare && senderIsViewer ? deriveSenderStatus(initialShare) : "active",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const mounted = useRef(true);
  const contextRef = useLatest(context);
  const hasContext = !!context;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Learn the share's real state once the vault is open: opened, taken back or expired.
  useEffect(() => {
    const current = contextRef.current;
    if (!hasContext || !current) return;
    if (!senderIsViewer && memory.read()?.closed) { setClosed(true); return; }
    if (initialShare) {
      const opened = (initialShare.views_left ?? Math.max(0, initialShare.max_views - initialShare.view_count)) <= 0;
      if (senderIsViewer) setSenderStatus(deriveSenderStatus(initialShare));
      else if (initialShare.status === "revoked" || initialShare.status === "wiped") setGone("They took this login back.");
      else if (opened) setClosed(true);
      return;
    }
    let cancelled = false;
    const load = senderIsViewer ? listSentLoginShares(current) : listReceivedLoginShares(current);
    load.then((shares) => {
      if (cancelled || !mounted.current) return;
      const share = shares.find((item) => item.share_id === shareId);
      if (!share) return;
      const opened = (share.views_left ?? Math.max(0, share.max_views - share.view_count)) <= 0;
      if (senderIsViewer) {
        setSenderStatus(deriveSenderStatus(share));
      } else if (share.status === "revoked" || share.status === "wiped") {
        setGone("They took this login back.");
      } else if (opened) {
        setClosed(true);
      }
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [hasContext, senderIsViewer, shareId, memory, contextRef, initialShare]);

  const hide = () => {
    setFields(null);
    setPasswordShown(false);
    setCopied(null);
    setClosed(true);
    memory.write({ closed: true });
  };
  const hideRef = useLatest(hide);

  // The 60 second window, and hide on leaving the screen or locking the vault.
  const showing = !!fields;
  useEffect(() => {
    if (!showing) return;
    setSecondsLeft(LOGIN_SHARE_VISIBLE_SECONDS);
    const tick = window.setInterval(() => setSecondsLeft((value) => Math.max(0, value - 1)), 1000);
    const expire = window.setTimeout(() => hideRef.current(), LOGIN_SHARE_VISIBLE_SECONDS * 1000);
    const onVisibility = () => { if (document.visibilityState === "hidden") hideRef.current(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(tick);
      window.clearTimeout(expire);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [showing, hideRef]);
  useEffect(() => {
    if (showing && !hasContext) hideRef.current();
  }, [showing, hasContext, hideRef]);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const open = async () => {
    const current = contextRef.current;
    if (!current) { setUnlockOpen(true); return; }
    if (opening) return;
    setOpening(true);
    try {
      const opened = await openReceivedLoginShare(current, shareId);
      if (mounted.current) setFields(opened);
    } catch (failure) {
      if (mounted.current) setGone(loginShareErrorMessage(failure));
    } finally {
      if (mounted.current) setOpening(false);
    }
  };

  const copy = async (field: "username" | "password") => {
    if (!fields || document.visibilityState === "hidden") return;
    try {
      await navigator.clipboard.writeText(field === "username" ? fields.username : fields.password);
      if (mounted.current) setCopied(field);
    } catch {
      /* clipboard unavailable: the value stays on screen to read */
    }
  };

  const revoke = async () => {
    const current = contextRef.current;
    if (!current) { setUnlockOpen(true); return; }
    setBusy(true);
    setError(null);
    try {
      await revokeLoginShare(current, shareId);
      if (mounted.current) setSenderStatus("revoked");
    } catch (failure) {
      if (mounted.current) setError(loginShareErrorMessage(failure));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  let state: SharedLoginOpenViewState;
  if (senderIsViewer) state = { kind: "sender", status: senderStatus, busy, error };
  else if (fields) state = { kind: "open", fields, secondsLeft, passwordShown, copied };
  else if (gone) state = { kind: "gone", message: gone };
  else if (closed) state = { kind: "closed" };
  else if (!context) state = { kind: "locked" };
  else state = { kind: opening ? "opening" : "ready" };

  return (
    <>
      <SharedLoginOpenView
        state={state}
        label={label}
        expiresAt={expiresAt}
        fromName={fromName}
        now={now}
        onOpen={() => void open()}
        onUnlock={() => setUnlockOpen(true)}
        onHide={hide}
        onTogglePassword={() => setPasswordShown((value) => !value)}
        onCopy={(field) => void copy(field)}
        onRevoke={() => void revoke()}
      />
      {user ? (
        <VaultUnlockDialog
          user={user}
          open={unlockOpen}
          onOpenChange={setUnlockOpen}
          onSuccess={() => setUnlockOpen(false)}
          title="Unlock your vault"
          description="Unlock to open this login on this device."
        />
      ) : null}
    </>
  );
}
