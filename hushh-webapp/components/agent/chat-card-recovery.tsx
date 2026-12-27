"use client";

import { useRef, useState } from "react";
import { Button } from "@hushh/morphy/ui/button";

/** Stands where One said a card would be, with one way to get it back. */
export function ChatCardRecovery({ disabled = false, onShowAgain }: {
  disabled?: boolean;
  onShowAgain: () => Promise<void>;
}) {
  const [working, setWorking] = useState(false);
  const inFlight = useRef(false);
  return (
    <div
      role="status"
      data-testid="chat-card-recovery"
      data-one-type-scale="16-14-12"
      className="my-2 flex flex-wrap items-center gap-x-3 text-sm text-muted-foreground"
    >
      <span>This card isn’t open anymore.</span>
      <Button
        type="button"
        variant="plain"
        className="min-h-11"
        disabled={disabled || working}
        onClick={async () => {
          if (inFlight.current) return;
          inFlight.current = true;
          setWorking(true);
          try {
            await onShowAgain();
          } finally {
            inFlight.current = false;
            setWorking(false);
          }
        }}
      >
        Show it again
      </Button>
    </div>
  );
}
