// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh

"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { machineStateSentence, ModelScopeDialog, type ModelScope, type PuppyMachineState } from "@/components/agent/puppy-remote-model-picker";
import { getAuthSessionGeneration, subscribeAuthSessionGeneration } from "@/lib/auth/session-owner";
import { usePuppyModelMenu, type PuppyModelMenu } from "@/lib/agent/puppy-model-menu";
import { usePuppyCatalog, type PuppyCatalog } from "@/lib/agent/use-puppy-catalog";

const NO_MODELS: PuppyCatalog["models"] = [];

/**
 * Lists the linked computer's models in the chat's one model menu. While Puppy
 * is on screen it also settles a pick: the confirmation opens here, over the
 * chat, once the menu has closed.
 */
export function PuppyMenuModels({
  menu, onScreen, ready = true, hushhId, deviceId, vaultOwnerToken, chatModel = null, lastKnownModel = null,
  busy = false, hasTurns = false, machine, machineState, onChatModel, onGlobalModel,
}: {
  menu: PuppyModelMenu;
  /** Whether Puppy, not One, is the chat on screen. */
  onScreen: boolean;
  /** Whether this chat can take a new model now. */
  ready?: boolean;
  hushhId: string | null;
  deviceId: string | null;
  vaultOwnerToken: string | null;
  chatModel?: string | null;
  /** The model the machine last reported running, shown until a list arrives. */
  lastKnownModel?: string | null;
  busy?: boolean;
  hasTurns?: boolean;
  machine: string;
  machineState: PuppyMachineState;
  onChatModel?: (model: string, catalogVersion: string) => void;
  onGlobalModel?: (previousDefault: string, catalog: PuppyCatalog) => void;
}) {
  const { open, picked, pickedFor } = usePuppyModelMenu(menu);
  const source = useRef({});
  const generation = useSyncExternalStore(subscribeAuthSessionGeneration, getAuthSessionGeneration, () => null);
  const scope = JSON.stringify([generation, hushhId, deviceId]);
  const [choice, setChoice] = useState<{ model: string; scope: string } | null>(null);
  const live = machineState === "live" && Boolean(hushhId && deviceId && vaultOwnerToken);
  // From One, the computer is asked only once the menu is open.
  const enabled = onScreen ? ready : open;
  const { catalog, loading, error, noLocalModel, connectionMessage, pending, load, applyGlobal } = usePuppyCatalog({
    hushhId, deviceId, vaultOwnerToken, machine, enabled,
    prefetch: onScreen && ready && machineState !== "unavailable",
  });
  useEffect(() => { if (enabled && open) void load(); }, [enabled, open, load]);

  // The heartbeat model can be a cloud one; never show it once the machine says it has no local model.
  const selected = chatModel ?? catalog?.defaultModel ?? (noLocalModel ? null : lastKnownModel);
  const models = catalog?.models ?? NO_MODELS;
  const note = busy ? "You can switch models after this answer."
    : error || connectionMessage || (pending ? `Changing the default model on ${machine}.`
      : machineState !== "live" ? machineStateSentence(machineState, machine)
      : selected && catalog && !models.some(({ id }) => id === selected) ? `This chat uses ${selected}, which is no longer on ${machine}.` : "");
  const offer = useMemo(() => ({
    deviceId, scope, models: models.map(({ id }) => id), selected, locked: busy || (onScreen && !ready), loading, note,
    retry: error && !loading ? () => void load() : null,
  }), [deviceId, scope, models, selected, busy, onScreen, ready, loading, note, error, load]);
  useEffect(() => { menu.offer(source.current, offer); }, [menu, offer]);
  useEffect(() => {
    const from = source.current;
    return () => menu.withdraw(from);
  }, [menu]);

  useEffect(() => {
    if (!picked) return;
    if (!live || pickedFor !== scope) {
      menu.pick(null);
      return;
    }
    if (!onScreen || !ready || open || !catalog) return;
    menu.pick(null);
    if (picked !== selected && catalog.models.some(({ id }) => id === picked)) {
      setChoice({ model: picked, scope });
    }
  }, [onScreen, ready, open, picked, pickedFor, scope, live, catalog, selected, menu]);
  const current = onScreen && ready && live && choice?.scope === scope ? choice.model : null;
  useEffect(() => { if (!current) setChoice(null); }, [current]);

  function confirm(target: ModelScope) {
    const model = current;
    setChoice(null);
    if (!model || !catalog?.models.some(({ id }) => id === model)) return;
    if (target === "chat") onChatModel?.(model, catalog.catalogVersion);
    else if (onGlobalModel) void applyGlobal(model, onGlobalModel);
  }

  return onScreen ? (
    <ModelScopeDialog choice={current} hasTurns={hasTurns} pending={pending} onCancel={() => setChoice(null)} onConfirm={confirm} />
  ) : null;
}
