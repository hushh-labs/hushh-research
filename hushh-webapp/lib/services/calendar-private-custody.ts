import { snapshotValidatedAuthSessionPrincipal } from '@/lib/auth/session-owner';
import { ownerRequiresByocIsolation } from '@/lib/one/byoc-isolation';

/** Owners the hub reported as private-custody this session; their Google lives with their agent. */
const privateCustodyOwners = new Set<string>();

export function rememberPrivateCustody(userId: string): void {
  privateCustodyOwners.add(userId);
}

export function hasPrivateCustody(userId: string): boolean {
  return privateCustodyOwners.has(userId);
}

/** One answer for status, disconnect and confirmation: private hosting or private Google custody. */
export async function calendarOwnerIsPrivate(userId: string): Promise<boolean> {
  return privateCustodyOwners.has(userId) || await ownerRequiresByocIsolation();
}

/** The signed-in owner's Google lives with their private agent: read it there, never from the hub. */
export async function sessionCalendarIsPrivate(): Promise<boolean> {
  const owner = snapshotValidatedAuthSessionPrincipal()?.ownerId;
  return (owner !== undefined && privateCustodyOwners.has(owner)) || await ownerRequiresByocIsolation();
}
