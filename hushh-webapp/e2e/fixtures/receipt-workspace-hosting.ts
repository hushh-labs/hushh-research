import { ApiService } from "@/lib/services/api-service";

// This legacy transport fixture scripts /api/kai/gmail requests on localhost.
// Live hosting accepts only private pods. Keep the simulated placement here.
export async function ownerContentIsPrivate() {
  if (location.hostname !== "localhost") throw new Error("Expected the local receipt fixture.");
  const status = await ApiService.getPersonalAgentStatusForRouting({ fresh: true });
  if (status.hostingMode !== "shared") {
    throw new Error("Missing receipt fixture placement.");
  }
  return false;
}

export async function privateAgentSpecialistTurn(): Promise<never> {
  throw new Error("This receipt fixture does not run specialist turns.");
}
