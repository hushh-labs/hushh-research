/** Public One entry links only. Authentication and payment returns use their original origin. */
export const ONE_PRODUCTION_ORIGIN = "https://one.hussh.si";

const productionAliases = new Set([
  "https://one.hushh.si",
  "https://one.hussh.ai",
  "https://one.hushh.ai",
]);

export function isOneProductionAlias(origin: string): boolean {
  return productionAliases.has(origin);
}

export function oneInvitationOrigin(origin: string | null): string | null {
  return origin && isOneProductionAlias(origin) ? ONE_PRODUCTION_ORIGIN : origin;
}
