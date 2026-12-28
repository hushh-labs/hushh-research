"use client";

import { useState } from "react";
import { Eye, EyeOff } from "@/components/icons";
import { TaskDialogContent } from "@hushh/morphy/ui/task-surfaces";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  defaultVaultGovernance,
  type VaultItemGovernance,
} from "@/lib/pkm/vault-governance";
import { parsePasskeyRecord, type PasskeyRecord } from "@/lib/pkm/passkey-record";
import type { SecretKind } from "@/lib/pkm/secret-patterns";

export type ManualSecretDraft = {
  id?: string;
  label: string;
  kind: SecretKind;
  value: string;
  notes: string;
  governance: VaultItemGovernance;
};

const presets = [
  ["api_key", "API Key / Token"],
  ["identity_or_note", "ID Doc / Secure Note"],
  ["passkey", "Passkey"],
] as const;

type PresetKind = typeof presets[number][0];

const blankPasskey: PasskeyRecord = { rpDomain: "", username: "", authenticator: "" };
const passkeyFields = [
  ["rpDomain", "Website domain", "example.com", 253],
  ["username", "Username", "Account name or email", 256],
  ["authenticator", "Authenticator label", "Phone or security key name", 128],
] as const;

type DialogProps = {
  open: boolean;
  initial: ManualSecretDraft | null;
  busy?: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (draft: ManualSecretDraft) => Promise<boolean>;
};

export function VaultManualSecretDialog(props: DialogProps) {
  // Unmount the draft on close. A new-item shortcut selects a type only.
  if (!props.open) return null;
  return <SecretEditor key={props.initial?.id ?? props.initial?.kind ?? "new"} {...props} />;
}

function SecretEditor({ open, initial, busy = false, onOpenChange, onSave }: DialogProps) {
  const editing = initial?.id ? initial : null;
  const initialPreset = initial?.kind === "passkey" ? "passkey"
    : !initial || initial.kind === "credential" ? "api_key" : "identity_or_note";
  const [preset, setPreset] = useState<PresetKind>(initialPreset);
  const [label, setLabel] = useState(editing?.label ?? "");
  const [value, setValue] = useState(editing && editing.kind !== "passkey" ? editing.value : "");
  const [record, setRecord] = useState<PasskeyRecord>(() =>
    editing?.kind === "passkey" ? parsePasskeyRecord(editing.value) ?? blankPasskey : blankPasskey,
  );
  const [notes, setNotes] = useState(editing?.notes ?? "");
  const [showValue, setShowValue] = useState(false);
  const [governance, setGovernance] = useState(() => editing && editing.kind !== "passkey"
    ? editing.governance : defaultVaultGovernance(initialPreset));
  const { agentAccess, shareable } = governance;

  const handlePresetChange = (next: PresetKind) => {
    if (next === preset || busy) return;
    setPreset(next);
    setLabel("");
    setValue("");
    setRecord(blankPasskey);
    setNotes("");
    setShowValue(false);
    setGovernance(defaultVaultGovernance(next));
  };

  const isPasskey = preset === "passkey";
  const passkey = isPasskey ? parsePasskeyRecord(JSON.stringify(record)) : null;
  const canSave = !busy && (isPasskey ? !!passkey : !!label.trim() && !!value);

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <TaskDialogContent size="form" data-testid="vault-manual-secret-dialog">
        <DialogHeader>
          <DialogTitle>{initial?.id ? "Edit Vault item" : "Add to Vault & Secrets"}</DialogTitle>
          <DialogDescription>
            {isPasskey
              ? "Only the details below go in your encrypted Vault. Your passkey stays on your device or in your password manager. Never enter a private key or recovery code."
              : "Encrypted end-to-end under your vault key. Plaintext never enters One’s ordinary memory or model context."}
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-3.5"
          data-private="true"
          data-clarity-mask="true"
          data-sentry-block=""
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSave) return;
            void onSave({
              ...(initial?.id ? { id: initial.id } : {}),
              label: passkey ? `Passkey · ${passkey.rpDomain}` : label.trim(),
              kind: passkey ? "passkey" : editing?.kind ?? (preset === "api_key" ? "credential" : "government_id"),
              value: passkey ? JSON.stringify(passkey) : value,
              notes: notes.trim(),
              governance: passkey ? defaultVaultGovernance("passkey") : { agentAccess, shareable, boundAdapter: "none" },
            }).then((saved) => {
              if (saved) onOpenChange(false);
            });
          }}
        >
          {!initial?.id ? (
            <div className="grid grid-cols-3 gap-1.5" role="radiogroup" aria-label="Vault item type">
              {presets.map(([kind, title]) => (
                <Button
                  key={kind}
                  type="button"
                  variant="secondary"
                  role="radio"
                  aria-checked={preset === kind}
                  className="h-auto min-h-11 min-w-0 whitespace-normal rounded-[14px] px-1.5 py-1.5 aria-checked:ring-1 aria-checked:ring-primary"
                  size="compact"
                  disabled={busy}
                  onClick={() => handlePresetChange(kind)}
                >
                  {title}
                </Button>
              ))}
            </div>
          ) : null}

          {isPasskey ? passkeyFields.map(([field, title, placeholder, maxLength]) => (
            <label key={field} className="block space-y-1">
              <span className="text-xs font-medium text-foreground">{title}</span>
              <input
                type="text"
                required
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={maxLength}
                value={record[field]}
                onChange={({ target }) => setRecord({ ...record, [field]: target.value })}
                placeholder={placeholder}
                className="h-11 w-full rounded-[14px] border border-border bg-background px-3 text-base sm:text-sm"
                data-testid={`vault-passkey-${field}`}
              />
            </label>
          )) : (
            <>
              <label className="block space-y-1">
                <span className="text-xs font-medium text-muted-foreground">Title</span>
                <input
                  type="text"
                  required
                  maxLength={128}
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                  placeholder={preset === "api_key" ? "e.g. OpenAI Production Key" : "e.g. Passport number or recovery note"}
                  className="h-11 w-full rounded-[14px] border border-border bg-background px-3 text-base sm:text-sm"
                  data-testid="vault-secret-label-input"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-muted-foreground">Secret value</span>
                <div className="relative flex items-center">
                  <input
                    type={showValue ? "text" : "password"}
                    required
                    autoComplete="off"
                    value={value}
                    onChange={(event) => setValue(event.target.value)}
                    placeholder="Paste key, ID number, or private value"
                    className="h-11 w-full rounded-[14px] border border-border bg-background pl-3 pr-10 font-mono text-base sm:text-sm"
                    data-testid="vault-secret-value-input"
                  />
                  <button
                    type="button"
                    aria-label={showValue ? "Hide secret value" : "Show secret value"}
                    onClick={() => setShowValue((prev) => !prev)}
                    className="absolute right-2 inline-flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:text-foreground"
                  >
                    {showValue ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
                  </button>
                </div>
              </label>
            </>
          )}

          {isPasskey && !passkey && record.rpDomain && record.username && record.authenticator && (
            <p role="status" className="text-sm text-foreground">
              Use a domain like example.com without a path. Check the username and authenticator label.
            </p>
          )}

          <label className="block space-y-1">
            <span className="text-xs font-medium text-foreground">
              {isPasskey ? "Recovery note (optional)" : "Notes (optional)"}
            </span>
            <textarea
              rows={2}
              maxLength={2048}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              autoComplete="off"
              placeholder={isPasskey ? "Where to find your recovery instructions" : "Account, category, or rotation reminder"}
              className="w-full rounded-xl border border-border bg-background px-3 py-2 text-base sm:text-sm"
              data-testid="vault-secret-notes-input"
            />
          </label>

          {!isPasskey && (
            <div className="space-y-2 rounded-xl border border-[color:var(--app-card-border-standard)] bg-[color:var(--app-card-surface-data)] p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="font-medium text-foreground">Agent access</p>
                  <p className="text-muted-foreground">
                    {agentAccess === "blind_broker_only"
                      ? "Protected fill only (requires your approval; value stays hidden from model)"
                      : "Vault-only (never accessible to One or browser tools)"}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  data-testid="vault-secret-toggle-agent-access"
                  onClick={() =>
                    setGovernance({ ...governance, agentAccess: agentAccess === "blind_broker_only" ? "never" : "blind_broker_only" })
                  }
                >
                  {agentAccess === "blind_broker_only" ? "Protected fill" : "Vault-only"}
                </Button>
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2">
                <div>
                  <p className="font-medium text-foreground">Consent sharing</p>
                  <p className="text-muted-foreground">
                    {shareable
                      ? "Eligible for explicit, time-bounded, revocable sharing"
                      : "Private only (cannot be requested or shared)"}
                  </p>
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  data-testid="vault-secret-toggle-shareable"
                  onClick={() => setGovernance({ ...governance, shareable: !shareable })}
                >
                  {shareable ? "Opt-in" : "Off"}
                </Button>
              </div>
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              size="action"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="flow"
              disabled={!canSave}
              data-testid="vault-secret-save-button"
            >
              {busy ? "Saving…" : "Save to Vault"}
            </Button>
          </DialogFooter>
        </form>
      </TaskDialogContent>
    </Dialog>
  );
}
