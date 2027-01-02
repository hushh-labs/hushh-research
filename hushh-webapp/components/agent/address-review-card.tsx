"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { serverNow } from "@/lib/agent/server-clock";
import type { AddressReview } from "@/lib/agent/address-review";
import { ApiService } from "@/lib/services/api-service";
import { oneChatKeyHeaders } from "@/lib/vault/one-chat-key";

/** The value exists only while this unlocked review is on screen. */
export function AddressReviewCard({ review, conversationId, vaultKey, isCurrent, onClose }: {
  review: AddressReview;
  conversationId: string;
  vaultKey: string;
  isCurrent: () => boolean;
  onClose: () => void;
}) {
  const [address, setAddress] = useState("");
  const [status, setStatus] = useState("");
  const active = useRef<AbortController | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const hide = () => {
      active.current?.abort();
      setAddress("");
      close.current();
    };
    const timer = window.setTimeout(hide, Math.max(0, review.expires * 1000 - serverNow()));
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", hide);
    return () => {
      active.current?.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", hide);
    };
  }, [review]);
  const reveal = async (handle: string) => {
    if (!isCurrent() || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    const current = () => !signal.aborted && isCurrent() && review.expires * 1000 > serverNow();
    setStatus("Checking address");
    try {
      const headers = await oneChatKeyHeaders(vaultKey);
      const response = await ApiService.ownerPodRequest(
        "agent-chat/conversations/" + encodeURIComponent(conversationId) + "/review-address",
        { method: "POST", cache: "no-store", signal, headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ handle }) }, false, undefined, undefined, current,
      );
      const data = response.ok && await response.json();
      if (!current() || typeof data?.address !== "string" || !data.address.includes("@")) throw new Error();
      setAddress(data.address);
      setStatus("");
    } catch {
      if (isCurrent() && !controller.signal.aborted) setStatus("Ask again to review this address.");
    } finally {
      active.current = null;
    }
  };
  return (
    <section aria-label="Private address review" data-private="true" data-sentry-block="" data-clarity-mask="true"
      className="rounded-[var(--app-card-radius-standard)] border border-[color:var(--app-card-border-standard)] bg-card p-3.5 text-sm text-card-foreground">
      {address ? <p className="break-all px-2" translate="no">{address}</p> : review.choices.map((choice) => (
        <Button key={choice.id} type="button" variant="subdued" className="min-h-11 w-full"
          onClick={() => { void reveal(choice.id); }}>
          Review address{review.choices.length > 1 ? " · " + choice.hint : ""}
        </Button>
      ))}
      <div className="flex items-center justify-between gap-2 px-2">
        <span className="text-xs text-foreground/70">{status || "Only you can see this. Nothing sent."}</span>
        <Button type="button" variant="ghost" size="sm" className="min-h-11" onClick={onClose}>Close</Button>
      </div>
    </section>
  );
}
