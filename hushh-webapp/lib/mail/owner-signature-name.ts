type AccountIdentity = {
  displayName?: string | null;
  email?: string | null;
  providerData?: ReadonlyArray<{ email?: string | null } | null> | null;
};

/**
 * The owner's own name for signing a reply, from their One account (the name they set themselves).
 *
 * It is returned only when the account itself owns this mailbox: the mailbox address must be an
 * address the account is signed in with. Nothing is taken from the address text, from another
 * person in a conversation, or from a different mailbox, so a mailbox that is not the account's
 * own is signed with no name rather than with a guess.
 */
export function ownerSignatureName(
  account: AccountIdentity | null | undefined,
  mailboxAddress: string | null | undefined,
): string | undefined {
  const name = account?.displayName?.replace(/\s+/g, " ").trim();
  const mailbox = mailboxAddress?.trim().toLowerCase();
  if (!name || !mailbox) return undefined;
  const owned = [account?.email, ...(account?.providerData ?? []).map((provider) => provider?.email)]
    .map((address) => address?.trim().toLowerCase())
    .filter((address): address is string => Boolean(address));
  return owned.includes(mailbox) ? name.slice(0, 80) : undefined;
}
