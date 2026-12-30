import { useState } from "react";
import { createRoot } from "react-dom/client";

import { TopShellTabs } from "../../components/app-ui/top-shell-tabs";
import { MAIN_TABS } from "../../components/calendar/calendar-schedule-presentation";
import { mailTabs } from "../../lib/mail/mail-inbox-sections";
import { connectUnifiedTabs, TOP_SHELL_TAB_REGISTRY } from "../../lib/navigation/top-shell-tabs";

const words = (...labels: string[]) => labels.map((label) => ({ value: label, label }));
/** Every screen with tabs, with the numbers a busy account shows. */
const EVERY = [
  ...Object.values(TOP_SHELL_TAB_REGISTRY),
  connectUnifiedTabs("connections"),
  { id: "location", tabs: TOP_SHELL_TAB_REGISTRY.location.tabs.map((tab) => ({ ...tab, badge: 120 })) },
  { id: "calendar", tabs: MAIN_TABS },
  { id: "gmail-workspace", tabs: [...mailTabs] },
  { id: "wallet", tabs: words("Cards", "Add", "Sharing") },
  { id: "vault", tabs: [...words("All", "Logins", "Cards (128)"), { value: "keys", label: "Keys & IDs (128)", compactLabel: "Keys (128)" }] },
  { id: "files", tabs: words("Files", "Personal wiki") },
  { id: "feed", tabs: words("For you", "Notifications") },
  { id: "goals", tabs: words("Tasks", "Goals") },
];

function ConsentTabStrip() {
  const [value, setValue] = useState("requests");
  return (
    <main className="app-page-shell mx-auto max-w-[880px] px-[var(--page-inline-gutter-standard)]" data-consent-presentation="workspace">
      <TopShellTabs tabSet={{ ...TOP_SHELL_TAB_REGISTRY.consent, activeValue: value }} onValueChange={setValue} />
      <p data-testid="selected-consent-tab">{value}</p>
    </main>
  );
}

function EveryTabStrip() {
  return (
    <main className="app-page-shell mx-auto grid max-w-[880px] gap-4 px-[var(--page-inline-gutter-standard)]">
      {EVERY.map((set, index) => (
        <TopShellTabs key={index} onValueChange={() => {}} tabSet={{ id: set.id, label: set.id, queryParam: null,
          activeValue: set.tabs[0]!.value, tabs: set.tabs.map((tab) => ({ href: "/", ...tab })) }} />
      ))}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(location.search === "?every" ? <EveryTabStrip /> : <ConsentTabStrip />);
