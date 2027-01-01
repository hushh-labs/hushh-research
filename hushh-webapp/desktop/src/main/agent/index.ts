// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, Notification, powerMonitor, utilityProcess } from "electron";
import type { UtilityProcess } from "electron";
import { mkdirSync } from "node:fs";
import path from "node:path";

import type { LocalNotice } from "../../../../lib/desktop/agent";
import type { DesktopCalls } from "../../../../lib/desktop/calls";
import type { Desktop } from "../desktop";
import type { ModelHost } from "../models/model-host";
import { serializeEngineError, type EngineBridgeFromMain, type EngineBridgeToMain } from "../models/model-protocol";
import type { LocalModels } from "../models/local-models";
import { modelFolders } from "../models";
import { voiceFolder } from "../voice";
import { addBackup } from "./backup";
import type { AgentCall, FromAgent } from "./process";

const CALLS: Exclude<AgentCall, "listening:stop" | "vault:back-up" | "vault:restore">[] = [
  "vault:status",
  "vault:create",
  "vault:unlock",
  "vault:recover",
  "vault:last-backup",
  "vault:needs-recovery-key",
  "vault:renew-recovery-key",
  "vault:confirm-recovery-key",
  "agent:list-chats",
  "agent:open-chat",
  "agent:rename-chat",
  "agent:delete-chat",
  "agent:search-chats",
  "agent:send",
  "agent:read-picture",
  "agent:regenerate",
  "agent:delete-exchange",
  "agent:rate-reply",
  "agent:stop",
  "agent:card-action",
  "agent:list-drafts",
  "agent:save-draft",
  "agent:list-files",
  "agent:save-file",
  "agent:list-plans",
  "agent:set-task-completed",
  "agent:remove-plan",
  "agent:get-feed",
  "agent:hide-feed-card",
  "library:list",
  "library:add",
  "library:create-folder",
  "library:read",
  "library:read-words",
  "library:rename",
  "library:move",
  "library:trash",
  "library:restore",
  "library:remove",
  "library:search",
  "agent:get-web-search",
  "agent:set-web-search",
  "agent:prepare-listening",
  "agent:transcribe",
];
const LOCK_LIMIT = 3_000;
/** Without details: the system keeps notifications outside the vault. */
const NOTICES: Partial<Record<LocalNotice, string>> = {
  task_due: "A task is due.",
  schedule_done: "Something you scheduled is ready.",
  schedule_failed: "Something you scheduled didn't work.",
};

/** Starts the agent's process when it is needed, and ends it to lock the vault. */
export function addAgent(desktop: Desktop, modelHost: ModelHost, voice: LocalModels) {
  const folder = path.join(app.getPath("userData"), "vault");
  let running: UtilityProcess | null = null;
  let server: number | null = null;
  let locking: Promise<void> | null = null;
  let lastId = 0;
  const vault = { unlocked: false };
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  const agentStreams = new Map<number, AbortController>();
  const agentEngine = modelHost.engineFor("agent");

  function postToAgent(agent: UtilityProcess, message: EngineBridgeFromMain) {
    if (running === agent) agent.postMessage(message);
  }

  function handleEngineBridge(agent: UtilityProcess, message: EngineBridgeToMain) {
    if ("engineRpc" in message) {
      const { id, method, args } = message.engineRpc;
      const run = async () => {
        if (method === "model:list") return agentEngine.listModels();
        if (method === "model:load") return agentEngine.loadModel(String(args[0] ?? ""));
        if (method === "model:unload") return agentEngine.unloadModel(String(args[0] ?? ""));
        if (method === "model:capacity") return agentEngine.getCapacity();
        return agentEngine.healthCheck();
      };
      void run().then(
        (value) => postToAgent(agent, { engineReply: { id, value } }),
        (error) => postToAgent(agent, { engineReply: { id, error: serializeEngineError(error) } }),
      );
      return;
    }
    const { streamId, op } = message.engineStream;
    if (op === "cancel") {
      const controller = agentStreams.get(streamId);
      if (controller) {
        agentStreams.delete(streamId);
        controller.abort(new Error("CANCELLED"));
      }
      return;
    }
    const { request } = message.engineStream;
    const controller = new AbortController();
    agentStreams.set(streamId, controller);
    void (async () => {
      try {
        for await (const chunk of agentEngine.streamChat({
          ...request,
          signal: controller.signal,
        })) {
          if (controller.signal.aborted || running !== agent) break;
          postToAgent(agent, { engineChunk: { streamId, chunk } });
        }
        if (!controller.signal.aborted && running === agent) {
          postToAgent(agent, { engineDone: { streamId } });
        }
      } catch (error) {
        if (!controller.signal.aborted && running === agent) {
          postToAgent(agent, { engineError: { streamId, error: serializeEngineError(error) } });
        }
      } finally {
        if (agentStreams.get(streamId) === controller) agentStreams.delete(streamId);
      }
    })();
  }

  function abortAgentStreams() {
    for (const controller of agentStreams.values()) {
      controller.abort(new Error("AGENT_STOPPED"));
    }
    agentStreams.clear();
    modelHost.cancelOwner("agent");
  }

  function start() {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const agent = utilityProcess.fork(
      path.join(app.getAppPath(), "out/agent.mjs"),
      [path.join(folder, "one.db"), modelFolders().engineDir, voiceFolder()],
      { serviceName: "One agent" },
    );
    agent.on("message", (message: FromAgent) => {
      if ("engineRpc" in message || "engineStream" in message) {
        return handleEngineBridge(agent, message);
      }
      if ("event" in message) {
        if (message.event === "vault:state") vault.unlocked = message.message === "unlocked";
        if (message.event === "agent:notice") notify(message.message);
        return desktop.tell(message.event, message.message);
      }
      const call = waiting.get(message.id);
      waiting.delete(message.id);
      if ("error" in message) call?.reject(new Error(message.error));
      else call?.resolve(message.value);
    });
    agent.on("exit", () => {
      running = null;
      server = null;
      vault.unlocked = false;
      abortAgentStreams();
      for (const call of waiting.values()) call.reject(new Error("AGENT_STOPPED"));
      waiting.clear();
      desktop.tell("vault:state", "locked");
    });
    return agent;
  }

  function notify(notice: LocalNotice) {
    const body = NOTICES[notice];
    if (!body) return;
    const shown = new Notification({ title: "One", body });
    shown.on("click", () => {
      desktop.window?.show();
      desktop.window?.focus();
    });
    shown.show();
  }

  async function ask(name: AgentCall, args: unknown[]) {
    await locking;
    running ??= start();
    return send(running, name, args);
  }

  function send(agent: UtilityProcess, name: AgentCall, args: unknown[]) {
    const id = (lastId += 1);
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      agent.postMessage({ id, name, args });
    });
  }

  /** The model server goes first: left to end by itself, it crashes on a Mac. */
  function end(agent: UtilityProcess) {
    try {
      if (server) process.kill(server, "SIGKILL");
    } catch {
      // It has already ended.
    }
    server = null;
    agent.kill();
  }

  function lock() {
    const agent = running;
    if (!agent) return locking ?? modelHost.releaseForVaultLock();
    locking ??= (async () => {
      abortAgentStreams();
      const ended = new Promise((resolve) => agent.once("exit", resolve));
      const late = new Promise((resolve) => setTimeout(resolve, LOCK_LIMIT));
      await Promise.race([send(agent, "vault:lock", []).catch(() => {}), late]);
      end(agent);
      await ended;
      await modelHost.releaseForVaultLock();
      locking = null;
    })();
    return locking;
  }

  for (const name of CALLS)
    desktop.answer(name, ((...args: unknown[]) => ask(name, args)) as never);
  desktop.answer("vault:lock", lock as DesktopCalls["vault:lock"]);

  addBackup(desktop, folder, ask);

  voice.releaseEngine = async () => {
    if (running) await send(running, "listening:stop", []);
  };

  powerMonitor.on("suspend", lock);
  powerMonitor.on("lock-screen", lock);
  // A page that loads again starts locked, as on the web.
  app.on("web-contents-created", (_event, contents) =>
    contents.on("did-navigate", () => {
      if (contents === desktop.window?.webContents) void lock();
    }),
  );
  desktop.onQuit(() => {
    abortAgentStreams();
    if (running) end(running);
  });
  return vault;
}
