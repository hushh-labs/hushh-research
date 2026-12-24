/**
 * Where the one paged memory.md sits inside the encrypted `one_memory` domain.
 * The leading underscore keeps it out of the domain's shareable paths.
 */
export const MEMORY_V2_SLOT = "_memory_v2";

/** The memory text an owner uses now, read straight from the decrypted domain. */
export function activeMemoryMarkdown(domain: unknown): string | undefined {
  if (!domain || typeof domain !== "object") return undefined;
  const { [MEMORY_V2_SLOT]: slot, markdown } = domain as Record<string, unknown>;
  const paged = slot && typeof slot === "object" ? (slot as { markdown?: unknown }).markdown : undefined;
  if (typeof paged === "string") return paged;
  return typeof markdown === "string" ? markdown : undefined;
}
