import { resolveAppEnvironment } from "@/lib/app-env";

export function shoppingComparisonEnabled() {
  return resolveAppEnvironment() === "development" &&
    process.env.NEXT_PUBLIC_SHOPPING_COMPARISON_ENABLED !== "0";
}
