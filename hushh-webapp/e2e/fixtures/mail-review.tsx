import { useState } from "react";
import { createRoot } from "react-dom/client";

import { AdaptiveDetailSurface } from "@/components/app-ui/settings-ui";
import { MailConversation } from "@/components/gmail/mail-conversation";
import ui from "@/components/gmail/mail-followup-dialog.module.css";
import { MailReviewDialog } from "@/components/gmail/mail-review-dialog";
import styles from "@/components/gmail/mail-review.module.css";
import mailStyles from "@/components/gmail/mail-workspace.module.css";
import type { AttentionItem } from "@/lib/mail/mail-brief-client";

const address = "neha@owner.example";
const items = [
  ["Get the signed document", "Signed copy needed before the next lab email."],
  ["Get the final brand assets", "The page needs the final logo and banners."],
  ["Choose the payment term", "Choose 30 or 45 days to move the agreement forward."],
  ["Get the revised quote", "Quote promised for 20 Nov. Still awaiting the reply."],
].map(([title, reason], i): AttentionItem => ({
  title, reason, id: String(i), kind: i === 2 ? "reply" : "follow_up",
  context: null, person: "Sam", due: null, term: null, obligations: [],
  action: { kind: i === 2 ? "draft_reply" : "draft_followup", sourceId: String(i), draft: null },
  evidence: [{
    sourceId: String(i), direction: "received", on: "2026-11-20",
    from: "Sam", senderAddress: "lab.contact@university.example", quote: reason,
  }],
}));

const conversation = {
  truncated: false,
  items: [
    {
      source: "request", sender: "Sam", received_at: "2026-11-21T15:15:00+05:30", subject: "Pricing for the launch",
      body: "Please send the pricing sheet to Priya.", body_truncated: false, to: address,
    },
    {
      source: "sent", sender: "Neha", received_at: "2026-11-22T09:38:00+05:30", subject: "Re: Pricing for the launch",
      body: "Hi Priya,\n\nI’ve attached the approved pricing sheet for your review.\n\nBest,\nNeha",
      files: ["Pricing-sheet.txt"], body_truncated: false, to: "priya@northstar.example",
    },
  ],
};

function Fixture() {
  const [open, setOpen] = useState<"review" | "conversation" | null>("review");
  const close = () => setOpen(null);
  if (open === "review") {
    return <MailReviewDialog guidance address={address} mailbox={{ account: "lab", connection: "grant", address }}
      items={items} onClose={close} onSelect={(item, note, tone) => {
        document.documentElement.dataset.selection = JSON.stringify({ source: item.action.sourceId, note, tone });
        close();
      }} />;
  }
  if (!open) return <button onClick={() => setOpen("conversation")}>View sent email</button>;
  return (
    <AdaptiveDetailSurface
      open title="Conversation" onOpenChange={close} mobilePresentation="sheet"
      desktopMaxWidthClassName="sm:!max-w-[560px]" bodyClassName={ui.body}
      surfaceClassName={`${mailStyles.typography} ${mailStyles.portal} ${styles.surface}`}
    >
      <MailConversation page={conversation} source="sent" title="Pricing sheet sent to Priya"
        address={address} busy={false} onDownload={close} />
    </AdaptiveDetailSurface>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
