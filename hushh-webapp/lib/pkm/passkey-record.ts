/** A reference to a credential that stays on the authenticator. */
export type PasskeyRecord = { rpDomain: string; username: string; authenticator: string };

export function parsePasskeyRecord(value: string): PasskeyRecord | null {
  if (value.length > 2048) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Object.keys(parsed).length !== 3) return null;
  const { rpDomain, username, authenticator } = parsed as Partial<PasskeyRecord>;
  if (typeof rpDomain !== "string" || typeof username !== "string" || typeof authenticator !== "string") return null;
  const domain = rpDomain.trim().toLowerCase();
  if (domain.length > 253 || !domain.includes(".") || /^\d+$/.test(domain.split(".").at(-1)!) ||
      !domain.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  if (!username.trim() || username.length > 256 || !authenticator.trim() || authenticator.length > 128 ||
      /[\r\n]|-----BEGIN .*PRIVATE KEY-----/.test(username + authenticator)) return null;
  return { rpDomain: domain, username: username.trim(), authenticator: authenticator.trim() };
}
