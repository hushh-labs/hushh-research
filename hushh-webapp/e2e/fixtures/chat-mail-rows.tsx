/** One answer that lists emails, in the real chat bubble, over a made-up mailbox. */
import { createRoot } from "react-dom/client";

import { AgentMarkdown } from "../../components/agent/agent-markdown";
import { MailRowActions, MailRowsProvider } from "../../components/agent/mail-answer-rows";
import { OneChatBubble } from "../../components/agent/chat-message-styles";
import { parseMailRows } from "../../lib/agent/mail-rows";

const place = (number: number, files: object[]) => ({
  number, files, source: `ms1.${"s".repeat(18)}${number}`, account: "work", connection: "grant", address: "me@example.com",
});
const rows = parseMailRows([
  place(1, []),
  place(2, [
    { index: 1, name: "Quarterly_partnership_agreement_with_every_signature_page_final_version_12.pdf", size: 2_480_000, type: "application/pdf" },
    { index: 2, name: "logo.png", size: 18_000, type: "image/png" },
  ]),
  place(3, []),
  place(4, [{ index: 1, name: "Statement_of_work_and_every_schedule_signed_by_both_sides_final_copy.pdf", size: 90_000, type: "application/pdf" }]),
]);
const ANSWER = [
  "Three emails from Manish match. The newest asks for your signature by Friday.",
  "",
  "- **Manish Sainani** · [Agreement for your signature](#one-mail-read-1), Dec 27, 2026",
  "- **Manish Sainani** · [Quarterly partnership agreement and the brand files for the launch page](#one-mail-read-2), Dec 26, 2026",
  "- **manish.sainani.partnerships.team@averylongcompanyname.example** · [Hello](#one-mail-read-3), Dec 24, 2026",
  "",
  "**Harbor Vet** · [Biscuit's visit](#one-mail-read-1), Dec 22, 2026",
].join("\n");

const act = (prompt: string) => { document.body.dataset.asked = prompt; };

createRoot(document.getElementById("root")!).render(
  <main data-one-chat-surface="" className="mx-auto w-full max-w-3xl p-4">
    <OneChatBubble role="assistant">
      <MailRowsProvider rows={rows} onChatAction={act}><AgentMarkdown text={ANSWER} onChatAction={act} /></MailRowsProvider>
    </OneChatBubble>
    {/* The sources list shows the same row outside the answer's own text style. */}
    <MailRowsProvider rows={rows} onChatAction={act}><MailRowActions number={4} onAction={act} /></MailRowsProvider>
  </main>,
);
