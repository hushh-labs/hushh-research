import type { PrivateGoogleAccount } from "@/lib/services/private-google-connections";

/** The one name for a connection whose sign-in lapsed. Its action is always "Reconnect". */
export const RECONNECT_NEEDED = "Reconnect needed";

export function googleAccountAccessLabel(account: PrivateGoogleAccount): string {
  if (account.status === "needs_reauth") return RECONNECT_NEEDED;
  if (account.custody === "hub" && account.connectorId === "gmail") {
    return "Hosted connection · reconnect to move to your private agent";
  }
  const prefix = account.isDefault ? "Primary · " : "";
  if (!account.capabilities.read) return prefix + "Read access not granted";
  return prefix + (account.capabilities.manage ? "Reading & changes" : "Reading only");
}

/** Presentation only; connector owners retain all permission and action authority. */
export function connectorAccessPurpose(id: string): string {
  switch (id) {
    case "gmail": return "Find mail and help with replies, within the permissions you grant.";
    case "drive":
    case "google_drive": return "Use connected files to answer questions.";
    case "calendar": return "Use your calendar to help plan your time.";
    case "contacts": return "Use Google Contacts to help you find people.";
    case "plaid": return "Use connected accounts for Finance. Open to review or disconnect each bank.";
    case "stripe": return "Manage payments, earnings, and optional Stripe Sandbox tools.";
    default: return "Review what this app allows One to use.";
  }
}
