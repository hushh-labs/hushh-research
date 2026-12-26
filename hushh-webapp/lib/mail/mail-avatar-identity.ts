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
  const addressInName = raw.match(/[^\s<>"()',;\[\]]+@[^\s<>"()',;\[\]]+/u)?.[0] ?? "";
  const address = email?.trim() || addressInName;
  const duplicateAddress = normalizeAddress(addressInName) === normalizeAddress(address) ? addressInName : address;
  const withoutAddress = raw.replace(/<[^>]*>/gu, "");
  const displayName = withoutAddress.replace(duplicateAddress, "")
    .replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
  const localPart = address.split("@")[0] ?? "";
  const labelName = words(displayName).length ? displayName : words(localPart).join(" ");
  const [firstWord = ""] = words(labelName);
  const initial = firstWord.toUpperCase().match(/^[\p{L}\p{N}]\p{M}*/u)?.[0] ?? "?";
  const key = normalizeAddress(address) || labelName.toLowerCase();
  let hash = 0;
  for (const character of key) hash = (Math.imul(hash, 31) + (character.codePointAt(0) ?? 0)) >>> 0;
  return {
    label: [labelName, address].filter(Boolean).join(" · ") || "Unknown",
    initials: initial,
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
