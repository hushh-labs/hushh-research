import { useEffect, useState, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import { MailFollowupsSessionWatch } from "@/components/gmail/mail-followups-session-watch";
import mailStyles from "@/components/gmail/mail-workspace.module.css";
import { MailBriefSections } from "@/components/gmail/mail-brief";
import { MailFollowupsScreen } from "@/components/gmail/mail-followups-screen";
import type { MailBrief } from "@/lib/mail/mail-brief-client";

/** A mailbox where One found nothing itself, so every row is one the owner tracks. */
const brief: MailBrief = { account: "a", generatedAt: new Date().toISOString(), attention: [], updates: [], reminders: [],
  coverage: { messages: 9, windowDays: 7, mayBePartial: false } };
const noop = () => undefined;

/** Overview and Follow-ups are two views of one list; a test opens the other with a "view" event. */
function Sections({ followups }: { followups: ComponentProps<typeof MailBriefSections>["followups"] }) {
  const [view, setView] = useState<"overview" | "followups">("followups");
  useEffect(() => {
    const change = (event: Event) => setView((event as CustomEvent<"overview" | "followups">).detail);
    window.addEventListener("view", change);
    return () => window.removeEventListener("view", change);
  }, []);
  return <MailBriefSections brief={{ status: "ready", data: brief, error: null, refreshing: false, fetchedAt: Date.now() }} followups={followups}
    view={view} receiptUpdates={[]} draftBusy={null} draftFailure={null} onWhy={noop} onDraft={noop} onOpenReceipt={noop} onRetry={noop} onReconnect={noop} onUnlock={noop} />;
}

const session = {
  userId: "fixture", vaultKey: "fixture", vaultOwnerToken: "fixture",
};

document.documentElement.dataset.fixturePrivateMail = "true";

createRoot(document.getElementById("root")!).render(
  <div
    className={mailStyles.typography}
    style={{
      maxWidth: 1056,
      margin: "auto",
      padding: "16px 20px 80px",
      height: "100dvh",
      overflowY: "auto",
    }}
  >
    <MailFollowupsSessionWatch session={session} />
    <MailFollowupsScreen session={session} account="a" connection="slot-a" verifiedAddress="a@example.test" draw={(followups) => <Sections followups={followups} />} />
    <Toaster />
  </div>,
);
