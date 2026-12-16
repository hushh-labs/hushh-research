import { createRoot } from "react-dom/client";

import { AppPageContentRegion, AppPageShell } from "@/components/app-ui/app-page-shell";
import { PrivateMailOverview } from "@/components/gmail/private-mail-overview";
import mailStyles from "@/components/gmail/mail-workspace.module.css";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";

const mailbox = { accountId: "synthetic-account", credentialId: "synthetic-grant", email: "neha@hushh.ai" } as unknown as PrivateMailAccount;
const { scenario, avatar } = document.documentElement.dataset;
const ownerAvatarUrl = scenario === "allmail"
  ? avatar === "broken"
    ? "data:image/png;base64,"
    : "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path fill="#dce7fc" d="M0 0h32v32H0z"/><circle fill="#47639a" cx="16" cy="12" r="6"/><path fill="#47639a" d="M5 32a11 11 0 0 1 22 0z"/></svg>')
  : null;

createRoot(document.getElementById("root")!).render(
  <AppPageShell as="div" width="agent" headerContentSpacing="compact" className={`${mailStyles.typography} pb-24`}>
    <AppPageContentRegion>
      <PrivateMailOverview
        mailbox={mailbox}
        ownerAvatarUrl={ownerAvatarUrl}
        onDraft={() => undefined}
        onOpenFollowups={() => undefined}
        onOpenReceipt={() => undefined}
        onReconnect={() => undefined}
        onUnlock={() => undefined}
      />
    </AppPageContentRegion>
  </AppPageShell>,
);
