// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

/**
 * The agent's own process. It alone holds the vault key and readable text, and it ends when the vault
 * is locked, so the system clears that memory. Started by index.ts in this folder.
 */
import { net } from "electron";

import type { LocalAttachment } from "../../../../lib/desktop/agent";
import type { DesktopCalls, DesktopEvents } from "../../../../lib/desktop/calls";
import type { LocalEngineStatus } from "../../../../lib/desktop/models";
import { OwnServer, serverSelection, type ServerSelection } from "../models/own-server";
import type { LocalVaultProof } from "../../../../lib/desktop/vault";
import { createLocalEngine } from "../models/engine";
import { LocalVault } from "../vault/vault";
import { Listener } from "../voice/listener";
import { LocalAgent } from "./agent";
import { LocalLibrary } from "./library";
import { Planner } from "./planner";

type PageCall = Extract<keyof DesktopCalls, `vault:${string}` | `agent:${string}` | `library:${string}`>;
/** The main process chooses the backup file, and puts it in front of the page's own arguments. */
export type AgentCall = Exclude<PageCall, "vault:choose-backup"> | "engine:stop" | "engine:server" | "listening:stop";
export type FromAgent =
  | { id: number; value: unknown }
  | { id: number; error: string }
  | { engine: LocalEngineStatus }
  | { server: number | null }
  | { [Name in keyof DesktopEvents]: { event: Name; message: DesktopEvents[Name] } }[keyof DesktopEvents];

const [vaultFile, dataDir, engineDir, voiceDir] = process.argv.slice(2);
const post = (message: FromAgent) => process.parentPort.postMessage(message);

const engine = createLocalEngine({
  dataDir,
  engineDir,
  onStatus: (status) => post({ engine: status }),
  onServer: (server) => post({ server }),
});
const vault = new LocalVault(vaultFile);
const agent = new LocalAgent(vault, engine, (message) => post({ event: "agent:message", message }), net.fetch as typeof fetch);
const listener = new Listener(voiceDir, engineDir);

const library = new LocalLibrary(vault, (work) => agent.inOrder(work));

const planner = new Planner(vault, agent, (message) => post({ event: "agent:notice", message }));

const text = (value: unknown) => {
  if (typeof value !== "string") throw new Error("ARGUMENT_INVALID");
  return value;
};

const folder = (value: unknown) => (value === null ? null : text(value));

function newFile(value: unknown) {
  const { name, mimeType, bytes, words, folderId } = value as Record<string, unknown>;
  if (!(bytes instanceof Uint8Array)) throw new Error("ARGUMENT_INVALID");
  return { name: text(name), mimeType: text(mimeType), bytes, words: text(words), folderId: folder(folderId) };
}

function proof(value: unknown): LocalVaultProof {
  const { password, recoveryKey, newPassword } = value as Record<string, unknown>;
  if (password !== undefined) return { password: text(password) };
  return { recoveryKey: text(recoveryKey), newPassword: text(newPassword) };
}

function attachments(value: unknown): LocalAttachment[] {
  if (!Array.isArray(value)) throw new Error("ARGUMENT_INVALID");
  return value.map(({ name, text: words, cut, picture, pictureId }) => ({
    name: text(name),
    text: text(words),
    ...(cut === true && { cut }),
    ...(picture !== undefined && { picture: text(picture) }),
    ...(pictureId !== undefined && { pictureId: text(pictureId) }),
  }));
}

/** Tells the page when a call opened the vault, and gets the model ready. */
async function opening<Result>(work: Promise<Result>) {
  const result = await work;
  if (vault.state === "unlocked") {
    post({ event: "vault:state", message: "unlocked" });
    void agent.warmUp().then(() => planner.start());
  }
  return result;
}

const answers: Record<AgentCall, (...args: unknown[]) => unknown> = {
  "vault:status": () => vault.state,
  "vault:create": (password) => opening(vault.create(text(password))),
  "vault:unlock": (password) => opening(vault.unlock(text(password))),
  "vault:recover": (key, password) => opening(vault.recover(text(key), text(password))),
  "vault:back-up": (file) => agent.inOrder(() => vault.backUp(text(file))),
  "vault:last-backup": () => vault.lastBackup(),
  "vault:restore": (file, given) => opening(vault.restore(text(file), proof(given))),
  "vault:needs-recovery-key": () => vault.needsRecoveryKey,
  "vault:renew-recovery-key": (password) => vault.renewRecoveryKey(text(password)),
  "vault:confirm-recovery-key": () => vault.confirmRecoveryKey(),
  "vault:lock": async () => {
    planner.stop();
    await agent.stop();
    vault.close();
    await Promise.all([engine.stop(), listener.stop()]);
  },
  "engine:stop": () => engine.stop(),
  "engine:server": (value) => {
    if (vault.state !== "unlocked") throw new Error("VAULT_LOCKED");
    const server = value as ServerSelection | null;
    agent.changeEngine(server ? new OwnServer(serverSelection(server.port, server.id)) : engine);
  },
  "listening:stop": () => listener.stop(),
  "agent:list-chats": () => agent.listChats(),
  "agent:open-chat": (chatId) => agent.openChat(text(chatId)),
  "agent:rename-chat": (chatId, title) => agent.renameChat(text(chatId), text(title)),
  "agent:delete-chat": (chatId) => agent.deleteChat(text(chatId)),
  "agent:search-chats": (query) => agent.searchChats(text(query)),
  "agent:send": (message, chatId, files = []) =>
    agent.send(text(message), chatId === undefined ? undefined : text(chatId), attachments(files)),
  "agent:read-picture": (pictureId) => agent.readPicture(text(pictureId)),
  "agent:regenerate": (replyId) => agent.regenerate(text(replyId)),
  "agent:delete-exchange": (messageId) => agent.deleteExchange(text(messageId)),
  "agent:rate-reply": (replyId, rating) =>
    agent.rateReply(text(replyId), rating === "up" || rating === "down" ? rating : null),
  "agent:stop": () => agent.stop(),
  "agent:card-action": (messageId, intent) => agent.cardAction(text(messageId), text(intent)),
  "agent:list-drafts": () => agent.listDrafts(),
  "agent:save-draft": (chatId, draft) =>
    agent.saveDraft(chatId === null ? null : text(chatId), text(draft)),
  "agent:list-files": () => agent.listFiles(),
  "agent:save-file": (name, content, version) =>
    agent.saveFile(text(name) as never, text(content), Number(version)),
  "agent:list-plans": () => agent.listPlans(),
  "agent:set-task-completed": (id, completed) =>
    agent.setTaskCompleted(text(id), completed === true),
  "agent:remove-plan": (id) => agent.removePlan(text(id)),
  "agent:get-feed": () => agent.getFeed(),
  "agent:hide-feed-card": (id) => agent.hideFeedCard(text(id)),
  "library:list": () => library.list(),
  "library:add": (file) => library.add(newFile(file)),
  "library:create-folder": (name, folderId) => library.createFolder(text(name), folder(folderId)),
  "library:read": (id) => library.read(text(id)),
  "library:read-words": (id) => library.readWords(text(id)),
  "library:rename": (id, name) => library.rename(text(id), text(name)),
  "library:move": (id, folderId) => library.move(text(id), folder(folderId)),
  "library:trash": (id) => library.trash(text(id)),
  "library:restore": (id) => library.restore(text(id)),
  "library:remove": (id) => library.remove(text(id)),
  "library:search": (query) => library.search(text(query)),
  "agent:get-web-search": () => agent.getWebSearch(),
  "agent:set-web-search": (service, key) => agent.setWebSearch(service, key),
  "agent:prepare-listening": () => {
    if (!vault.opened) throw new Error("VAULT_LOCKED");
    return listener.prepare();
  },
  "agent:transcribe": (sound) => {
    if (!vault.opened) throw new Error("VAULT_LOCKED");
    if (!(sound instanceof Uint8Array)) throw new Error("ARGUMENT_INVALID");
    return listener.transcribe(sound);
  },
};

process.parentPort.on("message", async ({ data }) => {
  const { id, name, args } = data as { id: number; name: AgentCall; args: unknown[] };
  try {
    post({ id, value: await answers[name](...args) });
  } catch (error) {
    post({ id, error: error instanceof Error ? error.message : "UNKNOWN" });
  }
});
