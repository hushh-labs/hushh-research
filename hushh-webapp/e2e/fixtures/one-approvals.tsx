import { useState } from "react";
import { createRoot } from "react-dom/client";
import { OneAgentProfileSheet } from "../../components/agent/one-agent-profile-sheet";
import { ShieldCheck } from "../../components/icons";
import type { FeedActionable } from "../../lib/feed/use-feed-actionables";

const request: FeedActionable = {
  id: "review",
  title: "Review shared information",
  description: "Alex wants to see your contact details.",
  actions: [],
  href: "/one/consent",
  icon: ShieldCheck,
  iconTone: "capability",
  sortAt: 1,
};

export function useFeedActionables() {
  const [error, setError] = useState(true);
  return {
    loading: false,
    error: error ? "private provider error" : null,
    retry: async () => setError(false),
    actionables: [
      request,
      null,
      {
        ...request,
        id: "decision",
        title: "Connection request from " + "Alex".repeat(16),
        href: null,
        actions: [
          { key: "deny", label: "Decline", tone: "danger", confirm: true, run: () => { throw new Error("offline"); } },
          { key: "review", label: "Review connection details", tone: "primary", run: () => {} },
        ],
      },
    ],
  };
}

createRoot(document.getElementById("root")!).render(<OneAgentProfileSheet open onOpenChange={() => {}} />);
