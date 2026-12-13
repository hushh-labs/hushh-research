import { isDarkStagingRuntime, resolveAppEnvironment } from "@/lib/app-env";

export function areGoalsAvailable(): boolean {
  return resolveAppEnvironment() !== "production" || isDarkStagingRuntime();
}
