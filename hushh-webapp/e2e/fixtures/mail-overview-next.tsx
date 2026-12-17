import { createRoot } from "react-dom/client";

import { AppPageContentRegion, AppPageShell } from "@/components/app-ui/app-page-shell";
import { PrivateMailOverview } from "@/components/gmail/private-mail-overview";
import mailStyles from "@/components/gmail/mail-workspace.module.css";
import type { VerifiedAddressPeople } from "@/lib/profile/verified-address-people";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";

const mailbox = { accountId: "synthetic-account", credentialId: "synthetic-grant", email: "neha@hushh.ai" } as unknown as PrivateMailAccount;
const { scenario, avatar } = document.documentElement.dataset;
const fixturePhoto = (color: string) => avatar === "broken" ? "data:image/png;base64,"
  : "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path fill="#dce7fc" d="M0 0h32v32H0z"/><circle fill="${color}" cx="16" cy="12" r="6"/><path fill="${color}" d="M5 32a11 11 0 0 1 22 0z"/></svg>`);
const people: VerifiedAddressPeople = new Map(scenario === "allmail" ? [
  ["prof.sen@example.test", { userId: "sen", displayName: "Prof. Sen", photoUrl: fixturePhoto("navy") }],
  ["other@example.test", { userId: "other", displayName: "Earlier sender", photoUrl: fixturePhoto("black") }],
  ["neha@hushh.ai", { userId: "owner", displayName: "Neha", photoUrl: fixturePhoto("purple") }],
  ["neha.personal@example.com", { userId: "other-mailbox", displayName: "Personal mailbox", photoUrl: fixturePhoto("teal") }],
] : []);

createRoot(document.getElementById("root")!).render(
  <AppPageShell as="div" width="agent" headerContentSpacing="compact" className={`${mailStyles.typography} pb-24`}>
    <AppPageContentRegion>
      <PrivateMailOverview
        mailbox={mailbox}
        people={people}
        onDraft={() => undefined}
        onOpenFollowups={() => undefined}
        onOpenReceipt={() => undefined}
        onReconnect={() => undefined}
        onUnlock={() => undefined}
      />
    </AppPageContentRegion>
  </AppPageShell>,
);
