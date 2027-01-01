/**
 * Puppy One shared link store re-exports and environment pairing helper.
 *
 * Local Hermes HTTP bridge routes (`/api/hermes/*`) were retired in favor of
 * the One desktop app relay running over the owner's private pod.
 */

import { resolveAppEnvironment } from "@/lib/app-env";

/**
 * Legacy environment-scoped connect command helper retained as the sole ESLint
 * owner for `/hussh-one connect`. New flows pair through the One desktop app.
 */
export function puppyConnectCommand(): string {
  const environment = resolveAppEnvironment();
  return `/hussh-one connect ${environment === "development" ? "dev" : environment}`;
}

export type {
  PuppyHeartbeatScheduledJob,
  PuppyHeartbeatConversation,
  PuppyLinkHeartbeat,
  PuppyLinkDevice,
  PuppyLinkState,
  PuppyLink,
} from "./puppy-link-store";
export {
  derivePuppyLink,
  fetchPuppyLink,
  getPuppyLinkSnapshot,
  refreshPuppyLink,
  subscribePuppyLink,
  resetPuppyLinkStoreForTests,
  PUPPY_LINK_POLL_MS,
} from "./puppy-link-store";
