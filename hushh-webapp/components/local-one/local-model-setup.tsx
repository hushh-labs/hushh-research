"use client";

import { useState } from "react";

import { FullscreenFlowShell } from "@/components/app-ui/fullscreen-flow-shell";
import { ModelScreen } from "@/components/one-ui/screens/desktop/LocalStart";
import { modelsUnavailable, type LocalModel, type LocalModelError, type LocalModelsStatus } from "@/lib/desktop/models";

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
  onSignIn,
}: {
  status: LocalModelsStatus | "missing";
  /** Goes back to One. Only there once a model is ready. */
  onDone?: () => void;
  /** The way on for a person without an account when no model can run here. */
  onSignIn?: () => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  return (
    <FullscreenFlowShell width="expanded" style={{ maxWidth: "none" }} data-testid="local-model-setup">
      <div className="fixed inset-0 z-10 overflow-y-auto overflow-x-hidden bg-[#faf6f0]">
        <ModelScreen onBack={onDone} {...screen()} />
      </div>
    </FullscreenFlowShell>
  );

  function screen() {
    const unavailable = modelsUnavailable();
    if (unavailable) {
      return {
        title: "Models aren’t available",
        text: unavailable,
        models: [],
        main: onSignIn && { label: "Sign in to your One account", onClick: onSignIn },
      };
    }
    const bridge = window.__HUSHH_DESKTOP__?.models;
    if (status === "missing" || !bridge) {
      return {
        title: "Models aren’t available",
        text: "One couldn’t open its models. Quit One, open it again, and try once more.",
        models: [],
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
        text: "Your chats stay the same when you change the model.",
        main: {
          label: using ? "Keep using this model" : "Use this model",
          onClick: () => void bridge.select(chosen.id).then(onDone),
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
