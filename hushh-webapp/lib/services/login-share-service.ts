import { OneLocationService } from "@/lib/one-location/service";
import { bootstrapCurrentUserLocationRecipientKey } from "@/lib/one-location/key-bootstrap";
import type { OneLocationRecipient } from "@/lib/one-location/types";
import { SecretsVaultService } from "@/lib/pkm/secrets-vault-service";
import type { WebsiteLoginSummary } from "@/lib/pkm/website-credential";
import {
  LoginShareError,
  loginShareNotice,
  newLoginShareId,
  openLoginShare,
  sealLoginShare,
  websiteName,
  type SharedLoginFields,
} from "@/lib/secrets/login-share";
import { DirectMessagesService } from "./direct-messages-service";
import { InformationExchangeService, type SecretShareRecord } from "./information-exchange-service";

/**
 * Person-to-person login sharing. The login is read and sealed on this device
 * for one connection's device key; the Hub stores ciphertext it cannot open,
 * keeps the timer and the single view, and wipes it on revoke. A chat message
 * to the person carries only the share id, the login's name and the deadline.
 */

export type LoginShareContext = {
  userId: string;
  vaultKey: string;
  vaultOwnerToken: string;
  getIdToken: () => Promise<string>;
  isCurrent: () => boolean;
};

export type LoginShareRecipient = Pick<
  OneLocationRecipient,
  "userId" | "displayName" | "photoUrl" | "publicPersonRef" | "keyId" | "publicKeyJwk"
>;

export type SentLoginShare = {
  share: SecretShareRecord;
  recipientName: string;
  /** False when the share exists but the chat message could not be confirmed. */
  notified: boolean;
};

function requireCurrent(context: LoginShareContext) {
  if (!context.isCurrent()) throw new LoginShareError("LOGIN_SHARE_RETIRED", "Your vault changed. Try again.");
}

function vaultContext(context: LoginShareContext) {
  return {
    userId: context.userId,
    vaultKey: context.vaultKey,
    vaultOwnerToken: context.vaultOwnerToken,
    beforeEffect: async () => requireCurrent(context),
  };
}

function ready(recipient: OneLocationRecipient, ownerId: string): boolean {
  return Boolean(recipient.publicPersonRef && recipient.keyId && recipient.publicKeyJwk && recipient.userId !== ownerId);
}

/** Connections who can receive a sealed login, best name match first. */
export async function findLoginShareRecipients(context: LoginShareContext, query = ""): Promise<{
  ready: LoginShareRecipient[];
  waiting: LoginShareRecipient[];
}> {
  const result = await OneLocationService.listRecipientsPage({ vaultOwnerToken: context.vaultOwnerToken, query, limit: 50 });
  requireCurrent(context);
  const people = result.items.filter((item) => item.userId !== context.userId);
  return {
    ready: people.filter((item) => ready(item, context.userId)),
    // Connected, but their device key isn't set up yet: they must unlock their vault once.
    waiting: people.filter((item) => !ready(item, context.userId)),
  };
}

async function confirmRecipient(context: LoginShareContext, selected: LoginShareRecipient): Promise<OneLocationRecipient> {
  for (let page = 1; ; page += 1) {
    const result = await OneLocationService.listRecipientsPage({ vaultOwnerToken: context.vaultOwnerToken, page, limit: 50 });
    requireCurrent(context);
    const match = result.items.find((item) => item.userId === selected.userId && item.publicPersonRef === selected.publicPersonRef);
    if (match) {
      if (!match.keyId || !match.publicKeyJwk || match.keyId !== selected.keyId) {
        throw new LoginShareError("LOGIN_SHARE_KEY_CHANGED", "Their secure key changed. Choose them again.");
      }
      return match;
    }
    if (!result.hasMore || result.page !== page || !result.items.length) break;
  }
  throw new LoginShareError("LOGIN_SHARE_NOT_CONNECTED", "You can only send a login to someone you're connected with.");
}

export async function sendLoginShare(context: LoginShareContext, input: {
  login: WebsiteLoginSummary;
  recipient: LoginShareRecipient;
  minutes: number;
}): Promise<SentLoginShare> {
  requireCurrent(context);
  const { recipient: selected } = input;
  if (!selected.publicPersonRef || !selected.keyId || !selected.publicKeyJwk) {
    throw new LoginShareError("LOGIN_SHARE_NOT_READY", `${selected.displayName || "This person"} needs to unlock their vault once before they can receive a login.`);
  }
  const idToken = await context.getIdToken();
  requireCurrent(context);
  const peer = await DirectMessagesService.getConversationWithPerson({ idToken, personRef: selected.publicPersonRef });
  requireCurrent(context);
  if (!peer.canSend || peer.peerPersonRef !== selected.publicPersonRef) {
    throw new LoginShareError("LOGIN_SHARE_NOT_CONNECTED", "You can only send a login to someone you're connected with.");
  }
  // Re-resolve the key after the person is confirmed; never seal to a stale picker key.
  const recipient = await confirmRecipient(context, selected);
  // Make sure this device's own key is set up, so the recipient's reply path and audits match.
  await bootstrapCurrentUserLocationRecipientKey({ ...context, strictRecovery: true });
  requireCurrent(context);

  const login = await SecretsVaultService.readWebsiteLogin(vaultContext(context), input.login.id);
  requireCurrent(context);
  const label = input.login.label || websiteName(login.boundOrigins[0] ?? "") || "Login";
  const fields: SharedLoginFields = {
    label,
    username: login.username,
    password: login.password,
    ...(login.boundOrigins[0] ? { website: login.boundOrigins[0] } : {}),
    ...(login.notes ? { notes: login.notes } : {}),
  };
  const upload = await sealLoginShare({
    shareId: newLoginShareId(),
    secretId: input.login.id,
    ownerUserId: context.userId,
    recipient: { userId: recipient.userId, keyId: recipient.keyId!, publicKeyJwk: recipient.publicKeyJwk! },
    fields,
    labelHint: label,
    minutes: input.minutes,
  });
  fields.password = "";
  requireCurrent(context);
  const share = await InformationExchangeService.createSecretShare(upload, context.vaultOwnerToken);
  const recipientName = peer.peerDisplayName || selected.displayName || "them";
  let notified = false;
  try {
    const sent = await DirectMessagesService.sendMessage({
      idToken,
      recipientPersonRef: selected.publicPersonRef,
      content: loginShareNotice({ shareId: share.share_id, label, expiresAt: share.expires_at ?? "" }),
    });
    notified = Boolean(sent?.message?.senderIsViewer);
  } catch {
    notified = false;
  }
  return { share, recipientName, notified };
}

export async function revokeLoginShare(context: LoginShareContext, shareId: string): Promise<SecretShareRecord> {
  requireCurrent(context);
  return InformationExchangeService.revokeSecretShare(shareId, context.vaultOwnerToken);
}

export async function listSentLoginShares(context: LoginShareContext): Promise<SecretShareRecord[]> {
  const { shares } = await InformationExchangeService.listSecretShares(context.vaultOwnerToken);
  requireCurrent(context);
  return shares.filter((share) => share.share_mode === "named_connection");
}

export async function listReceivedLoginShares(context: LoginShareContext): Promise<SecretShareRecord[]> {
  const { shares } = await InformationExchangeService.listReceivedSecretShares(context.vaultOwnerToken);
  requireCurrent(context);
  return shares;
}

/** Uses the single view and opens the login on this device. */
export async function openReceivedLoginShare(context: LoginShareContext, shareId: string): Promise<SharedLoginFields> {
  requireCurrent(context);
  const record = await InformationExchangeService.accessSecretShare(shareId, "revealed", context.vaultOwnerToken);
  requireCurrent(context);
  const fields = await openLoginShare({
    userId: context.userId,
    record,
    recovery: async () => {
      const backup = (await OneLocationService.getState(context.vaultOwnerToken)).myRecipientKey;
      return backup ? { vaultKey: context.vaultKey, remoteBackup: backup } : null;
    },
  });
  requireCurrent(context);
  return fields;
}

/** Plain words for a failed send or open. */
export function loginShareErrorMessage(error: unknown): string {
  if (error instanceof LoginShareError) return error.message;
  const code = (error as { code?: string; message?: string })?.code ?? (error as { message?: string })?.message ?? "";
  if (code.includes("secret_share_expired")) return "This login expired.";
  if (code.includes("view_limit")) return "This login was already opened. Ask them to send it again.";
  if (code.includes("revoked") || code.includes("wiped")) return "The sender took this login back.";
  if (code.includes("connection_required")) return "You can only send a login to someone you're connected with.";
  if (code.includes("recipient_refused")) return "This login was sent to someone else.";
  return "That didn't go through. Try again.";
}
