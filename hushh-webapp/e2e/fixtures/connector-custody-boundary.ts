import { ownerUsesPrivateConnectorCustody as readCustody } from "../../lib/one/connector-custody";

export * from "../../lib/one/connector-custody";

/**
 * Shared hosting is retired: the real read refuses every signed-in owner who
 * is not on a private agent, so nobody reaches the shared connector flows.
 * Their code still ships, so specs opt in by name to keep checking it until
 * it is removed. Everything else uses the real decision.
 */
export async function ownerUsesPrivateConnectorCustody(userId?: string): Promise<boolean> {
  if (document.documentElement.dataset.legacySharedConnectors === "true") return false;
  return readCustody(userId);
}
