import type { AccountEmailAlias } from "@/lib/services/account-service";
import type { ConnectionSummaryEntry } from "@/lib/services/connections-service";
import { admittedPortraitSource } from "@/lib/profile/provider-avatar";

export type VerifiedAddressPerson = {
  userId: string;
  displayName: string | null;
  photoUrl: string | null;
};

export type VerifiedAddressPeople = ReadonlyMap<string, VerifiedAddressPerson>;

export function exactEmail(value: string | null | undefined): string | null {
  const email = value?.trim().toLowerCase();
  return email && /^[^\s@<>]+@[^\s@<>]+$/.test(email) ? email : null;
}

export function admittedPhoto(value: string | null | undefined): string | null {
  const photo = value?.trim();
  return photo && admittedPortraitSource(photo) ? photo : null;
}

/** Known people from active Connections and the owner's proven addresses. */
export function verifiedAddressPeople({
  connections, ownerId, ownerEmail, ownerEmailVerified, ownerPhotoUrl, ownerAliases = [],
}: {
  connections: readonly ConnectionSummaryEntry[];
  ownerId: string;
  ownerEmail: string | null | undefined;
  ownerEmailVerified: boolean;
  ownerPhotoUrl: string | null | undefined;
  ownerAliases?: readonly AccountEmailAlias[];
}): VerifiedAddressPeople {
  const people = new Map<string, VerifiedAddressPerson>();
  const ambiguous = new Set<string>();
  const add = (email: string | null | undefined, person: VerifiedAddressPerson) => {
    const key = exactEmail(email);
    if (!key || ambiguous.has(key)) return;
    const prior = people.get(key);
    if (prior && prior.userId !== person.userId) {
      people.delete(key);
      ambiguous.add(key);
    } else if (!prior) {
      people.set(key, person);
    }
  };
  for (const connection of connections) {
    if (connection.emailVerified !== true || !connection.userId) continue;
    add(connection.email, {
      userId: connection.userId,
      displayName: connection.displayName?.trim() || null,
      photoUrl: admittedPhoto(connection.photoUrl),
    });
  }
  if (ownerId) {
    const owner = { userId: ownerId, displayName: null, photoUrl: admittedPhoto(ownerPhotoUrl) };
    if (ownerEmailVerified) add(ownerEmail, owner);
    for (const alias of ownerAliases) {
      if (alias.user_id === ownerId && alias.verification_status === "verified" && !alias.revoked_at) {
        add(alias.email_normalized, owner);
      }
    }
  }
  return people;
}

export function verifiedAddressPerson(people: VerifiedAddressPeople, email: string | null | undefined): VerifiedAddressPerson | null {
  return people.get(exactEmail(email) || "") ?? null;
}
