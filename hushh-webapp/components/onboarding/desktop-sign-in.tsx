"use client";

import { useEffect, useState } from "react";

import { Button } from "@hushh/morphy/ui/button";
import type { DesktopAccountBridge } from "@/lib/desktop/account";

/** Sign-in for the desktop app: the browser authorizes this computer, and the app takes over. */
export function DesktopSignIn({ account, onAuthenticated }: {
  account: DesktopAccountBridge;
  onAuthenticated: (customToken: string) => Promise<void>;
}) {
  const [state, setState] = useState<"ready" | "waiting" | "finishing">("ready");
  const [error, setError] = useState("");
  useEffect(() => () => void account.cancel(), [account]);

  async function signIn() {
    setState("waiting");
    setError("");
    try {
      const result = await account.signIn();
      if ("customToken" in result) {
        setState("finishing");
        await onAuthenticated(result.customToken);
      }
    } catch (cause) {
      // Electron puts its own words in front of the app's message.
      const text = cause instanceof Error ? cause.message.replace(/^.*Error: /, "") : "";
      setError(text || "Sign-in did not finish. Try again.");
    }
    setState("ready");
  }

  return (
    <div className="space-y-3 text-center text-sm">
      <p>
        {state === "waiting"
          ? "Authorize One in your browser, then come back here."
          : "One opens your browser. If you’re already signed in there, you only authorize this computer."}
      </p>
      <Button
        fullWidth
        size="lg"
        disabled={state !== "ready"}
        className="min-h-[53px] rounded-[var(--auth-control-radius)] text-base font-semibold"
        onClick={() => void signIn()}
      >
        {state === "ready" ? "Continue in your browser" : state === "waiting" ? "Waiting for your browser" : "Signing in"}
      </Button>
      {state === "waiting" ? (
        <Button type="button" variant="none" effect="fade" className="min-h-11 font-semibold text-inherit!" onClick={() => void account.cancel()}>
          Cancel
        </Button>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
