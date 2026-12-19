"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "@/components/icons";
import { MaterialRipple } from "@hushh/morphy/ui/material-ripple";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { cn } from "@/lib/utils";
import { copyTextToClipboard } from "@/components/agent/chat-markdown-link";

export function ChatCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const handleCopy = async () => {
    try {
      await copyTextToClipboard(text);
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1400);
    } catch {
      morphyToast.error("Could not copy response.");
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="relative grid h-7 w-7 place-items-center rounded-md border border-transparent text-[rgba(0,0,0,0.46)] transition-[background-color,border-color,color,opacity] duration-[120ms] ease-[var(--ease-out)] motion-reduce:transition-none active:enabled:opacity-80 [@media(hover:hover)_and_(pointer:fine)]:hover:border-black/10 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/[0.04] [@media(hover:hover)_and_(pointer:fine)]:hover:text-[#1d1d1f] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 dark:text-zinc-500 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:border-white/10 [@media(hover:hover)_and_(pointer:fine)]:dark:hover:bg-white/[0.06] [@media(hover:hover)_and_(pointer:fine)]:dark:hover:text-zinc-200"
      aria-label={copied ? "Response copied" : "Copy response"}
      title={copied ? "Copied" : "Copy response"}
    >
      <Copy
        className={cn(
          "col-start-1 row-start-1 h-3.5 w-3.5 transition-[transform,opacity] duration-[140ms] ease-[var(--ease-out)] motion-reduce:transition-none",
          copied ? "scale-75 opacity-0" : "scale-100 opacity-100",
        )}
      />
      <Check
        className={cn(
          "col-start-1 row-start-1 h-3.5 w-3.5 text-[color:var(--app-accent)] transition-[transform,opacity] duration-[140ms] ease-[var(--ease-out)] motion-reduce:transition-none",
          copied ? "scale-100 opacity-100" : "scale-75 opacity-0",
        )}
      />
      <MaterialRipple variant="none" effect="glass" />
    </button>
  );
}
