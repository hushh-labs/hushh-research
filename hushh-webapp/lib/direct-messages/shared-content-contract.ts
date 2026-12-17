// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Hussh
/**
 * Opaque reference envelopes for native People Messaging cards (#10600).
 *
 * Conversation messages store ONLY an opaque authorization pointer (never
 * plaintext copies of documents, answers, scopes, or coordinates). Every card
 * resolves live authorization state directly from its owning backend ledger so
 * revocations and cancellations take effect everywhere immediately.
 */

import { v5 as uuidv5 } from "uuid";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isOpaqueReferenceUuid(value: string): boolean {
  return UUID_PATTERN.test(value.trim());
}

function parseTaggedUuid(content: string, tag: string): string | null {
  if (typeof content !== "string") return null;
  const trimmed = content.trim();
  const prefix = `[${tag}:`;
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith("]")) return null;
  const id = trimmed.slice(prefix.length, -1).trim();
  return isOpaqueReferenceUuid(id) ? id : null;
}

function formatTaggedUuid(tag: string, id: string): string {
  const clean = id.trim();
  if (!isOpaqueReferenceUuid(clean)) {
    throw new Error(`Invalid ${tag} reference id.`);
  }
  return `[${tag}:${clean}]`;
}

/** Opaque pointer to a live `pkm_answer_requests` / live file grant record. */
export function answerRequestReference(content: string): string | null {
  return parseTaggedUuid(content, "answer-request");
}

export function formatAnswerRequestReference(requestId: string): string {
  return formatTaggedUuid("answer-request", requestId);
}

/** Opaque pointer to a live `information_requests` consent bundle. */
export function infoRequestReference(content: string): string | null {
  return parseTaggedUuid(content, "info-request");
}

export function formatInfoRequestReference(bundleId: string): string {
  return formatTaggedUuid("info-request", bundleId);
}

/** Opaque pointer to a live `one_location` sharing grant. */
export function locationShareReference(content: string): string | null {
  return parseTaggedUuid(content, "location-share");
}

export function formatLocationShareReference(grantId: string): string {
  return formatTaggedUuid("location-share", grantId);
}

export function locationRequestReference(content: string): string | null {
  return parseTaggedUuid(content, "location-request");
}

/** Returns true when content is one of the People native opaque references. */
export function isPeopleShareReference(content: string): boolean {
  return Boolean(
    answerRequestReference(content) ||
      infoRequestReference(content) ||
      locationRequestReference(content) ||
      locationShareReference(content),
  );
}

/** One card per authorized reference and sender/peer pair, across devices. */
export function peopleShareMessageId(ownerId: string, peerPersonRef: string, content: string): string {
  if (!ownerId || !peerPersonRef || !isPeopleShareReference(content)) {
    throw new Error("Open a connected conversation to send this request.");
  }
  return uuidv5(
    JSON.stringify(["hussh:people:share-card:v1", ownerId, peerPersonRef, content.trim().toLowerCase()]),
    uuidv5.URL,
  );
}

/** Human-readable inbox preview label for People native opaque references. */
export function peopleSharePreview(content: string): string | null {
  if (answerRequestReference(content)) return "Scoped request";
  if (infoRequestReference(content)) return "Information request";
  if (locationShareReference(content)) return "Shared location";
  if (locationRequestReference(content)) return "Location request";
  return null;
}
