"use client";

import { useEffect, useRef, useState } from "react";
import { OneNameForm } from "@/components/agent/one-name-form";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { saveOneName } from "@/lib/agent/one-name-preference-writer";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";

export function OneNameDialog({ userId, vaultKey, vaultOwnerToken, name }: {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  name: string;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const active = useRef(false);
  const saving = useRef(false);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  async function rename(nextName: string) {
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setFailed(false);
    const epoch = snapshotVaultSessionEpoch();
    const isCurrent = () => active.current && isVaultSessionEpochCurrent(epoch);
    const ok = await saveOneName({
      userId, vaultKey, vaultOwnerToken, name: nextName, surface: "web", isCurrent,
    }).catch(() => false);
    saving.current = false;
    if (!isCurrent()) return;
    setBusy(false);
    setFailed(!ok);
    if (ok) setOpen(false);
  }

  return (
    <Dialog modal open={open} onOpenChange={(next) => {
      if (saving.current) return;
      setFailed(false);
      setOpen(next);
    }}>
      <DialogTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="min-h-11">
          Rename
        </Button>
      </DialogTrigger>
      <DialogContent showCloseButton={!busy} srDescription="Change the name shown in chat and Agent Profile.">
        <DialogTitle>Rename your private agent</DialogTitle>
        <OneNameForm initialName={name} onSave={(next) => void rename(next)} busy={busy} allowReset />
        {failed ? <p role="alert" className="text-sm text-destructive">Couldn’t save the name. Try again.</p> : null}
      </DialogContent>
    </Dialog>
  );
}
