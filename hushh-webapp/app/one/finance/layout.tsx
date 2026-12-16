import type { ReactNode } from "react";

import { MarketCurrencyBridge } from "@/components/kai/shared/market-currency-bridge";
import { KaiPrivateAgentGate } from "@/components/kai/kai-private-agent-gate";

/** Finance is served from the hub only for a Shared owner (owner_placement_guard.py). */
export default function OneFinanceLayout({ children }: { children: ReactNode }) {
  return (
    <div className="contents" data-one-type-scale="16-14-12">
      <KaiPrivateAgentGate>
        <MarketCurrencyBridge />
        {children}
      </KaiPrivateAgentGate>
    </div>
  );
}
