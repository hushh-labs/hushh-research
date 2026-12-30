import { asRecord, unwrapToolResult } from "./tool-result-envelope";

/**
 * The two secure Vault login cards One offers in typed Chat. Their payloads
 * carry a website name, a person's name as typed and a timer: never a
 * username or password, which are typed into the card on this device.
 */
export const VAULT_LOGIN_SAVE_EXPERIENCE_TYPE = "one.vault_login_save.v1" as const;
export const VAULT_LOGIN_SHARE_EXPERIENCE_TYPE = "one.vault_login_share.v1" as const;

const SHARE_MINUTES = [5, 10, 30, 60, 1440] as const;

export type VaultLoginSaveExperience = {
  type: typeof VAULT_LOGIN_SAVE_EXPERIENCE_TYPE;
  offerId: string;
  website: string;
  historical?: true;
};

export type VaultLoginShareExperience = {
  type: typeof VAULT_LOGIN_SHARE_EXPERIENCE_TYPE;
  offerId: string;
  person: string;
  website: string;
  minutes: number;
  historical?: true;
};

export type VaultLoginExperience = VaultLoginSaveExperience | VaultLoginShareExperience;

function offerId(value: unknown): string | null {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value) ? value : null;
}

function website(value: unknown): string {
  return typeof value === "string" && value.length <= 253 && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value) ? value : "";
}

function person(value: unknown): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/\s+/g, " ").trim();
  return cleaned && cleaned.length <= 60 && !/[\d@]/.test(cleaned) ? cleaned : "";
}

function minutes(value: unknown): number {
  return typeof value === "number" && (SHARE_MINUTES as readonly number[]).includes(value) ? value : 10;
}

export function parseVaultLoginSave(content: unknown): VaultLoginSaveExperience | null {
  const record = asRecord(content);
  const id = offerId(record?.offerId);
  if (record?.type !== VAULT_LOGIN_SAVE_EXPERIENCE_TYPE || !id) return null;
  return {
    type: VAULT_LOGIN_SAVE_EXPERIENCE_TYPE,
    offerId: id,
    website: website(record.website),
    ...(record.historical === true && { historical: true }),
  };
}

export function parseVaultLoginShare(content: unknown): VaultLoginShareExperience | null {
  const record = asRecord(content);
  const id = offerId(record?.offerId);
  if (record?.type !== VAULT_LOGIN_SHARE_EXPERIENCE_TYPE || !id) return null;
  return {
    type: VAULT_LOGIN_SHARE_EXPERIENCE_TYPE,
    offerId: id,
    person: person(record.person),
    website: website(record.website),
    minutes: minutes(record.minutes),
    ...(record.historical === true && { historical: true }),
  };
}

export function parseVaultLoginToolResult(toolName: string | null | undefined, content: unknown): VaultLoginExperience | null {
  if (toolName !== "show_save_login_card" && toolName !== "show_share_login_card") return null;
  const result = unwrapToolResult(content);
  if (result?.status !== "card_offered") return null;
  return toolName === "show_save_login_card"
    ? parseVaultLoginSave(result.structured)
    : parseVaultLoginShare(result.structured);
}
