/** One answer that lists emails, in the real chat bubble, over a made-up mailbox. */
import { createRoot } from "react-dom/client";

import { AgentMarkdown } from "../../components/agent/agent-markdown";
import { MailRowsProvider } from "../../components/agent/mail-answer-rows";
import { OneChatBubble } from "../../components/agent/chat-message-styles";
import { parseMailRows } from "../../lib/agent/mail-rows";

const place = (number: number, files: object[]) => ({
  number, files, source: `ms1.${"s".repeat(18)}${number}`, account: "work", connection: "grant", address: "me@example.com",
});
const rows = parseMailRows([
  place(1, []),
  place(2, [
    { index: 1, name: "Quarterly partnership agreement with every signature page, final version 12.pdf", size: 2_480_000, type: "application/pdf" },
    { index: 2, name: "logo.png", size: 18_000, type: "image/png" },
  ]),
  place(3, []),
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
  </main>,
);
