"use client";

import { useCallback } from "react";
import { useCommerceRead } from "@/components/consent/use-commerce-session";
import {
  ScopeCommerceService,
  formatCommerceMicroUsd,
} from "@/lib/services/scope-commerce-service";

export function OwnerTerms({ requestId }: { requestId: string }) {
  const load = useCallback(
    (token: string) => ScopeCommerceService.scopeRequest(token, requestId),
    [requestId],
  );
  const { data, error, refresh } = useCommerceRead(
    "shopping-review:" + requestId,
    load,
    () => false,
  );
  if (error)
    return (
      <p>
        Commercial terms unavailable.{" "}
        <button onClick={() => void refresh()}>Retry</button>
      </p>
    );
  if (!data) return <p role="status">Checking current terms…</p>;
  if (data.role !== "owner" || data.request_id !== requestId)
    return <p>Owner terms could not be confirmed.</p>;
  const net = data.purchase?.net_earnings_micro_usd;
  return (
    <div className="sp-expand">
      <b>
        {data.recipient_label ||
          data.counterpart_label ||
          "Recipient unconfirmed"}
      </b>
      <p>
        {data.scope_label || data.scope_handle} · {data.purpose}
      </p>
      <p>
        {net === undefined
          ? "Net compensation is not available yet."
          : "Net under these terms: " + formatCommerceMicroUsd(net)}
      </p>
      {typeof net === "number" && net < 0 && (
        <p>Fees exceed the price. Sharing can cost you money.</p>
      )}
      {data.purchase && <p>Commerce status: {data.purchase.status}</p>}
      <a
        href={"/one/consent?commerceRequestId=" + encodeURIComponent(requestId)}
      >
        Review current agreement →
      </a>
    </div>
  );
}
