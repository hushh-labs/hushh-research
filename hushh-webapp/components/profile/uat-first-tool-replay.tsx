"use client";

import { Capacitor } from "@capacitor/core";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { SettingsGroup } from "@/components/profile/settings-ui";
import { Input } from "@/components/ui/input";
import { resolveDiagnosticEnvironment } from "@/lib/app-env";
import {
  getAuthSessionGeneration,
  isValidatedAuthSessionOwnerCurrent,
  snapshotValidatedAuthSessionOwner,
  subscribeAuthSessionGeneration,
  type AuthSessionOwnerSnapshot,
} from "@/lib/auth/session-owner";
import { Button } from "@hushh/morphy/ui/morphy";
import {
  replayCaseIds,
  replayFirstTool,
  useFirstToolReplayVault,
} from "@/lib/services/pod-first-tool-replay";
import { useVault } from "@/lib/vault/vault-context";
import {
  isVaultSessionEpochCurrent,
  snapshotVaultSessionEpoch,
  subscribeVaultSessionEpoch,
} from "@/lib/vault/session-epoch";

const imagePattern = /^uat-[0-9a-f]{40}-[1-9][0-9]{0,19}-[1-9][0-9]{0,9}$/;
const total = 152;
// Match vault-context's scheduled renewal lead and the replay transport deadline.
// Admission time can add overhead, so check again before each serial request.
const renewalLeadMs = 5 * 60_000;
const requestBudgetMs = 100_000;
// ConsentDBService.renew_vault_owner_token may reuse a session outside its final hour.
const renewalWindowMs = 60 * 60_000;

function hasReplayWindow(expiresAt: number | null, remaining: number) {
  return expiresAt !== null && Number.isFinite(expiresAt) &&
    expiresAt - Date.now() > renewalLeadMs + remaining * requestBudgetMs;
}

// Keep the export narrow even if the client later adds diagnostic metadata.
const receiptFields = [
  "schema", "case_id", "attempt", "model", "image_tag", "revision",
  "case_inputs_sha256", "roster_sha256", "first_tool", "tools_executed", "synthetic", "request_id",
];
type Phase = "idle" | "running" | "stopped" | "failed" | "drift" | "complete" | "renew" | "renewing" | "still-short";

function uatWeb() {
  return process.env.NEXT_PUBLIC_APP_ENV === "uat" &&
    !process.env.NEXT_PUBLIC_HUSHH_NATIVE_RUNTIME_ATTESTATION &&
    resolveDiagnosticEnvironment() === "uat" &&
    typeof window !== "undefined" && window.location.origin === "https://uat.one.hussh.ai" &&
    !Capacitor.isNativePlatform();
}

export default function UatFirstToolReplay({ ownerId }: { ownerId: string }) {
  const { isVaultUnlocked } = useVault();
  const generation = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  const epoch = useSyncExternalStore(subscribeVaultSessionEpoch, snapshotVaultSessionEpoch, () => 0);
  const owner = snapshotValidatedAuthSessionOwner();
  if (!uatWeb() || !isVaultUnlocked || !owner || owner.userId !== ownerId ||
      owner.generation !== generation || replayCaseIds.length !== 76 || new Set(replayCaseIds).size !== 76) {
    return null;
  }
  return <ReplaySession key={generation + ":" + epoch} owner={owner} epoch={epoch} />;
}

function ReplaySession({ owner, epoch }: { owner: AuthSessionOwnerSnapshot; epoch: number }) {
  useFirstToolReplayVault();
  const { tokenExpiresAt, retryOwnerTokenRenewal } = useVault();
  const expiry = useRef(tokenExpiresAt);
  useLayoutEffect(() => { expiry.current = tokenExpiresAt; }, [tokenExpiresAt]);
  const [tag, setTag] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const [count, setCount] = useState(0);
  const [retryAt, setRetryAt] = useState<Date | null>(null);
  const active = useRef<AbortController | null>(null);
  const lines = useRef<string[]>([]);
  const current = () => uatWeb() && isValidatedAuthSessionOwnerCurrent(owner) && isVaultSessionEpochCurrent(epoch);
  const valid = imagePattern.test(tag);
  const running = phase === "running";
  const needsRenewal = phase === "renew" || phase === "still-short";

  function discard() {
    active.current?.abort();
    active.current = null;
    lines.current = [];
  }
  useLayoutEffect(() => discard, []);

  async function renew() {
    if (!needsRenewal || active.current || !current()) return;
    setPhase("renewing");
    try {
      await retryOwnerTokenRenewal();
    } catch {
      // The vault owns renewal failures. Never retry a model request here.
    }
    if (!current()) return;
    const expiresAt = expiry.current;
    const windowStart = expiresAt === null ? NaN : expiresAt - renewalWindowMs;
    // Round up so the displayed time never suggests retrying before eligibility.
    const retry = new Date(Math.ceil(windowStart / 1000) * 1000);
    setRetryAt(windowStart > Date.now() && Number.isFinite(retry.getTime()) ? retry : null);
    setPhase(hasReplayWindow(expiresAt, total) ? "idle" : "still-short");
  }

  async function run() {
    if (!valid || active.current || !current() || phase === "renewing") return;
    const controller = new AbortController();
    active.current = controller;
    lines.current = [];
    setCount(0);
    setPhase("running");
    const seen = new Set<string>();
    let revision: string | undefined;
    try {
      for (const caseId of replayCaseIds) {
        // Different cases can expose different tools. Only compare repetitions.
        let roster: string | undefined;
        for (const attempt of [1, 2] as const) {
          if (controller.signal.aborted || !current()) return;
          if (!hasReplayWindow(expiry.current, total - seen.size)) {
            discard();
            setPhase("renew");
            return;
          }
          const row = await replayFirstTool(caseId, attempt, tag, controller.signal);
          if (controller.signal.aborted || !current()) return;
          // The client validates the strict receipt schema and the requested image.
          if (row.case_id !== caseId || row.attempt !== attempt || row.image_tag !== tag ||
              seen.has(row.request_id)) throw new Error("Invalid replay coverage");
          revision ??= row.revision;
          roster ??= row.roster_sha256;
          if (row.revision !== revision || row.roster_sha256 !== roster) {
            discard();
            setPhase("drift");
            return;
          }
          seen.add(row.request_id);
          lines.current.push(JSON.stringify(row, receiptFields));
          setCount(lines.current.length);
        }
      }
      if (seen.size !== total) throw new Error("Incomplete replay");
      setPhase("complete");
    } catch {
      if (!controller.signal.aborted && current()) {
        discard();
        setPhase("failed");
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  function download() {
    if (!current() || phase !== "complete" || active.current || lines.current.length !== total) return;
    const blob = new Blob([lines.current.join("\n") + "\n"], { type: "application/x-ndjson" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "first-tool-" + tag + ".jsonl";
    try {
      link.click();
    } finally {
      URL.revokeObjectURL(link.href);
    }
  }

  return (
    <SettingsGroup title="UAT first-tool replay" density="compact"
      description="Run 76 synthetic cases twice each. The model selects a tool without executing it.">
      <div className="min-w-0 space-y-3 p-4">
        <label className="block space-y-2 text-sm font-medium">
          <span>Qualified UAT image tag</span>
          <Input value={tag} disabled={running || phase === "renewing"} autoComplete="off" autoCapitalize="none"
            autoCorrect="off" spellCheck={false} placeholder="uat-<commit>-<run>-<attempt>"
            aria-invalid={!!tag && !valid}
            onChange={event => {
              if (active.current) return;
              lines.current = [];
              setTag(event.target.value);
              setPhase("idle");
              setCount(0);
            }} />
        </label>
        {running && (
          <progress aria-label="Replay progress" className="block h-1.5 w-full accent-primary"
            value={count} max={total} />
        )}
        <p role="status" className="text-sm tabular-nums text-muted-foreground">
          {phase === "idle" && (tag && !valid ? "Use the full UAT tag with a 40-character commit." : "Keep this view open until the download is ready.")}
          {running && `${count} of ${total} complete`}
          {phase === "renew" && (
            <>{count > 0 && "Partial results discarded. "}There isn’t enough session time for a full replay. Renew your session, then select Run again.</>
          )}
          {phase === "renewing" && "Renewing your session…"}
          {phase === "still-short" && (
            <>
              The session still expires too soon. {retryAt ? (
                <>
                  Renewal may keep the same session until its final hour. Select Renew session at or after{" "}
                  <time dateTime={retryAt.toISOString()}>
                    {retryAt.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })}
                  </time>{" "}local time, then select Run again.
                </>
              ) : "Try renewing later, then select Run again."}
            </>
          )}
          {phase === "stopped" && `Stopped after ${count} of ${total}. Partial results discarded.`}
          {phase === "drift" && "The Pod revision or available tools changed. Replay stopped and partial results discarded."}
          {phase === "failed" && `Replay failed after ${count} of ${total}. Partial results discarded.`}
          {phase === "complete" && "152 of 152 complete. Download before leaving this view."}
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          {phase === "complete" && (
            <Button type="button" variant="muted" onClick={download}>Download JSONL</Button>
          )}
          {running && (
            <Button type="button" variant="muted" onClick={() => {
              discard();
              setPhase("stopped");
            }}>Stop</Button>
          )}
          {(needsRenewal || phase === "renewing") && (
            <Button type="button" variant="muted" disabled={phase === "renewing"} onClick={() => void renew()}>Renew session</Button>
          )}
          <Button type="button" variant="morphy" disabled={running || phase === "renewing" || !valid} onClick={() => void run()}>Run</Button>
        </div>
      </div>
    </SettingsGroup>
  );
}
