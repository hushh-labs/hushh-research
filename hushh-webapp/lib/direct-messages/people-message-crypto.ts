/**
 * Preparatory content codec, deliberately not connected to message transport.
 * AEAD binds context to recipient-held keys; it does not prove original sender
 * identity. Signed enrollment, verified peer-key acceptance and sender proofs
 * must wrap this codec before it can replace the current messaging service.
 */
import { openRecipientPayloadWithKey, sealRecipientPayload, type RecipientPayloadEnvelope } from "@/lib/one-location/encryption";
import { validateChatAttachmentBytes, MAX_CHAT_IMAGE_BYTES } from "@/lib/circle-chat/crypto";
import { inspectVoiceMessage } from "./voice-message";
import { DIRECT_MESSAGE_MAX_LENGTH } from "./limits";

export const PEOPLE_MESSAGE_ALGORITHM = "people-aes256gcm-recipient-v1" as const;
const MAX_CONTENT_BYTES = 18416; // The existing 24,576-character column, less the GCM tag.
const MAX_METADATA_BYTES = 2048;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const digestPattern = /^[0-9a-f]{64}$/u;

export type PeopleMessageContext = {
  conversationId: string;
  clientMessageId: string;
  senderPersonRef: string;
  revision: number;
  replyToMessageId?: string | null;
};
export type PeopleMemberKey = { personRef: string; keyId: string; publicKeyJwk: JsonWebKey };
export type PeopleAttachmentMetadata = {
  name: string; mimeType: string; size: number; kind: "photo" | "video" | "document" | "audio";
  durationMs?: number; ciphertextSha256: string;
};
export type PeopleMessageContent = { text: string; attachment: PeopleAttachmentMetadata | null };
export type PeopleCiphertext = { ciphertext: string; iv: string };
export type SealedPeopleMessage = PeopleMessageContext & PeopleCiphertext & {
  algorithm: typeof PEOPLE_MESSAGE_ALGORITHM;
  rosterVersion: string;
  recipients: { personRef: string; envelope: RecipientPayloadEnvelope }[];
  attachment: (PeopleCiphertext & { ciphertextSha256: string }) | null;
};
export type OpenablePeopleMessage = PeopleMessageContext & PeopleCiphertext & {
  algorithm: typeof PEOPLE_MESSAGE_ALGORITHM;
  recipientPersonRef: string;
  envelope: RecipientPayloadEnvelope;
  deletedForEveryoneAt?: string | null;
};
type Reader = { personRef: string; resolvePrivateKey: (keyId: string) => Promise<CryptoKey>; assertCurrent?: () => void };
const current = (reader: { assertCurrent?: () => void }) => reader.assertCurrent?.();

function encode(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 8192) binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}
function decode(value: string, maximum: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string" || !value || value.length > Math.ceil(maximum * 4 / 3)
      || !/^[A-Za-z0-9_-]+$/u.test(value) || value.length % 4 === 1) throw new Error("Invalid encrypted message.");
  const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=")), char => char.charCodeAt(0));
  if (bytes.length > maximum || encode(bytes) !== value) throw new Error("Invalid encrypted message.");
  return bytes;
}
function validContext(context: PeopleMessageContext): void {
  if (![context.conversationId, context.clientMessageId, context.senderPersonRef].every(value => uuid.test(value))
      || !Number.isSafeInteger(context.revision) || context.revision < 0
      || context.replyToMessageId != null && !uuid.test(context.replyToMessageId)) throw new Error("Invalid message identity.");
}
function contextFor(context: PeopleMessageContext, purpose: string): Uint8Array<ArrayBuffer> {
  validContext(context);
  // File and wrapped-DEK contexts survive text edits. Every body revision has
  // its own authenticated context and fresh IV; identities/replies stay fixed.
  return new TextEncoder().encode(JSON.stringify(["hussh-people-message-v1", context.conversationId,
    context.clientMessageId, context.senderPersonRef, context.replyToMessageId ?? null, purpose,
    ...(purpose === "content" ? [context.revision] : [])]));
}
function keyContext(context: PeopleMessageContext, personRef: string, keyId: string): string {
  return new TextDecoder().decode(contextFor(context, `key:${personRef}:${keyId}`));
}
function publicKey(key: JsonWebKey): void {
  if (!key || key.kty !== "EC" || key.crv !== "P-256" || key.d !== undefined
      || typeof key.x !== "string" || typeof key.y !== "string"
      || decode(key.x, 32).length !== 32 || decode(key.y, 32).length !== 32) throw new Error("The message recipient key is invalid.");
}
function validateAttachment(value: unknown): PeopleAttachmentMetadata | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid encrypted attachment metadata.");
  const file = value as PeopleAttachmentMetadata;
  if (typeof file.name !== "string" || !file.name || file.name.length > 160
      || typeof file.mimeType !== "string" || !file.mimeType || file.mimeType.length > 160
      || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX_CHAT_IMAGE_BYTES
      || !["photo", "video", "document", "audio"].includes(file.kind)
      || !digestPattern.test(file.ciphertextSha256)) throw new Error("Invalid encrypted attachment metadata.");
  if (file.kind === "audio" ? file.mimeType !== "audio/wav" || !Number.isSafeInteger(file.durationMs)
      || file.durationMs! < 1 || file.durationMs! > 60_000 : file.durationMs !== undefined) throw new Error("Invalid encrypted attachment metadata.");
  return file;
}
function validateText(text: string, hasAttachment: boolean): void {
  if (typeof text !== "string" || text.length > DIRECT_MESSAGE_MAX_LENGTH * 2
      || [...text].length > DIRECT_MESSAGE_MAX_LENGTH || !text && !hasAttachment) throw new Error("Write a message or choose a file.");
}
function pack(content: PeopleMessageContent): Uint8Array<ArrayBuffer> {
  const attachment = validateAttachment(content.attachment);
  validateText(content.text, attachment !== null);
  const metadata = new TextEncoder().encode(JSON.stringify({ version: 1, attachment }));
  const text = new TextEncoder().encode(content.text);
  if (new TextDecoder("utf-8", { fatal: true }).decode(text) !== content.text) throw new Error("The message contains invalid Unicode.");
  if (metadata.length > MAX_METADATA_BYTES || 4 + metadata.length + text.length > MAX_CONTENT_BYTES) throw new Error("The message is too large.");
  const bytes = new Uint8Array(4 + metadata.length + text.length);
  new DataView(bytes.buffer).setUint32(0, metadata.length);
  bytes.set(metadata, 4); bytes.set(text, 4 + metadata.length);
  return bytes;
}
function unpack(bytes: ArrayBuffer): PeopleMessageContent {
  if (bytes.byteLength < 4 || bytes.byteLength > MAX_CONTENT_BYTES) throw new Error("Invalid encrypted message content.");
  const length = new DataView(bytes).getUint32(0);
  if (length < 1 || length > MAX_METADATA_BYTES || length + 4 > bytes.byteLength) throw new Error("Invalid encrypted message content.");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const metadata: unknown = JSON.parse(decoder.decode(bytes.slice(4, length + 4)));
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)
      || (metadata as { version?: unknown }).version !== 1) throw new Error("Invalid encrypted message content.");
  const attachment = validateAttachment((metadata as { attachment?: unknown }).attachment);
  const text = decoder.decode(bytes.slice(4 + length));
  validateText(text, attachment !== null);
  return { text, attachment };
}
async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
}
async function seal(key: CryptoKey, bytes: Uint8Array<ArrayBuffer>, context: PeopleMessageContext, purpose: string): Promise<PeopleCiphertext> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: contextFor(context, purpose) }, key, bytes);
  return { ciphertext: encode(new Uint8Array(ciphertext)), iv: encode(iv) };
}
async function decrypt(key: CryptoKey, cipher: PeopleCiphertext, context: PeopleMessageContext, purpose: string, maximum: number): Promise<ArrayBuffer> {
  const iv = decode(cipher.iv, 12);
  const ciphertext = decode(cipher.ciphertext, maximum + 16);
  if (iv.length !== 12 || ciphertext.length < 16) throw new Error("Invalid encrypted message.");
  return crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: contextFor(context, purpose) }, key, ciphertext);
}
async function messageKey(reader: Reader, message: OpenablePeopleMessage): Promise<CryptoKey> {
  current(reader);
  validContext(message);
  if (message.algorithm !== PEOPLE_MESSAGE_ALGORITHM || message.deletedForEveryoneAt
      || message.recipientPersonRef !== reader.personRef || !uuid.test(reader.personRef)) throw new Error("This message is unavailable.");
  const envelope = message.envelope;
  if (envelope.algorithm !== "ECDH-P256-AES256-GCM" || !envelope.recipientKeyId || envelope.recipientKeyId.length > 160
      || decode(envelope.iv, 12).length !== 12 || decode(envelope.ciphertext, 48).length !== 48) throw new Error("Invalid message key envelope.");
  publicKey(envelope.senderEphemeralPublicKeyJwk);
  const privateKey = await reader.resolvePrivateKey(envelope.recipientKeyId);
  current(reader);
  const bytes = new Uint8Array(await openRecipientPayloadWithKey({ privateKey, envelope,
    context: keyContext(message, reader.personRef, envelope.recipientKeyId) }));
  try {
    current(reader);
    if (bytes.length !== 32) throw new Error("Invalid message key envelope.");
    const key = await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
    current(reader);
    return key;
  } finally { bytes.fill(0); }
}

/** Pure client encryption. Preserve this exact result for client-ID retries. */
export async function sealPeopleMessage(input: PeopleMessageContext & {
  rosterVersion: string; members: PeopleMemberKey[]; text: string; file?: File; assertCurrent?: () => void;
}): Promise<SealedPeopleMessage> {
  current(input); validContext(input);
  if (input.revision !== 0 || !digestPattern.test(input.rosterVersion) || input.members.length !== 2
      || new Set(input.members.map(member => member.personRef)).size !== 2
      || !input.members.some(member => member.personRef === input.senderPersonRef)) throw new Error("The conversation recipients changed.");
  for (const member of input.members) {
    if (!uuid.test(member.personRef) || !member.keyId || member.keyId.length > 160) throw new Error("The conversation recipient key is unavailable.");
    publicKey(member.publicKeyJwk);
  }
  validateText(input.text, Boolean(input.file));
  const rawKey = crypto.getRandomValues(new Uint8Array(32));
  try {
    const key = await crypto.subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
    current(input);
    let attachment: SealedPeopleMessage["attachment"] = null;
    let metadata: PeopleAttachmentMetadata | null = null;
    if (input.file) {
      if (!input.file.size || input.file.size > MAX_CHAT_IMAGE_BYTES) throw new Error("Choose a file up to 5 MB.");
      const bytes = new Uint8Array(await input.file.arrayBuffer());
      current(input);
      const voice = input.file.type === "audio/wav" ? inspectVoiceMessage(bytes) : null;
      const kind = voice ? "audio" : validateChatAttachmentBytes(bytes, input.file.type);
      const encrypted = await seal(key, bytes, input, "attachment");
      current(input);
      const digest = await sha256(decode(encrypted.ciphertext, MAX_CHAT_IMAGE_BYTES + 16));
      current(input);
      attachment = { ...encrypted, ciphertextSha256: digest };
      metadata = { name: input.file.name, mimeType: input.file.type, size: bytes.length, kind,
        ciphertextSha256: digest, ...(voice ? { durationMs: voice.durationMs } : {}) };
    }
    const content = await seal(key, pack({ text: input.text, attachment: metadata }), input, "content");
    current(input);
    const recipients: SealedPeopleMessage["recipients"] = [];
    for (const member of input.members) {
      const envelope = await sealRecipientPayload({ bytes: rawKey,
        context: keyContext(input, member.personRef, member.keyId), recipientPublicKeyJwk: member.publicKeyJwk, recipientKeyId: member.keyId });
      current(input);
      recipients.push({ personRef: member.personRef, envelope });
    }
    return { algorithm: PEOPLE_MESSAGE_ALGORITHM, conversationId: input.conversationId,
      clientMessageId: input.clientMessageId, senderPersonRef: input.senderPersonRef, revision: 0,
      replyToMessageId: input.replyToMessageId ?? null, rosterVersion: input.rosterVersion, ...content, attachment, recipients };
  } finally { rawKey.fill(0); }
}

export async function openPeopleMessage(reader: Reader, message: OpenablePeopleMessage): Promise<PeopleMessageContent> {
  const key = await messageKey(reader, message);
  const content = unpack(await decrypt(key, message, message, "content", MAX_CONTENT_BYTES));
  current(reader);
  return content;
}
export async function sealPeopleEdit(reader: Reader, message: OpenablePeopleMessage, text: string): Promise<PeopleCiphertext & { expectedRevision: number }> {
  if (reader.personRef !== message.senderPersonRef) throw new Error("Only the sender can edit this message.");
  const key = await messageKey(reader, message);
  const content = unpack(await decrypt(key, message, message, "content", MAX_CONTENT_BYTES));
  current(reader);
  if (message.revision >= Number.MAX_SAFE_INTEGER) throw new Error("The message revision is invalid.");
  const sealed = await seal(key, pack({ ...content, text }), { ...message, revision: message.revision + 1 }, "content");
  current(reader);
  return { ...sealed, expectedRevision: message.revision };
}
export async function openPeopleAttachment(reader: Reader, message: OpenablePeopleMessage, cipher: PeopleCiphertext): Promise<Blob> {
  const key = await messageKey(reader, message);
  const content = unpack(await decrypt(key, message, message, "content", MAX_CONTENT_BYTES));
  current(reader);
  const metadata = content.attachment;
  if (!metadata || await sha256(decode(cipher.ciphertext, MAX_CHAT_IMAGE_BYTES + 16)) !== metadata.ciphertextSha256) throw new Error("The attachment could not be verified.");
  current(reader);
  const bytes = new Uint8Array(await decrypt(key, cipher, message, "attachment", MAX_CHAT_IMAGE_BYTES));
  current(reader);
  if (bytes.length !== metadata.size) throw new Error("The attachment size changed.");
  if (metadata.kind === "audio") {
    if (inspectVoiceMessage(bytes).durationMs !== metadata.durationMs) throw new Error("The voice message changed.");
  } else if (validateChatAttachmentBytes(bytes, metadata.mimeType) !== metadata.kind) throw new Error("The attachment type changed.");
  return new Blob([bytes], { type: metadata.mimeType });
}
