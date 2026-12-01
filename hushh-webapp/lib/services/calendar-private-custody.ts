import { snapshotValidatedAuthSessionPrincipal } from '@/lib/auth/session-owner';
import { ownerRequiresByocIsolation } from '@/lib/one/byoc-isolation';

/** Owners the hub reported as private-custody this session; their Google lives with their agent. */
const privateCustodyOwners = new Set<string>();
/**
 * Where each owner's Google lives, decided at the Calendar status read the page already makes.
 * Schedule reads use this answer and never start a hosting request of their own.
 */
const routing = new Map<string, boolean>();

export function rememberPrivateCustody(userId: string): void {
  privateCustodyOwners.add(userId);
  routing.set(userId, true);
}

export function hasPrivateCustody(userId: string): boolean {
  return privateCustodyOwners.has(userId);
}

/** The routing decided at the last status read: true is the private agent, undefined is not known yet. No request. */
export function knownCalendarRouting(userId: string): boolean | undefined {
  return routing.get(userId);
}

/** One answer for status, disconnect and confirmation: private hosting or private Google custody. */
export async function calendarOwnerIsPrivate(userId: string): Promise<boolean> {
  const decided = privateCustodyOwners.has(userId) || await ownerRequiresByocIsolation();
  routing.set(userId, decided);
  return decided;
}

/**
 * The signed-in owner's Google lives with their private agent: read it there, never from the hub.
 * Answers from the last status read, so a Schedule read adds no request. With no answer yet it
 * decides once; if that cannot be established (an owner change in flight) the read goes to the hub
 * exactly as it did before, and the hub refuses an owner it holds nothing for.
 */
export async function sessionCalendarIsPrivate(): Promise<boolean> {
  const owner = snapshotValidatedAuthSessionPrincipal()?.ownerId;
  const known = owner === undefined ? undefined : routing.get(owner);
  if (known !== undefined) return known;
  try {
    // With no signed-in owner the routing check alone answers, as it always did.
    return owner === undefined ? await ownerRequiresByocIsolation() : await calendarOwnerIsPrivate(owner);
  } catch {
    return false;
  }
}
