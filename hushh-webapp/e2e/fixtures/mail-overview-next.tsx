import { useEffect, useState, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";

import { AppPageContentRegion, AppPageShell } from "@/components/app-ui/app-page-shell";
import { Toaster } from "@/components/ui/sonner";
import { PrivateMailOverview } from "@/components/gmail/private-mail-overview";
import mailStyles from "@/components/gmail/mail-workspace.module.css";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";

publishValidatedAuthSessionOwner("fixture-owner");

/** The page has two tabs over one check; a test opens the other one with a "view" event. */
function Overview(props: ComponentProps<typeof PrivateMailOverview>) {
  const [view, setView] = useState<"overview" | "followups">("overview");
  useEffect(() => {
    const change = (event: Event) => setView((event as CustomEvent<"overview" | "followups">).detail);
    window.addEventListener("view", change);
    return () => window.removeEventListener("view", change);
  }, []);
  return <PrivateMailOverview {...props} view={view} />;
}

const mailbox = { accountId: "synthetic-account", credentialId: "synthetic-grant", email: "neha@hushh.ai" } as unknown as PrivateMailAccount;
createRoot(document.getElementById("root")!).render(
  <AppPageShell as="div" width="agent" headerContentSpacing="compact" className={`${mailStyles.typography} pb-24`}>
    <AppPageContentRegion>
      <Overview
        mailbox={mailbox}
        onReconnect={() => undefined}
        onUnlock={() => undefined}
      />
    </AppPageContentRegion>
    <Toaster position="top-center" />
  </AppPageShell>,
);
