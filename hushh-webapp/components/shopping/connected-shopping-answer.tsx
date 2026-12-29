"use client";

import { useState, useRef } from "react";
import { apiJson } from "@/lib/services/api-client";
import type { Comparison } from "./comparison";
import { ShoppingAnswer } from "./chat-answer";

import { ShoppingBuyerRequests } from "./buyer-requests";

export function ConnectedShoppingAnswer({ token }: { token: string | null }) {
  const [data, setData] = useState<Comparison>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  async function check() {
    if (!token || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      setData(
        await apiJson<Comparison>("/api/one/shopping/hd600", {
          cache: "no-store",
          headers: { Authorization: "Bearer " + token },
        }),
      );
    } catch {
      setData(undefined);
      setError("Prices could not be verified. Try again.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <ShoppingAnswer
        data={data}
        busy={busy}
        refresh={token ? check : undefined}
        error={token ? error : "Unlock your vault to check live prices."}
      />
      {token && <ShoppingBuyerRequests key={token} token={token} />}
    </>
  );
}
