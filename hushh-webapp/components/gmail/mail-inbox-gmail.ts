import { openExternalUrl } from "@/lib/utils/browser-navigation";

/** A place in Gmail, its inbox unless another is named, signed in to the mailbox that is named here and never to another one. */
export function openGmailInbox(address: string | null | undefined, place = "inbox") {
  if (address) openExternalUrl(`https://mail.google.com/mail/?authuser=${encodeURIComponent(address)}#${place}`);
}
