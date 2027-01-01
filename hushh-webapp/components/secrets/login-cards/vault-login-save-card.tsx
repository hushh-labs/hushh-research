"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { useWebsiteLogins } from "@/components/secrets/use-website-logins";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { useAuth } from "@/hooks/use-auth";
import { buildOneVaultRoute } from "@/lib/navigation/routes";
import { SecretsVaultService } from "@/lib/pkm/secrets-vault-service";
import type { WebsiteLoginInput, WebsiteLoginSummary } from "@/lib/pkm/website-credential";
import { forgetLoginCardPrefill, forgetLoginCardPrefills, takeLoginCardPrefill } from "@/lib/secrets/login-chat-offer";
import { loginSaveBlocker, suggestedWebsite, websiteName, websiteOriginFrom } from "@/lib/secrets/login-share";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

import { VaultLoginSaveView, type VaultLoginSaveViewState } from "./login-card-views";
import { cardMemory } from "./use-login-share-context";

/** What this device keeps: the outcome and the record, never the site name or username. */
type Remembered = { state: "saved" | "undone"; secretId: string; revision: number | null };
type Details = { secretId: string; name: string; username: string };

/**
 * The chat card One offers when someone wants to save a login. The username
 * and password live only in this component's memory until they are sealed
 * into Vault; One's turn carries just the website name.
 */
export function VaultLoginSaveCard({ offerId, website: suggested, live }: {
  offerId: string;
  website: string;
  /** False for a card restored from an earlier turn: it may show its outcome but not take new input. */
  live: boolean;
}) {
  const { user, userId } = useAuth();
  const model = useWebsiteLogins({ loadList: false });
  const memory = useMemo(() => cardMemory<Remembered>(userId, offerId), [userId, offerId]);
  const [remembered, setRemembered] = useState<Remembered | null>(null);
  const [website, setWebsite] = useState(() => suggestedWebsite(suggested));
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [shown, setShown] = useState(false);
  const [editing, setEditing] = useState<WebsiteLoginSummary | null>(null);
  // The whole login as Vault holds it, so an edit keeps notes, the authenticator key and settings.
  const [editingInput, setEditingInput] = useState<WebsiteLoginInput | null>(null);
  const [details, setDetails] = useState<Details | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const live$ = useRef(true);

  useEffect(() => {
    live$.current = true;
    setRemembered(memory.read());
    return () => { live$.current = false; };
  }, [memory]);
  // A password typed into chat arrives here once, in memory, and is never sent to One.
  // It is taken only once Vault is unlocked, so the lock below cannot wipe it first.
  useEffect(() => {
    if (model.locked) return;
    const prefill = takeLoginCardPrefill(offerId, userId);
    if (!prefill) return;
    setUsername(prefill.username);
    setPassword(prefill.password);
  }, [offerId, userId, model.locked]);
  // A staged password waits only while this card stays open and the app is in view:
  // leaving the card, hiding the app or locking an unlocked Vault drops it.
  useEffect(() => () => forgetLoginCardPrefill(offerId), [offerId]);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") forgetLoginCardPrefills();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  const wasLocked = useRef(model.locked);
  useEffect(() => {
    if (model.locked && !wasLocked.current) forgetLoginCardPrefills();
    wasLocked.current = model.locked;
  }, [model.locked]);
  // Nothing typed survives a lock, a hidden app or leaving the card.
  useEffect(() => {
    if (model.locked) {
      setUsername("");
      setPassword("");
      setShown(false);
      setEditing(null);
      setEditingInput(null);
      setDetails(null);
    }
  }, [model.locked]);
  useEffect(() => {
    return () => {
      setUsername("");
      setPassword("");
      setShown(false);
      setEditing(null);
      setEditingInput(null);
      setDetails(null);
    };
  }, []);

  // Name and username are read from the unlocked Vault, never from device storage.
  const savedId = remembered?.state === "saved" ? remembered.secretId : "";
  useEffect(() => {
    if (!savedId || model.locked) return;
    let cancelled = false;
    SecretsVaultService.listWebsiteLogins(model.shareContext())
      .then((items) => {
        const item = items.find((candidate) => candidate.id === savedId);
        if (!cancelled && live$.current && item) setDetails({ secretId: item.id, name: item.label, username: item.username ?? "" });
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
    // shareContext is rebuilt each render; the lock state and record decide when to read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedId, model.locked]);

  const origin = websiteOriginFrom(website);
  const saveBlocker = loginSaveBlocker({ website, username, password });
  const canSave = !!origin && !saveBlocker;

  const findSaved = async (name: string, wantedOrigin: string, secretId?: string) => {
    const items = await SecretsVaultService.listWebsiteLogins(model.shareContext());
    return items.find((item) => (secretId ? item.id === secretId : item.label === name && item.boundOrigins.includes(wantedOrigin))) ?? null;
  };

  const remember = (value: Remembered | null) => {
    memory.write(value);
    setRemembered(value);
  };

  const save = async () => {
    if (!origin || !canSave || busy) return;
    setBusy(true);
    setError(null);
    const name = editing?.label ?? websiteName(origin);
    try {
      const input: WebsiteLoginInput = editingInput
        ? { ...editingInput, label: name, boundOrigins: editing?.boundOrigins ?? editingInput.boundOrigins, username: username.trim(), password }
        : { label: name, boundOrigins: [origin], username: username.trim(), password, staySignedInEnabled: false };
      const ok = await model.save(input, editing ?? undefined);
      if (!live$.current) return;
      if (!ok) {
        setError(model.message ?? "That wasn't saved. Try again.");
        return;
      }
      const saved = await findSaved(name, editing?.boundOrigins[0] ?? origin, editing?.id).catch(() => null);
      if (!live$.current) return;
      remember({ state: "saved", secretId: saved?.id ?? editing?.id ?? "", revision: saved?.revision ?? null });
      if (saved) setDetails({ secretId: saved.id, name: saved.label, username: saved.username ?? "" });
      setPassword("");
      setShown(false);
      setEditing(null);
      setEditingInput(null);
    } catch {
      if (live$.current) setError("That wasn't saved. Try again.");
    } finally {
      if (live$.current) setBusy(false);
    }
  };

  const undo = async () => {
    if (!remembered || busy) return;
    setBusy(true);
    setError(null);
    try {
      const item = await findSaved("", "", remembered.secretId);
      // Undo removes only what this card saved; a later change in Vault wins.
      if (item && remembered.revision !== null && item.revision !== remembered.revision) {
        setError("This login changed in Vault after it was saved here. Remove it from Vault if you still want it gone.");
        return;
      }
      const ok = item ? await model.remove(item) : true;
      if (!live$.current) return;
      if (!ok) { setError("It wasn't removed. Try again."); return; }
      remember({ ...remembered, state: "undone" });
    } catch {
      if (live$.current) setError("It wasn't removed. Try again.");
    } finally {
      if (live$.current) setBusy(false);
    }
  };

  const edit = async () => {
    if (!remembered || busy) return;
    setBusy(true);
    setError(null);
    try {
      const item = await findSaved("", "", remembered.secretId);
      if (!item) { setError("This login is no longer in Vault."); return; }
      const current = await SecretsVaultService.readWebsiteLogin(model.shareContext(), item.id);
      if (!live$.current) return;
      setWebsite(item.boundOrigins[0] ?? website);
      setUsername(current.username);
      setPassword(current.password);
      setEditingInput(current);
      setEditing(item);
    } catch {
      if (live$.current) setError("Couldn't open this login. Try again.");
    } finally {
      if (live$.current) setBusy(false);
    }
  };

  // While locked, only the site One heard in chat is shown; Vault holds the rest.
  const knownDetails = details && details.secretId === remembered?.secretId && !model.locked ? details : null;
  const shownName = knownDetails?.name ?? (websiteOriginFrom(suggested) ? websiteName(websiteOriginFrom(suggested)!) : suggested);
  let state: VaultLoginSaveViewState;
  if (remembered?.state === "saved" && !editing) {
    state = model.locked && !busy
      ? { kind: "saved", name: shownName, username: null, busy: false, error: null }
      : { kind: "saved", name: shownName, username: knownDetails?.username ?? null, busy, error };
  } else if (remembered?.state === "undone" && !editing) {
    state = { kind: "undone", name: shownName };
  } else if (!live && !editing) {
    state = { kind: "expired" };
  } else if (model.locked) {
    state = { kind: "locked" };
  } else {
    state = { kind: "form", busy, error, editing: !!editing };
  }

  return (
    <>
      <VaultLoginSaveView
        state={state}
        website={website}
        username={username}
        password={password}
        passwordShown={shown}
        canSave={canSave}
        saveBlocker={saveBlocker}
        onWebsite={setWebsite}
        onUsername={setUsername}
        onPassword={setPassword}
        onTogglePassword={() => setShown((value) => !value)}
        onSave={() => void save()}
        onCancelEdit={() => { setEditing(null); setEditingInput(null); setPassword(""); setShown(false); }}
        onUnlock={() => setUnlockOpen(true)}
        onView={() => requestInternalAppNavigation({ href: buildOneVaultRoute("logins"), source: "tap" })}
        onEdit={() => (model.locked ? setUnlockOpen(true) : void edit())}
        onUndo={() => (model.locked ? setUnlockOpen(true) : void undo())}
        onSaveAgain={() => { remember(null); setPassword(""); }}
      />
      {user ? (
        <VaultUnlockDialog
          user={user}
          open={unlockOpen}
          onOpenChange={setUnlockOpen}
          onSuccess={() => setUnlockOpen(false)}
          title="Unlock your vault"
          description="Unlock to save this login. It's encrypted on this device."
        />
      ) : null}
    </>
  );
}
