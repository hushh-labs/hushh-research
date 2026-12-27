import { createRoot } from "react-dom/client";
import { ActiveDelegationsPanel } from "@/components/vault-delegation/ActiveDelegationsPanel";
import { VaultDelegationHistoryList } from "@/components/vault-delegation/vault-delegation-history-list";
import { DelegationApprovalCard } from "@/components/vault-delegation/DelegationApprovalCard";
import type { DelegationRequest } from "@/lib/vault-delegation/contracts";

function id(n: number) {
  return `adfc3659-34dc-4f17-b422-${String(n).padStart(12, "0")}`;
}

const request: DelegationRequest = {
  ownerId: id(1),
  requesterId: id(2),
  requestId: id(3),
  credentialId: id(4),
  connectionId: id(5),
  credentialName: "Family flights",
  verifiedHandle: "@alex",
  purpose: "sign_in",
  origin: "https://airline.example",
  maxUses: 2,
};

const now = Math.floor(Date.now() / 1000);
const noop = () => {};
createRoot(document.getElementById("root")!).render(
  <main style={{ display: "grid", gap: 16, padding: 16, justifyItems: "center" }}>
    <DelegationApprovalCard ownerId={request.ownerId} request={request} onApprove={noop} onDecline={noop} />
    <ActiveDelegationsPanel
      ownerId={request.ownerId}
      leases={[
        { ...request, requestId: id(7), leaseId: id(6), expiresAt: now + 900, usedCount: 0 },
        { ...request, requestId: id(10), requesterId: id(11), leaseId: id(12), connectionId: id(13),
          verifiedHandle: "@sam", credentialName: "Shared utilities", credentialId: id(14),
          origin: "https://billing.example", expiresAt: now + 3600, usedCount: 1 },
      ]}
      onRevoke={noop}
      onRevokeAll={noop}
    />
    <VaultDelegationHistoryList entries={[
      { id: id(9), ownerId: request.ownerId, event: "consumed", usedCount: 1, at: now - 60,
        request: { ...request, requestId: id(8), origin: "https://long-reservations-subdomain.airline.example" } },
    ]} />
  </main>,
);
