"use client";

import { useEffect, useState } from "react";

import { Button } from "@hushh/morphy/ui/morphy";
import { Input } from "@/components/ui/input";
import { FullscreenFlowShell } from "@/components/app-ui/fullscreen-flow-shell";
import { ModelScreen } from "@/components/one-ui/screens/desktop/LocalStart";
import type { LocalModel, LocalModelError, LocalModelsStatus } from "@/lib/desktop/models";

const GB = 1e9;
export const modelSize = (bytes: number) =>
  `${new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 }).format(bytes / GB)} GB`;

export const MODEL_ERRORS: Record<LocalModelError, string> = {
  offline: "You’re offline. Connect to the internet to finish the download.",
  no_disk_space: "There isn’t enough free space on this computer.",
  damaged_file: "The download was damaged, so One removed it. Please try again.",
  download_failed: "The download stopped. Please try again.",
};

const runsHere = ({ fit }: LocalModel) => fit === "recommended" || fit === "fits" || fit === "slow";

const memory = (bytes: number) => `${Math.round(bytes / 2 ** 30)} GB of memory`;

/** What the person needs to know to choose, from the model and this computer alone. */
function describe(model: LocalModel, { graphics, memoryBytes, freeDiskBytes }: LocalModelsStatus["computer"]) {
  const lines = [`${model.summary}. ${modelSize(model.bytes)}`];
  if (model.fit === "recommended") {
    const onGraphics = graphics && model.needsMemoryBytes <= graphics.memoryBytes;
    const place = `your ${onGraphics ? graphics.name : memory(memoryBytes)}`;
    lines.push(`Best for this computer. ${model.speed === "fast" ? "Fast, and it fits" : "It fits"} in ${place}.`);
  }
  if (runsHere(model) && model.speed === "slow") lines.push("Answers slowly on this computer.");
  if (runsHere(model) && model.closeApps) lines.push("Close some apps first to free up memory.");
  if (model.fit === "too_large") {
    const needs = memory(model.needsMemoryBytes);
    // Rounded, both can be the same number.
    const close = needs === memory(memoryBytes);
    lines.push(`Too large here. It needs ${close ? "a little more memory than this computer has" : needs}.`);
  }
  if (model.fit === "no_disk_space") lines.push(`Free up ${modelSize(missingSpace(model, freeDiskBytes))} to download it.`);
  if (!model.tested) lines.push("Not fully tested with One yet.");
  return { id: model.id, name: model.displayName, lines, blocked: !runsHere(model) };
}

const missingSpace = ({ bytes, receivedBytes }: LocalModel, free: number) =>
  Math.max(bytes - receivedBytes - free, 0.1 * GB);

function describeComputer({ memoryBytes, graphics }: LocalModelsStatus["computer"]) {
  return graphics ? `${graphics.name}, ${memory(memoryBytes)}` : memory(memoryBytes);
}

function nothingFits({ computer, models }: LocalModelsStatus) {
  const blocked = models.filter(({ fit }) => fit === "no_disk_space");
  if (!blocked.length) {
    return "One’s models need more memory than this computer has.";
  }
  const least = Math.min(...blocked.map((model) => missingSpace(model, computer.freeDiskBytes)));
  return `Free up ${modelSize(least)} on this computer to download a model.`;
}

/** Shows the models that run on this computer, downloads one, and later changes it. */
export function LocalModelSetup({
  status,
  onDone,
  onServer,
}: {
  status: LocalModelsStatus | "missing";
  /** Goes back to One. Only there once a model is ready. */
  onDone?: () => void;
  onServer?: () => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  useEffect(() => void window.__HUSHH_DESKTOP__?.models?.renew(), []);
  return (
    <FullscreenFlowShell width="expanded" style={{ maxWidth: "none" }} data-testid="local-model-setup">
      <div className="fixed inset-0 z-10 overflow-y-auto overflow-x-hidden bg-[#faf6f0]">
        <ModelScreen
          onBack={onDone}
          server={status !== "missing" && onServer && {
            label: status.server ? "Manage my server" : "Use my own server",
            onClick: onServer,
          }}
          {...screen()}
        />
      </div>
    </FullscreenFlowShell>
  );

  function screen() {
    const bridge = window.__HUSHH_DESKTOP__?.models;
    if (status === "missing" || !bridge) {
      return {
        title: "Models aren’t available",
        text: "One couldn’t open its models. Quit One, open it again, and try once more.",
        models: [],
      };
    }
    if (status.stale && !status.models.length) {
      return {
        title: "The model list is out of date",
        text: "Connect to the internet and try again. If that doesn’t help, update One. You can still use your own server on this computer.",
        models: [],
        main: { label: "Try again", onClick: () => void bridge.renew() },
      };
    }
    const models = status.models.filter(runsHere);
    const show = (model: LocalModel) => describe(model, status.computer);
    const tooBig = status.models.filter((model) => !runsHere(model)).map(show);
    if (!models.length) {
      return {
        title: status.models.some(({ fit }) => fit === "no_disk_space")
          ? "Not enough space"
          : "No model fits yet",
        text: nothingFits(status),
        models: [],
        more: tooBig,
      };
    }
    const busy = models.find(({ state }) => state === "downloading" || state === "checking");
    const best = models.find(({ fit }) => fit === "recommended") ?? models[0]!;
    const chosen = busy ?? models.find(({ id }) => id === (picked ?? status.selectedId)) ?? best;
    const upFront = (model: LocalModel) =>
      model === best || model === busy || model.state === "ready" || model.receivedBytes > 0;
    const shared = {
      models: models.filter(upFront).map(show),
      more: [...models.filter((model) => !upFront(model)).map(show), ...tooBig],
      selectedId: chosen.id,
      onSelect: setPicked,
    };
    if (busy) {
      const checking = busy.state === "checking";
      return {
        ...shared,
        title: checking ? "Almost ready" : "Getting your model",
        text: "It downloads once. After that, One works without the internet.",
        progress: {
          part: checking ? 1 : busy.receivedBytes / busy.bytes,
          label: checking
            ? "Checking the download"
            : `${modelSize(busy.receivedBytes)} of ${modelSize(busy.bytes)}`,
        },
        main: checking
          ? undefined
          : { label: "Stop", gold: true, onClick: () => void bridge.cancelDownload() },
      };
    }
    if (chosen.state === "ready") {
      const using = chosen.id === status.selectedId;
      return {
        ...shared,
        title: "Choose a model",
        text: status.stale
          ? "Your saved models still work. To download more, connect to the internet or update One."
          : "Your chats stay the same when you change the model.",
        error: refused ? "Finish or stop the current reply before changing models." : undefined,
        main: {
          label: using ? "Keep using this model" : "Use this model",
          onClick: () => void bridge.select(chosen.id).then(onDone, () => setRefused(true)),
        },
        other: using
          ? undefined
          : { label: "Remove from this computer", onClick: () => void bridge.remove(chosen.id) },
      };
    }
    return {
      ...shared,
      title: "Choose a model",
      text: `One needs a model to think with. Your computer: ${describeComputer(status.computer)}.`,
      error: chosen.error ? MODEL_ERRORS[chosen.error] : undefined,
      main: {
        label: chosen.receivedBytes ? "Continue download" : `Download ${modelSize(chosen.bytes)}`,
        onClick: () => void bridge.download(chosen.id),
      },
    };
  }
}

/** Opened behind the vault gate. Only the native confirmation can start sharing. */
export function LocalServerSetup({
  current,
  onBack,
  onDone,
}: {
  current?: LocalModelsStatus["server"];
  onBack: () => void;
  onDone: () => void;
}) {
  const [port, setPort] = useState(current?.port.toString() ?? "");
  const [id, setId] = useState(current?.id ?? "");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  async function choose(disconnect: boolean) {
    setPending(true);
    setError("");
    try {
      const models = window.__HUSHH_DESKTOP__!.models!;
      const changed = disconnect
        ? await models.useServer(null, null)
        : await models.useServer(Number(port), id.trim());
      if (changed) onDone();
    } catch (error) {
      setError(String(error).includes("AGENT_BUSY")
        ? "Finish or stop the current reply before changing servers."
        : "One couldn’t change servers. Unlock your vault and try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-4 px-6 py-10 text-foreground">
      <h1 className="text-2xl font-semibold">Your model server</h1>
      <p>Start a server on this computer that supports OpenAI chat completions. One connects only to 127.0.0.1 until you lock your vault.</p>
      <form className="grid gap-4" onSubmit={(event) => {
        event.preventDefault();
        void choose(false);
      }}>
        <label>Port
          <Input required type="number" min={1024} max={65535} value={port} onChange={(e) => setPort(e.target.value)} />
        </label>
        <label>Model name
          <Input required maxLength={120} pattern="[A-Za-z0-9][A-Za-z0-9._:\/\-]*" value={id} onChange={(e) => setId(e.target.value)} />
        </label>
        {error && <p role="alert">{error}</p>}
        <Button type="submit" disabled={pending}>Use this server</Button>
        {current && (
          <Button type="button" variant="muted" disabled={pending} onClick={() => void choose(true)}>
            Disconnect
          </Button>
        )}
        <Button type="button" variant="link" onClick={onBack}>Back to models</Button>
      </form>
    </main>
  );
}
