"use client";

import { useEffect, useRef, useState } from "react";

import { Button } from "@hushh/morphy/ui/button";
import { HelperText } from "@/components/app-ui/typography";
import { desktopAccount, desktopErrorText, type DesktopBrowserTask } from "@/lib/desktop/account";

/**
 * A step that the desktop app leaves to the person's browser. `onFinished` always runs when the wait
 * ends, because the step can be done even if the browser never came back. Read the result there.
 */
export function DesktopBrowserStep({ task, label, onFinished }: {
  task: DesktopBrowserTask;
  label: string;
  onFinished: (cameBack: boolean) => void | Promise<void>;
}) {
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState("");
  const finished = useRef(onFinished);
  useEffect(() => { finished.current = onFinished; });

  // Leaving this screen doesn't end the wait, so the browser can still bring the person back.
  async function open() {
    setWaiting(true);
    setError("");
    try {
      const cameBack = await desktopAccount()!.finishInBrowser(task);
      await finished.current(cameBack);
    } catch (cause) {
      setError(desktopErrorText(cause) || "This did not finish. Try again.");
    }
    setWaiting(false);
  }

  return (
    <div className="space-y-2">
      <Button size="compact" disabled={waiting} onClick={() => void open()}>
        {waiting ? "Waiting for your browser" : label}
      </Button>
      {waiting ? (
        <>
          <HelperText role="status">Finish in your browser. One then comes back by itself.</HelperText>
          <Button size="compact" variant="none" onClick={() => void desktopAccount()?.cancel()}>Cancel</Button>
        </>
      ) : null}
      {error ? <HelperText role="alert">{error}</HelperText> : null}
    </div>
  );
}
