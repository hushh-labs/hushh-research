import { isValidatedAuthSessionOwnerCurrent, snapshotValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { ownerUsesPrivateConnectorCustody } from "@/lib/one/connector-custody";

export type MeetingMail = { subject: string; sender: string };

/** An explicit brief request can show related subjects from this exact mailbox.
 * Treat invite text as a literal, never as Gmail search operators. */
export async function readMeetingMail(input: {
  userId: string;
  accountEmail: string;
  title: string;
  organizer?: string;
  getVaultOwnerToken?: () => string | null;
  signal: AbortSignal;
}): Promise<MeetingMail[]> {
  const { userId, signal } = input;
  const owner = snapshotValidatedAuthSessionOwner();
  const current = () => !signal.aborted && owner?.userId === userId && isValidatedAuthSessionOwnerCurrent(owner);
  const address = input.accountEmail.trim().toLowerCase();
  const title = input.title.trim().replace(/["\\\r\n]/g, " ").slice(0, 160).trim();
  const organizer = input.organizer?.trim().toLowerCase();
  if (!current() || !address || !title || !organizer || !/^[\w.+-]+@[\w.-]+$/.test(organizer)) return [];
  const query = `subject:"${title}" from:${organizer}`;
  let items: { subject: string | null; sender: string | null }[];
  if (await ownerUsesPrivateConnectorCustody(userId)) {
    const { privateMailAccounts } = await import("@/lib/services/private-google-connections");
    if (!current()) return [];
    const accounts = await privateMailAccounts(signal);
    const account = accounts.find(row => row.status === "connected" && row.capabilities.read && row.email?.toLowerCase() === address);
    if (!account || !current()) return [];
    const { MailFollowupsService } = await import("@/lib/services/mail-followups-service");
    if (!current()) return [];
    const box = await MailFollowupsService.account(account.accountId, account.credentialId, signal);
    if (box.address.toLowerCase() !== address || !current()) return [];
    items = (await MailFollowupsService.search(box, query, signal)).items;
  } else {
    const vaultOwnerToken = input.getVaultOwnerToken?.();
    if (!vaultOwnerToken || !current()) return [];
    const { searchMail } = await import("@/lib/mail/mail-overview-client");
    if (!current() || input.getVaultOwnerToken?.() !== vaultOwnerToken) return [];
    const page = await searchMail({ vaultOwnerToken, expectedAccount: address, query, signal });
    if (page.account.toLowerCase() !== address || input.getVaultOwnerToken?.() !== vaultOwnerToken) return [];
    items = page.items;
  }
  return current() ? items.flatMap(item => item.subject && item.sender
    ? [{ subject: item.subject, sender: item.sender }] : []).slice(0, 3) : [];
}
