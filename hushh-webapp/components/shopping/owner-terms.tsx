"use client";

import { useCallback } from "react";
import { useCommerceRead } from "@/components/consent/use-commerce-session";
import {
  ScopeCommerceService,
  formatCommerceMicroUsd,
} from "@/lib/services/scope-commerce-service";

export function OwnerTerms({
  requestId,
  expectedScope,
}: {
  requestId: string;
  expectedScope?: string;
}) {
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
  if (
    data.role !== "owner" ||
    data.request_id !== requestId ||
    (expectedScope &&
      (data.machine_scope !== expectedScope ||
        !(data.recipient_label || data.counterpart_label) ||
        !data.purpose.trim()))
  )
    return <p>Owner terms could not be confirmed.</p>;
  const seconds = data.duration_seconds;
  const term =
    seconds % 86400 === 0
      ? seconds / 86400 + " days"
      : seconds % 3600 === 0
        ? seconds / 3600 + " hours"
        : seconds + " seconds";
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
      <p>Requested access period: {term}</p>
      {data.tariff && (
        <p>
          Listed price:{" "}
          {(data.tariff.price_cents / 100).toLocaleString("en-US", {
            style: "currency",
            currency: "USD",
          })}{" "}
          per {data.tariff.base_duration_seconds / 3600} hours
        </p>
      )}
      {expectedScope && <p>Requested field: {data.machine_scope}</p>}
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
