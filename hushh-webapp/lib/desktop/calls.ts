// SPDX-FileCopyrightText: 2026 Hushh
// SPDX-License-Identifier: Apache-2.0

import type { DesktopAccountBridge } from "./account";
import type { LocalLibraryBridge } from "./library";
import type { LocalModelsBridge, LocalModelsStatus } from "./models";
import type { LocalAgentBridge, LocalChatMessage, LocalNotice } from "./agent";
import type { DesktopBankBridge } from "./bank";
import type { DesktopLocationBridge } from "./location";
import type { DesktopNotifications, DesktopPageQuestions } from "./notifications";
import type { DesktopRelayBridge, RelayStatus } from "./relay";
import type { DesktopKeyringStatus, DesktopLocalPrincipalState } from "./runtime";
import type { LocalVoiceBridge, LocalVoiceStatus } from "./voice";
import type { LocalVaultBridge, LocalVaultState } from "./vault";

/**
 * Every call One's pages can make to the desktop app, by its channel name. The app answers it with
 * `desktop.answer`, and the preload exposes it. Give each call one narrow purpose.
 */
export interface DesktopCalls {
  "account:report": DesktopAccountBridge["report"];
  "account:sign-in": DesktopAccountBridge["signIn"];
  "account:cancel": DesktopAccountBridge["cancel"];
  "account:google-code": DesktopAccountBridge["googleCode"];
  "account:expect-return": DesktopAccountBridge["expectReturn"];
  "keyring:status"(): DesktopKeyringStatus;
  "models:status": LocalModelsBridge["getStatus"];
  "models:download": LocalModelsBridge["download"];
  "models:download-vision": LocalModelsBridge["downloadVision"];
  "models:cancel-download": LocalModelsBridge["cancelDownload"];
  "models:remove": LocalModelsBridge["remove"];
  "models:select": LocalModelsBridge["select"];
  "vault:status": LocalVaultBridge["status"];
  "vault:create": LocalVaultBridge["create"];
  "vault:unlock": LocalVaultBridge["unlock"];
  "vault:recover": LocalVaultBridge["recover"];
  "vault:needs-recovery-key": LocalVaultBridge["needsRecoveryKey"];
  "vault:renew-recovery-key": LocalVaultBridge["renewRecoveryKey"];
  "vault:confirm-recovery-key": LocalVaultBridge["confirmRecoveryKey"];
  "vault:lock": LocalVaultBridge["lock"];
  "vault:back-up": LocalVaultBridge["backUp"];
  "vault:last-backup": LocalVaultBridge["lastBackup"];
  "vault:choose-backup": LocalVaultBridge["chooseBackup"];
  "vault:restore": LocalVaultBridge["restore"];
  "agent:list-chats": LocalAgentBridge["listChats"];
  "agent:open-chat": LocalAgentBridge["openChat"];
  "agent:rename-chat": LocalAgentBridge["renameChat"];
  "agent:delete-chat": LocalAgentBridge["deleteChat"];
  "agent:search-chats": LocalAgentBridge["searchChats"];
  "agent:send": LocalAgentBridge["send"];
  "agent:read-picture": LocalAgentBridge["readPicture"];
  "agent:regenerate": LocalAgentBridge["regenerate"];
  "agent:delete-exchange": LocalAgentBridge["deleteExchange"];
  "agent:rate-reply": LocalAgentBridge["rateReply"];
  "agent:stop": LocalAgentBridge["stop"];
  "agent:card-action": LocalAgentBridge["cardAction"];
  "agent:list-drafts": LocalAgentBridge["listDrafts"];
  "agent:save-draft": LocalAgentBridge["saveDraft"];
  "agent:list-files": LocalAgentBridge["listFiles"];
  "agent:save-file": LocalAgentBridge["saveFile"];
  "agent:list-plans": LocalAgentBridge["listPlans"];
  "agent:set-task-completed": LocalAgentBridge["setTaskCompleted"];
  "agent:remove-plan": LocalAgentBridge["removePlan"];
  "agent:get-feed": LocalAgentBridge["getFeed"];
  "agent:hide-feed-card": LocalAgentBridge["hideFeedCard"];
  "library:list": LocalLibraryBridge["list"];
  "library:add": LocalLibraryBridge["add"];
  "library:create-folder": LocalLibraryBridge["createFolder"];
  "library:read": LocalLibraryBridge["read"];
  "library:read-words": LocalLibraryBridge["readWords"];
  "library:rename": LocalLibraryBridge["rename"];
  "library:move": LocalLibraryBridge["move"];
  "library:trash": LocalLibraryBridge["trash"];
  "library:restore": LocalLibraryBridge["restore"];
  "library:remove": LocalLibraryBridge["remove"];
  "library:search": LocalLibraryBridge["search"];
  "agent:get-web-search": LocalAgentBridge["getWebSearch"];
  "agent:set-web-search": LocalAgentBridge["setWebSearch"];
  "voice:status": LocalVoiceBridge["getStatus"];
  "voice:download": LocalVoiceBridge["download"];
  "voice:cancel-download": LocalVoiceBridge["cancelDownload"];
  "voice:remove": LocalVoiceBridge["remove"];
  "agent:prepare-listening": LocalVoiceBridge["prepare"];
  "agent:transcribe": LocalVoiceBridge["transcribe"];
  "profile:state"(): DesktopLocalPrincipalState;
  "profile:start"(): DesktopLocalPrincipalState;
  "bank:connect": DesktopBankBridge["connect"];
  "location:access": DesktopLocationBridge["access"];
  "location:change": DesktopLocationBridge["change"];
  "notifications:prepare": DesktopNotifications["prepare"];
  "notifications:start": DesktopNotifications["start"];
  "notifications:clear": DesktopNotifications["clear"];
  "notifications:read": DesktopNotifications["clearRead"];
  /** Whether the page listens to pushes or calls right now. */
  "notifications:listen"(channel: keyof DesktopPageQuestions, on: boolean): void;
  "notifications:shown"(id: number, shown: boolean): void;
  "relay:status": DesktopRelayBridge["getStatus"];
  "relay:set-enabled": DesktopRelayBridge["setEnabled"];
  "relay:set-open-at-login": DesktopRelayBridge["setOpenAtLogin"];
  "relay:mark-open-at-login-offered": DesktopRelayBridge["markOpenAtLoginOffered"];
  "relay:set-auth-token": NonNullable<DesktopRelayBridge["setAuthToken"]>;
  "relay:enroll": NonNullable<DesktopRelayBridge["enroll"]>;
  "relay:reconnect": NonNullable<DesktopRelayBridge["reconnect"]>;
  "relay:pair": DesktopRelayBridge["pair"];
  "relay:unpair": DesktopRelayBridge["unpair"];
}

/** Everything the desktop app tells One's pages without being asked, such as download progress. */
export interface DesktopEvents {
  "account:return": string;
  "account:lock": true;
  "models:status": LocalModelsStatus;
  "voice:status": LocalVoiceStatus;
  "vault:state": LocalVaultState;
  "agent:message": LocalChatMessage;
  "agent:notice": LocalNotice;
  "notifications:push": DesktopPageQuestions["push"];
  "notifications:call": DesktopPageQuestions["call"];
  "relay:status": RelayStatus;
  "relay:pair-requested": true;
}
