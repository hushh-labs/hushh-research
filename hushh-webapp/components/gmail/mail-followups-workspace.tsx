"use client";

import { useEffect, useState } from "react";
import { MailFollowupsScreen } from "./mail-followups-screen";
import { MailActionButton } from "./mail-action-button";
import {
  privateMailAccounts,
  type PrivateMailAccount,
} from "@/lib/services/private-google-connections";
import type { TodoWriteParams } from "@/lib/services/todo-list-pkm-service";
import { isVaultSessionEpochCurrent, snapshotVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { MailFollowupsService } from "@/lib/services/mail-followups-service";

/** The tracked conversations of the owner's own mailbox, with nothing around them. */
export function MailFollowupsWorkspace({ session }: { session: TodoWriteParams }) {
  const mail = MailFollowupsService;
  const [accounts, setAccounts] = useState<PrivateMailAccount[]>();
  const [revision, refresh] = useState(0);
  const [error, setError] = useState("");
  const epoch = snapshotVaultSessionEpoch();
  useEffect(() => {
    let live = true;
    const controller = new AbortController();
    privateMailAccounts(controller.signal)
      .then((value) =>
        Promise.all(
          value.map(async (account) => {
            if (account.email || !account.capabilities.read) return account;
            try {
              const box = await mail.account(account.accountId, account.credentialId, controller.signal);
              return { ...account, email: box.address };
            } catch {
              // A failed profile read cannot grant access or hide other verified mailboxes.
              return null;
            }
          }),
        ),
      )
      .then((value) => {
        if (live && isVaultSessionEpochCurrent(epoch)) {
          setAccounts(value.filter((row): row is PrivateMailAccount => row !== null));
          setError(value.includes(null) ? "A mailbox could not be verified." : "");
        }
      })
      .catch(() => {
        if (live && isVaultSessionEpochCurrent(epoch)) {
          setAccounts(undefined);
          setError("Mail could not load your connected accounts.");
        }
      });
    return () => {
      live = false;
      controller.abort();
    };
  }, [revision, epoch, mail]);
  const active = accounts?.filter((account) => account.capabilities.read);
  const selected = active?.find((account) => account.isDefault) ?? active?.[0];
  return (
    <section aria-label="Mail follow-up workspace">
      {error && (
        <div role="alert">
          {error} <MailActionButton onClick={() => refresh((n) => n + 1)}>Refresh</MailActionButton>
        </div>
      )}
      {selected ? (
        <MailFollowupsScreen
          mail={mail}
          key={selected.credentialId}
          account={selected.accountId}
          connection={selected.credentialId}
          verifiedAddress={selected.email ?? undefined}
          session={session}
        />
      ) : (
        !error && (
          <p role="status">
            {accounts ? "Connect a mailbox to track a conversation." : "Loading mailboxes…"}
          </p>
        )
      )}
    </section>
  );
}
