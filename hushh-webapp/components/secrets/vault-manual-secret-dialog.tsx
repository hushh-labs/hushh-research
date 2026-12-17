"use client";

import { useEffect, useState } from "react";
import { Eye, EyeOff } from "@/components/icons";
import { TaskDialogContent } from "@/lib/morphy-ux/ui/task-surfaces";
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
  type VaultAgentAccess,
  type VaultItemGovernance,
} from "@/lib/pkm/vault-governance";
import type { SecretKind } from "@/lib/pkm/secret-patterns";

export type ManualSecretDraft = {
  id?: string;
  label: string;
  kind: SecretKind;
  value: string;
  notes: string;
  governance: VaultItemGovernance;
};

type PresetKind = "api_key" | "identity_or_note";

function secretKindForPreset(preset: PresetKind): SecretKind {
  return preset === "api_key" ? "credential" : "government_id";
}

function presetForSecretKind(kind: SecretKind): PresetKind {
  return kind === "credential" ? "api_key" : "identity_or_note";
}

export function VaultManualSecretDialog({
  open,
  initial,
  busy = false,
  onOpenChange,
  onSave,
}: {
  open: boolean;
  initial: ManualSecretDraft | null;
  busy?: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (draft: ManualSecretDraft) => Promise<boolean>;
}) {
  const [preset, setPreset] = useState<PresetKind>("api_key");
  const [label, setLabel] = useState("");
  const [value, setValue] = useState("");
  const [notes, setNotes] = useState("");
  const [showValue, setShowValue] = useState(false);
  const [agentAccess, setAgentAccess] = useState<VaultAgentAccess>("blind_broker_only");
  const [shareable, setShareable] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (initial) {
      const nextPreset = presetForSecretKind(initial.kind);
      setPreset(nextPreset);
      setLabel(initial.label);
      setValue(initial.value);
      setNotes(initial.notes);
      setAgentAccess(initial.governance.agentAccess);
      setShareable(initial.governance.shareable);
    } else {
      setPreset("api_key");
      setLabel("");
      setValue("");
      setNotes("");
      const defaults = defaultVaultGovernance("api_key");
      setAgentAccess(defaults.agentAccess);
      setShareable(defaults.shareable);
    }
    setShowValue(false);
  }, [open, initial]);

  const handlePresetChange = (next: PresetKind) => {
    setPreset(next);
    if (!initial) {
      const defaults = defaultVaultGovernance(next);
      setAgentAccess(defaults.agentAccess);
      setShareable(defaults.shareable);
    }
  };

  const canSave = label.trim().length > 0 && value.length > 0 && !busy;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <TaskDialogContent size="form" data-testid="vault-manual-secret-dialog">
        <DialogHeader>
          <DialogTitle>{initial?.id ? "Edit Vault item" : "Add to Vault & Secrets"}</DialogTitle>
          <DialogDescription>
            Encrypted end-to-end under your vault key. Plaintext never enters One&apos;s ordinary memory or model context.
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-3.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canSave) return;
            void onSave({
              ...(initial?.id ? { id: initial.id } : {}),
              label: label.trim(),
              kind: initial?.id ? initial.kind : secretKindForPreset(preset),
              value,
              notes: notes.trim(),
              governance: {
                agentAccess,
                shareable,
                boundAdapter: "none",
              },
            }).then((saved) => {
              if (saved) onOpenChange(false);
            });
          }}
        >
          {!initial?.id ? (
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Vault item type">
              <Button
                type="button"
                variant="secondary"
                role="radio"
                aria-checked={preset === "api_key"}
                className="aria-checked:ring-1 aria-checked:ring-primary"
                size="compact"
                onClick={() => handlePresetChange("api_key")}
              >
                API Key / Token
              </Button>
              <Button
                type="button"
                variant="secondary"
                role="radio"
                aria-checked={preset === "identity_or_note"}
                className="aria-checked:ring-1 aria-checked:ring-primary"
                size="compact"
                onClick={() => handlePresetChange("identity_or_note")}
              >
                ID Doc / Secure Note
              </Button>
            </div>
          ) : null}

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

          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted-foreground">Notes (optional)</span>
            <textarea
              rows={2}
              maxLength={2048}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="Account, category, or rotation reminder"
              className="w-full rounded-xl border border-border bg-background px-3 py-2 text-base sm:text-sm"
              data-testid="vault-secret-notes-input"
            />
          </label>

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
                  setAgentAccess((prev) =>
                    prev === "blind_broker_only" ? "never" : "blind_broker_only",
                  )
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
                onClick={() => setShareable((prev) => !prev)}
              >
                {shareable ? "Opt-in" : "Off"}
              </Button>
            </div>
          </div>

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
