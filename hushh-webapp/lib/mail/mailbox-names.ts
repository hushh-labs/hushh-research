/** A name the owner gave a mailbox. Kept by address, so it is still there after the mailbox is connected again. */
export type SavedMailboxName = { address: string; name: string };

export const MAX_MAILBOX_NAME = 24;
/** Names of mailboxes no longer connected stay, up to this many. */
const MAX_SAVED = 20;
const PERSONAL = new Set(["gmail.com", "googlemail.com"]);

const key = (address: string) => address.trim().toLowerCase();
const cut = (address: string) => { const at = address.lastIndexOf("@"); return { person: address.slice(0, at), domain: address.slice(at + 1) }; };

/** One line, trimmed and short. Empty when there is nothing to call it. */
export const cleanMailboxName = (name: string) =>
  Array.from(name.replace(/[\p{Cc}\s]+/gu, " ").trim()).slice(0, MAX_MAILBOX_NAME).join("").trim();

/** What a mailbox is called until the owner renames it. */
export const startingMailboxName = (address: string) => (PERSONAL.has(cut(key(address)).domain) ? "Personal" : "Work");

/** What was saved, without anything that is not a name. */
export function readMailboxNames(value: unknown): SavedMailboxName[] {
  return (Array.isArray(value) ? value : []).flatMap((row: Partial<SavedMailboxName> | null) => {
    if (typeof row?.address !== "string" || typeof row.name !== "string") return [];
    const name = cleanMailboxName(row.name);
    return name && row.address.includes("@") ? [{ address: key(row.address), name }] : [];
  }).slice(0, MAX_SAVED);
}

/** The saved names with one changed. An empty name, or the one it started with, is not kept. */
export function withMailboxName(saved: readonly SavedMailboxName[], address: string, name: string): SavedMailboxName[] {
  const clean = cleanMailboxName(name);
  const others = saved.filter((row) => row.address !== key(address));
  return clean && clean !== startingMailboxName(address) ? [{ address: key(address), name: clean }, ...others].slice(0, MAX_SAVED) : others;
}

export type MailboxNames = {
  /** What the owner calls the mailbox with this address. An address that is not one of their mailboxes stays as it is. */
  nameOf: (address: string) => string;
  /** The name with its address, for where the owner acts on a mailbox. With one mailbox the address is enough. */
  fullOf: (address: string) => string;
};

/** Every connected mailbox under its own name: two that would be called the same are told apart by where they are, or whose. */
export function mailboxNames(addresses: readonly (string | null)[], saved: readonly SavedMailboxName[]): MailboxNames {
  const boxes = [...new Set(addresses.flatMap((address) => (address ? [key(address)] : [])))]
    .map((address) => ({ address, ...cut(address), own: saved.find((row) => row.address === address)?.name }))
    .map((box) => ({ ...box, base: box.own ?? startingMailboxName(box.address) }));
  const names = new Map<string, string>();
  const taken = new Set<string>();
  // The owner's own names are given out first, so a new mailbox never takes one of them.
  for (const box of [...boxes.filter(({ own }) => own), ...boxes.filter(({ own }) => !own)]) {
    const alike = boxes.filter((other) => other !== box && key(other.base) === key(box.base));
    const mark = alike.some(({ domain }) => domain === box.domain) ? box.person : box.domain;
    const name = [box.base, `${box.base} · ${mark}`, `${box.base} · ${box.address}`].find((one) => !taken.has(key(one))) ?? box.address;
    names.set(box.address, name);
    taken.add(key(name));
  }
  const nameOf = (address: string) => names.get(key(address)) ?? address;
  return { nameOf, fullOf: (address) => (boxes.length > 1 && names.has(key(address)) ? `${nameOf(address)} (${address})` : address) };
}
