import { useState } from "react";
import { createRoot } from "react-dom/client";

import { MailboxProvider, MailboxSwitch } from "../../components/gmail/mail-header";

const ACCOUNTS = [
  { id: "a", email: "sharukhan18vk@gmail.com" },
  { id: "b", email: "sharuk@hushh.ai" },
  { id: "c", email: "sharukhansharukhan926@gmail.com" },
];

/** The real mailbox header and menu, over coloured content so the glass has something to blur. */
function Fixture() {
  const [shown, setShown] = useState<readonly string[]>(["c"]);
  return (
    <div className="min-h-screen bg-background p-4 text-foreground">
      <MailboxProvider value={{
        accounts: ACCOUNTS,
        shown,
        counts: { a: 0, b: 0, c: 33 },
        onShow: setShown,
        onAddAccount: () => {},
      }}><MailboxSwitch /></MailboxProvider>
      <div style={{ marginTop: 24, display: "grid", gap: 12 }}>
        <div style={{ height: 120, borderRadius: 24, background: "linear-gradient(120deg,#ff7aa8,#7aa8ff)" }} />
        <p>Asked by sharukhan18vk@gmail.com · Due 9 December</p>
        <div style={{ height: 120, borderRadius: 24, background: "linear-gradient(120deg,#7affc9,#ffd37a)" }} />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
