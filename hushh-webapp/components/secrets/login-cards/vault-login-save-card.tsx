"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { useWebsiteLogins } from "@/components/secrets/use-website-logins";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { useAuth } from "@/hooks/use-auth";
import { buildOneVaultRoute } from "@/lib/navigation/routes";
import { SecretsVaultService } from "@/lib/pkm/secrets-vault-service";
import type { WebsiteLoginSummary } from "@/lib/pkm/website-credential";
import { websiteName, websiteOriginFrom } from "@/lib/secrets/login-share";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";

import { VaultLoginSaveView, type VaultLoginSaveViewState } from "./login-card-views";
import { cardMemory } from "./use-login-share-context";

type Remembered = { state: "saved" | "undone"; secretId: string; name: string; username: string };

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
  const [website, setWebsite] = useState(suggested);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [shown, setShown] = useState(false);
  const [editing, setEditing] = useState<WebsiteLoginSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const live$ = useRef(true);

  useEffect(() => {
    live$.current = true;
    setRemembered(memory.read());
    return () => { live$.current = false; };
  }, [memory]);
  // Nothing typed survives a lock, a hidden app or leaving the card.
  useEffect(() => {
    if (model.locked) { setPassword(""); setShown(false); }
  }, [model.locked]);

  const origin = websiteOriginFrom(website);
  const canSave = !!origin && password.length > 0 && password.length <= 8192 && username.length <= 1024;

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
      const ok = await model.save(
        { label: name, boundOrigins: editing?.boundOrigins ?? [origin], username: username.trim(), password, staySignedInEnabled: editing?.staySignedInEnabled ?? false },
        editing ?? undefined,
      );
      if (!live$.current) return;
      if (!ok) {
        setError(model.message ?? "That wasn't saved. Try again.");
        return;
      }
      const saved = await findSaved(name, editing?.boundOrigins[0] ?? origin, editing?.id).catch(() => null);
      if (!live$.current) return;
      remember({ state: "saved", secretId: saved?.id ?? editing?.id ?? "", name, username: username.trim() });
      setPassword("");
      setShown(false);
      setEditing(null);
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
      const item = await findSaved(remembered.name, "", remembered.secretId);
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
      const item = await findSaved(remembered.name, "", remembered.secretId);
      if (!item) { setError("This login is no longer in Vault."); return; }
      const current = await SecretsVaultService.readWebsiteLogin(model.shareContext(), item.id);
      if (!live$.current) return;
      setWebsite(item.boundOrigins[0] ?? website);
      setUsername(current.username);
      setPassword(current.password);
      setEditing(item);
    } catch {
      if (live$.current) setError("Couldn't open this login. Try again.");
    } finally {
      if (live$.current) setBusy(false);
    }
  };

  let state: VaultLoginSaveViewState;
  if (remembered?.state === "saved" && !editing) {
    state = model.locked && !busy
      ? { kind: "saved", name: remembered.name, username: remembered.username, busy: false, error: null }
      : { kind: "saved", name: remembered.name, username: remembered.username, busy, error };
  } else if (remembered?.state === "undone" && !editing) {
    state = { kind: "undone", name: remembered.name };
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
        onWebsite={setWebsite}
        onUsername={setUsername}
        onPassword={setPassword}
        onTogglePassword={() => setShown((value) => !value)}
        onSave={() => void save()}
        onCancelEdit={() => { setEditing(null); setPassword(""); setShown(false); }}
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
