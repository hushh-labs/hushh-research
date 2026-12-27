import { mailboxNames, type MailboxNames } from "@/lib/mail/mailbox-names";
import { usePrivateMailSession } from "@/lib/mail/private-mail-session";

/** Without the owner's mailboxes, an address is all there is to show. */
const ADDRESSES = mailboxNames([], []);

/** What each of the owner's mailboxes is called. Only for showing which mailbox: requests and comparisons use the address. */
export const useMailboxNames = (): MailboxNames => usePrivateMailSession()?.mailboxNames ?? ADDRESSES;
