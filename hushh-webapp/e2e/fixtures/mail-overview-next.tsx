import { createRoot } from "react-dom/client";

import { AppPageContentRegion, AppPageShell } from "@/components/app-ui/app-page-shell";
import { PrivateMailOverview } from "@/components/gmail/private-mail-overview";
import mailStyles from "@/components/gmail/mail-workspace.module.css";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";

const mailbox = { accountId: "synthetic-account", credentialId: "synthetic-grant", email: "neha@hushh.ai" } as unknown as PrivateMailAccount;

createRoot(document.getElementById("root")!).render(
  <AppPageShell as="div" width="reading" headerContentSpacing="compact" className={`${mailStyles.typography} pb-24`}>
    <AppPageContentRegion>
      <PrivateMailOverview
        mailbox={mailbox}
        onDraft={() => undefined}
        onOpenFollowups={() => undefined}
        onOpenReceipt={() => undefined}
        onReconnect={() => undefined}
        onUnlock={() => undefined}
      />
    </AppPageContentRegion>
  </AppPageShell>,
);
