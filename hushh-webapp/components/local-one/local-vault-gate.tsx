// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useId, useState, type FormEvent, type ReactNode } from "react";

import { RecoveryKeyDialog } from "@/components/vault/recovery-key-dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  LOCAL_VAULT_PASSWORD_MIN,
  type LocalVaultBridge,
  type LocalVaultProof,
  type LocalVaultState,
} from "@/lib/desktop/vault";
import { VAULT_UNLOCK_TITLE } from "@/lib/vault/vault-copy";
import { Button } from "@hushh/morphy/ui/morphy";

const SHORT = `Use at least ${LOCAL_VAULT_PASSWORD_MIN} characters.`;
const DIFFERENT = "Passwords do not match.";

/** Makes the local vault, or opens it with the password or the recovery key. */
export function LocalVaultGate({
  vault,
  state,
  recoveryKey,
  onRecoveryKey,
}: {
  vault: LocalVaultBridge;
  state: LocalVaultState;
  recoveryKey: string;
  onRecoveryKey: (key: string) => void;
}) {
  const [forgot, setForgot] = useState(false);
  /** The name of the backup file to restore. */
  const [backup, setBackup] = useState("");

  /** A recovery key that was never confirmed as saved may be lost, so a new one takes its place. */
  async function open(password: string) {
    if (await vault.needsRecoveryKey()) {
      const made = await vault.renewRecoveryKey(password);
      if (!made) return false;
      onRecoveryKey(made.recoveryKey);
    }
    return vault.unlock(password);
  }

  if (recoveryKey)
    return <RecoveryKeyDialog open recoveryKey={recoveryKey} onContinue={() => void vault.confirmRecoveryKey().then(() => onRecoveryKey(""))} />;

  if (state === "newer")
    return (
      <main className="mx-auto flex min-h-dvh w-full max-w-sm flex-col justify-center gap-2 px-6 py-10">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Update One</h1>
        <p className="text-[15px] leading-6 text-muted-foreground">
          A newer version of One made the vault on this computer. Install that version to open it.
          Your chats and files are still there.
        </p>
      </main>
    );

  if (backup)
    return (
      <RestoreForm vault={vault} backup={backup} replaces={state !== "none"} onCancel={() => setBackup("")} />
    );

  if (state === "none")
    return (
      <GateForm
        key="create"
        title="Create your vault password"
        text="It locks your chats and files on this computer. Only you can open them, and nobody can reset it for you."
        fields={["new", "again"]}
        action="Create vault"
        onSubmit={async ({ fresh }) => {
          onRecoveryKey((await vault.create(fresh)).recoveryKey);
          return "";
        }}
      >
        <ChooseBackup vault={vault} onChosen={setBackup} />
      </GateForm>
    );

  if (forgot)
    return (
      <GateForm
        key="recover"
        title="Use your recovery key"
        text="Enter the key you saved when you made the vault, and choose a new password."
        fields={["key", "new", "again"]}
        action="Set new password"
        onSubmit={async ({ key, fresh }) =>
          (await vault.recover(key, fresh)) ? "" : "That recovery key doesn't fit this vault."
        }
      >
        <Button variant="link" type="button" onClick={() => setForgot(false)}>
          Use my password
        </Button>
      </GateForm>
    );

  return (
    <GateForm
      key="unlock"
      title={VAULT_UNLOCK_TITLE}
      text="Enter the vault password for this computer."
      fields={["password"]}
      action="Unlock"
      onSubmit={async ({ password }) =>
        (await open(password)) ? "" : "That password doesn't open this vault."
      }
    >
      <Button variant="link" type="button" onClick={() => setForgot(true)}>
        I forgot my password
      </Button>
      <ChooseBackup vault={vault} onChosen={setBackup} />
    </GateForm>
  );
}

function ChooseBackup({ vault, onChosen }: { vault: LocalVaultBridge; onChosen: (name: string) => void }) {
  const [failed, setFailed] = useState(false);
  return (
    <>
      <Button
        variant="link"
        type="button"
        onClick={() => {
          setFailed(false);
          vault.chooseBackup().then(
            (name) => name && onChosen(name),
            () => setFailed(true),
          );
        }}
      >
        Restore a backup
      </Button>
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          Your files didn&apos;t open. Try again.
        </p>
      ) : null}
    </>
  );
}

function RestoreForm({
  vault,
  backup,
  replaces,
  onCancel,
}: {
  vault: LocalVaultBridge;
  backup: string;
  /** There is a vault on this computer already. */
  replaces: boolean;
  onCancel: () => void;
}) {
  const [forgot, setForgot] = useState(false);
  const aside = replaces ? " The vault that is here now is set aside on this computer, not deleted." : "";

  async function restore(proof: LocalVaultProof, wrong: string) {
    try {
      return (await vault.restore(proof)) ? "" : wrong;
    } catch (error) {
      if (String(error).includes("BACKUP_NEWER")) return "This backup is from a newer One. Update One and try again.";
      if (String(error).includes("BACKUP_INVALID")) return "This file isn't a backup of One, or it is damaged.";
      return "The backup wasn't restored. Check that there is enough space, then try again.";
    }
  }

  return (
    <GateForm
      key={forgot ? "key" : "password"}
      title="Restore a backup"
      text={
        forgot
          ? `Enter the recovery key for ${backup}, and choose a new password.${aside}`
          : `Enter the password you had when you saved ${backup}.${aside}`
      }
      fields={forgot ? ["key", "new", "again"] : ["password"]}
      action="Restore"
      onSubmit={({ password, key, fresh }) =>
        forgot
          ? restore({ recoveryKey: key, newPassword: fresh }, "That recovery key doesn't fit this backup.")
          : restore({ password }, "That password doesn't open this backup.")
      }
    >
      <Button variant="link" type="button" onClick={() => setForgot(!forgot)}>
        {forgot ? "Use my password" : "I forgot my password"}
      </Button>
      <Button variant="link" type="button" onClick={onCancel}>
        Cancel
      </Button>
    </GateForm>
  );
}

const FIELDS = {
  password: { label: "Password", type: "password", autoComplete: "current-password" },
  key: { label: "Recovery key", type: "text", autoComplete: "off" },
  new: { label: "New password", type: "password", autoComplete: "new-password" },
  again: { label: "Repeat the password", type: "password", autoComplete: "new-password" },
} as const;
type Field = keyof typeof FIELDS;

function GateForm({
  title,
  text,
  fields,
  action,
  onSubmit,
  children,
}: {
  title: string;
  text: string;
  fields: Field[];
  action: string;
  /** Resolves with what went wrong, or nothing. */
  onSubmit: (typed: { password: string; key: string; fresh: string }) => Promise<string>;
  children?: ReactNode;
}) {
  const id = useId();
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const typed = new FormData(event.currentTarget);
    const read = (field: Field) => String(typed.get(field) ?? "");
    const fresh = read("new");
    if (fields.includes("new") && fresh.length < LOCAL_VAULT_PASSWORD_MIN) return setProblem(SHORT);
    if (fields.includes("again") && fresh !== read("again")) return setProblem(DIFFERENT);
    setProblem("");
    setBusy(true);
    try {
      setProblem(await onSubmit({ password: read("password"), key: read("key"), fresh }));
    } catch {
      setProblem("The vault didn't open. Try again.");
    }
    setBusy(false);
  }

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-sm flex-col justify-center gap-6 px-6 py-10">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">{title}</h1>
        <p className="text-[15px] leading-6 text-muted-foreground">{text}</p>
      </div>
      <form className="space-y-4" onSubmit={(event) => void submit(event)}>
        {fields.map((field, index) => {
          const { label, ...input } = FIELDS[field];
          return (
            <div key={field} className="space-y-1.5">
              <Label htmlFor={`${id}-${field}`}>{label}</Label>
              <Input
                {...input}
                id={`${id}-${field}`}
                name={field}
                required
                autoFocus={index === 0}
                spellCheck={false}
                aria-describedby={problem ? `${id}-problem` : undefined}
                className="h-11"
              />
            </div>
          );
        })}
        {problem ? (
          <p id={`${id}-problem`} role="alert" className="text-sm text-destructive">
            {problem}
          </p>
        ) : null}
        <Button type="submit" size="prominent" className="w-full" disabled={busy}>
          {action}
        </Button>
      </form>
      {children ? <div className="flex flex-col items-center gap-1">{children}</div> : null}
    </main>
  );
}
