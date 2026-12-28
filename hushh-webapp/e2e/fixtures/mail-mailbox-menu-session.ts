/** What the owner calls the made-up mailboxes of the menu: one renamed at full length, the others as they start. */
import { mailboxNames } from "@/lib/mail/mailbox-names";

const names = mailboxNames(["neha.sample@gmail.com", "neha@northwind.example", "neha.a.very.long.name@studio.example.com"],
  [{ address: "neha.a.very.long.name@studio.example.com", name: "WWWWWWWWWWWWWWWWWWWWWWWW" }]);
export const usePrivateMailSession = () => ({ mailboxNames: names });
