"use client";

import {
  delegationEnabled,
  isDelegationRequest,
  type DelegationRequest,
} from "@/lib/vault-delegation/contracts";
import type { Decision } from "./shared";
import { VaultDelegationRequestCard } from "./vault-delegation-request-card";

type Props = {
  /** Identity from the unlocked owner session, independent of the request. */
  ownerId: string;
  request: DelegationRequest;
  onApprove: (request: DelegationRequest, minutes: number) => Decision;
  onDecline: (request: DelegationRequest) => Decision;
};

export function DelegationApprovalCard({ ownerId, request, onApprove, onDecline }: Props) {
  if (!delegationEnabled() || !isDelegationRequest(request) || request.ownerId !== ownerId) {
    return null;
  }
  return (
    <VaultDelegationRequestCard
      key={ownerId}
      request={request}
      onApprove={onApprove}
      onDecline={onDecline}
    />
  );
}
