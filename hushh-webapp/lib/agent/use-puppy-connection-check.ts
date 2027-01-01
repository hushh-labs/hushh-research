"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { puppyMachineNoun } from "@/lib/agent/puppy-turn-copy";
import { RELAY_SETTING_LABEL } from "@/lib/desktop/relay";
import {
  refreshPuppyLink,
  type PuppyLink,
} from "@/lib/services/puppy-one-service";

const CHECK_FAILED = "Couldn't check your Puppy link right now. Try again in a moment.";

/** One copy for what a manual "Check connection" found, on every Puppy surface. */
export function puppyLinkCheckNote(link: PuppyLink, waitingForLocalBridge = false): string {
  const machine = link.device?.name || puppyMachineNoun(null);
  switch (link.state) {
    case "unlinked":
      return `No linked computer found yet. Turn on "${RELAY_SETTING_LABEL}" in the One desktop app first.`;
    case "revoked":
      return `That computer was unlinked. Turn on "${RELAY_SETTING_LABEL}" in the One desktop app to pair again.`;
    case "quiet":
      return `Found ${machine}, waiting for it to check in.`;
    case "live":
      return waitingForLocalBridge
        ? `Found ${machine}, waiting for local bridge.`
        : "";
    default:
      return CHECK_FAILED;
  }
}

/**
 * Manual Puppy link check. `localProbe` (the loopback bridge, where one
 * exists) runs alongside the link read and ends the check as soon as it
 * reports connected, so a slow link read never holds up a healthy Mac. A
 * newer check, an owner change or unmount discards an older result.
 */
export function usePuppyConnectionCheck(
  ownerId: string | null,
  localProbe?: () => Promise<boolean>,
) {
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState("");
  const seq = useRef(0);

  useEffect(() => {
    seq.current += 1;
    setChecking(false);
    setNote("");
    return () => {
      seq.current += 1;
    };
  }, [ownerId]);

  const clearNote = useCallback(() => setNote(""), []);
  /** Drop an in-flight check, e.g. when a fresher status read supersedes it. */
  const cancel = useCallback(() => {
    seq.current += 1;
    setChecking(false);
  }, []);

  const check = useCallback(async () => {
    const mine = ++seq.current;
    const current = () => seq.current === mine;
    setChecking(true);
    setNote("");
    const linkRead = refreshPuppyLink();
    try {
      if (localProbe) {
        let connected: boolean;
        try {
          connected = await localProbe();
        } catch {
          void linkRead.catch(() => undefined);
          if (current()) setNote(CHECK_FAILED);
          return;
        }
        if (connected) {
          void linkRead.catch(() => undefined);
          return;
        }
      }
      const link = await linkRead;
      if (current()) setNote(puppyLinkCheckNote(link, Boolean(localProbe)));
    } catch {
      if (current()) setNote(CHECK_FAILED);
    } finally {
      if (current()) setChecking(false);
    }
  }, [localProbe]);

  return { checking, note, check, clearNote, cancel };
}
