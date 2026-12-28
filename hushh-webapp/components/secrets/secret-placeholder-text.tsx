"use client";

import { lazy, Suspense, useState } from "react";
import { vaultAddIntent } from "@/lib/pkm/vault-add-intent";
import { LockedRowIcon } from "@/components/icons";
import { splitSecretPlaceholders } from "@/lib/pkm/secret-span-guard";

const VaultQuickAdd = lazy(() => import("./vault-quick-add"));

/**
 * A sent message as the person sees it: each `⟦secret:...⟧` placeholder drawn
 * as a small chip with its label. The value was never in this text.
 */
export function SecretPlaceholderText({ text }: { text: string }) {
  const [editing, setEditing] = useState(false);
  const intent = vaultAddIntent(text);
  const parts = splitSecretPlaceholders(text);
  if (!intent && !parts.some((part) => part.kind === "secret")) return <>{text}</>;
  return (
    <>
      {parts.map((part, index) =>
        part.kind === "text" ? (
          <span key={index}>{part.text}</span>
        ) : (
          <span
            key={index}
            data-testid="secret-placeholder-chip"
            className="mx-0.5 inline-flex items-center gap-1 rounded-md bg-[color:var(--app-neutral-fill)] px-1.5 align-baseline text-[0.9em] font-medium"
          >
            <LockedRowIcon size={14} aria-hidden="true" className="shrink-0" />
            <span>{part.label}</span>
          </span>
        ),
      )}
      {intent && (
        <span className="mt-2 block" onPointerDown={event => event.stopPropagation()}>
          <button className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-current px-3 text-sm font-medium"
            type="button" onClick={event => { event.stopPropagation(); setEditing(true); }}>
            <LockedRowIcon size={16} aria-hidden="true" />
            {intent === "passkey" ? "Add passkey details in Vault" : "Add website login in Vault"}
          </button>
          {editing && (
            <Suspense fallback={<span role="status">Opening Vault…</span>}>
              <VaultQuickAdd key={intent} intent={intent} onClose={() => setEditing(false)} />
            </Suspense>
          )}
        </span>
      )}
    </>
  );
}
