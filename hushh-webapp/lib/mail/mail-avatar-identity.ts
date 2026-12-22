import { avatarSeed } from "@/lib/avatar/cartoon-avatar";
import type { MailOrigin } from "./mail-brief-client";

export type MailboxPortrait = {
  account: string;
  address: string;
  name: string | null;
  photoUrl: string | null;
};

const normalizeAddress = (address?: string | null) => address?.trim().toLowerCase() ?? "";

function words(value: string) {
  return value.normalize("NFC").match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];
}

export function mailAvatarIdentity(name?: string | null, email?: string | null) {
  const raw = name?.trim() ?? "";
  const address = email?.trim() || raw.match(/[^\s<>"()',;\[\]]+@[^\s<>"()',;\[\]]+/u)?.[0] || "";
  const withoutAddress = raw.replace(/<[^>]*>/gu, "");
  const displayName = (address ? withoutAddress.replace(address, "") : withoutAddress)
    .replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
  const localPart = address.split("@")[0] ?? "";
  const labelName = words(displayName).length ? displayName : words(localPart).join(" ");
  const parts = words(labelName);
  const first = Array.from(parts[0] ?? "");
  const last = Array.from(parts.at(-1) ?? "");
  const letters = parts.length > 1 ? [first[0], last[0]] : first.slice(0, 2);
  const key = normalizeAddress(address) || labelName.toLowerCase();
  let hash = 0;
  for (const character of key) hash = (Math.imul(hash, 31) + (character.codePointAt(0) ?? 0)) >>> 0;
  return {
    // The same seed Calendar uses for this person, so one face follows them across both.
    seed: avatarSeed(address, labelName),
    label: [labelName, address].filter(Boolean).join(" · ") || "Unknown",
    initials: Array.from(letters.join("").toUpperCase()).slice(0, 2).join("") || "?",
    hue: (hash % 12) * 30,
  };
}

export function mailReceiverIdentity(
  origin: MailOrigin | undefined,
  selectedAddress?: string | null,
  portrait?: MailboxPortrait | null,
) {
  const address = origin ? origin.address : selectedAddress;
  const matches = portrait && normalizeAddress(address) === normalizeAddress(portrait.address) &&
    (!origin || portrait.account === origin.account);
  return {
    ...mailAvatarIdentity(matches ? portrait.name : null, address),
    photoUrl: matches ? portrait.photoUrl : null,
  };
}
