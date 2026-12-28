import type { PrivateGoogleAccount } from "@/lib/services/private-google-connections";

const MAIL_ACCOUNTS_READ = "hushh:mail-accounts-read";

const connectionState = (accounts: readonly PrivateGoogleAccount[]) => JSON.stringify(
  accounts.map((row) => [row.accountId, row.credentialId, row.status, row.capabilities.read]).sort());

/** Connected accounts keeps its own list of mailboxes. This tells Mail what it just read. */
export function announceMailAccounts(accounts: readonly PrivateGoogleAccount[]) {
  window.dispatchEvent(new CustomEvent(MAIL_ACCOUNTS_READ, { detail: connectionState(accounts) }));
}

/** Calls back when another screen read mailboxes that differ from these. */
export function onOtherMailAccounts(accounts: readonly PrivateGoogleAccount[], differ: () => void) {
  const known = connectionState(accounts);
  const onRead = (event: Event) => { if ((event as CustomEvent<string>).detail !== known) differ(); };
  window.addEventListener(MAIL_ACCOUNTS_READ, onRead);
  return () => window.removeEventListener(MAIL_ACCOUNTS_READ, onRead);
}
