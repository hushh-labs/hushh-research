// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import { app, Notification, powerMonitor, utilityProcess } from "electron";
import type { UtilityProcess } from "electron";
import { mkdirSync } from "node:fs";
import path from "node:path";

import type { LocalNotice } from "../../../../lib/desktop/agent";
import type { DesktopCalls } from "../../../../lib/desktop/calls";
import type { Desktop } from "../desktop";
import { modelFolders } from "../models";
import type { LocalModels } from "../models/local-models";
import { voiceFolder } from "../voice";
import { addBackup } from "./backup";
import type { AgentCall, FromAgent } from "./process";

const CALLS: Exclude<AgentCall, "engine:stop" | "engine:server" | "listening:stop" | "vault:back-up" | "vault:restore">[] = [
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
export function addAgent(desktop: Desktop, models: LocalModels, voice: LocalModels) {
  const folder = path.join(app.getPath("userData"), "vault");
  let running: UtilityProcess | null = null;
  let server: number | null = null;
  let locking: Promise<void> | null = null;
  let lastId = 0;
  const vault = { unlocked: false };
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

  function start() {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const { dataDir, engineDir } = modelFolders();
    const agent = utilityProcess.fork(
      path.join(app.getAppPath(), "out/agent.mjs"),
      [path.join(folder, "one.db"), dataDir, engineDir, voiceFolder()],
      { serviceName: "One agent" },
    );
    agent.on("message", (message: FromAgent) => {
      if ("engine" in message) return models.setEngine(message.engine);
      if ("server" in message) return (server = message.server);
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
      for (const call of waiting.values()) call.reject(new Error("AGENT_STOPPED"));
      waiting.clear();
      models.forgetServer();
      models.setEngine({ state: "off", processor: null });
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
    if (!agent) return locking ?? Promise.resolve();
    locking ??= (async () => {
      const ended = new Promise((resolve) => agent.once("exit", resolve));
      const late = new Promise((resolve) => setTimeout(resolve, LOCK_LIMIT));
      await Promise.race([send(agent, "vault:lock", []).catch(() => {}), late]);
      end(agent);
      await ended;
      locking = null;
    })();
    return locking;
  }

  for (const name of CALLS)
    desktop.answer(name, ((...args: unknown[]) => ask(name, args)) as never);
  desktop.answer("vault:lock", lock as DesktopCalls["vault:lock"]);

  models.setServer = async (server) => {
    if (locking || !running || !vault.unlocked) throw new Error("VAULT_LOCKED");
    const agent = running;
    await send(agent, "engine:server", [server]);
    if (locking || agent !== running) throw new Error("VAULT_LOCKED");
  };
  addBackup(desktop, folder, ask);

  models.releaseEngine = async () => {
    if (running) await send(running, "engine:stop", []);
  };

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
  desktop.onQuit(() => running && end(running));
  return vault;
}
